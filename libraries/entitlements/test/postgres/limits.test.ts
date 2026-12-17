import { readFileSync } from "node:fs";
import { createLimits, isLimitsError, windows } from "@makerkit/limits";
import { migrations, postgresLimitsStore } from "@makerkit/limits/postgres";
import { migrate, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createEntitlements, type PolicySnapshot } from "../../src/index.ts";
import { databaseUrl, describeWithDatabase, uniqueSchema } from "./environment.ts";

const plans = [
  { id: "team", revision: "1", allowances: { exports: 2 } },
  { id: "team", revision: "2", allowances: { exports: 1 } },
] as const;

function startAdmission(work: (onSession: (pid: number) => void) => Promise<unknown>) {
  let pid: number | undefined;
  let finished = false;
  const result = work((backend) => {
    pid = backend;
  })
    .catch((error: unknown) => error)
    .finally(() => {
      finished = true;
    });

  async function waitUntilBlocked(tx: SqlExecutor) {
    // Only PostgreSQL can prove that the contender is waiting on this transaction.
    // An early exit (including connection failure) must release the billing transaction.
    const timeout = AbortSignal.timeout(10_000);
    while (!finished) {
      timeout.throwIfAborted();
      if (pid !== undefined) {
        const { rows } = await tx.query<{ waiting: boolean }>(
          "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting",
          [pid],
        );
        if (rows[0]?.waiting) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Admission finished before blocking on the billing transaction.");
  }
  return { result, waitUntilBlocked };
}

describeWithDatabase("Limits enforces the entitlement allowance", () => {
  const schema = uniqueSchema("entitlements");
  let pool: pg.Pool;
  let root: ReturnType<typeof fromPg>;

  // Run the published query against this test's schema so changes to the guide are exercised.
  const guide = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const snapshotSql = /executor\.query<PolicySnapshot>\(\s*`([^`]+)`/.exec(guide)?.[1];
  if (!snapshotSql) throw new Error("Missing policy snapshot query in README.md");
  const query = snapshotSql
    .replace("from subscription s", `from "${schema}".subscription s`)
    .replace("from entitlement_override o", `from "${schema}".entitlement_override o`);

  async function readSnapshot(executor: SqlExecutor, tenantId: string): Promise<PolicySnapshot> {
    const { rows } = await executor.query<PolicySnapshot>(query, [tenantId]);
    return rows[0]!;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    root = fromPg(pool);
    await migrate({ executor: root, migrations, schema });
    await pool.query(`
      CREATE TABLE "${schema}".subscription (tenant_id text PRIMARY KEY, plan_id text NOT NULL,
        revision text NOT NULL, status text NOT NULL, ends_at timestamptz);
      CREATE TABLE "${schema}".entitlement_override (tenant_id text NOT NULL, feature text NOT NULL,
        effect text NOT NULL, cap int, expires_at timestamptz, PRIMARY KEY (tenant_id, feature));
      INSERT INTO "${schema}".subscription VALUES ('north', 'team', '1', 'active', NULL);
    `);
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  test("the documented snapshot accepts PostgreSQL microseconds on trials and overrides", async () => {
    await pool.query(`
      INSERT INTO "${schema}".subscription
        VALUES ('timed', 'team', '1', 'trialing', '2027-01-01T00:00:00.123456Z');
      INSERT INTO "${schema}".entitlement_override
        VALUES ('timed', 'other', 'deny', NULL, '2025-01-01T00:00:00.123456Z'),
               ('timed', 'exports', 'grant', 7, '2026-07-01T00:00:00.123456Z');
    `);
    const clock = fakeClock("2026-01-01T00:00:00Z");
    const client = createEntitlements({ plans, clock }).forTenant("timed");
    const snapshot = await readSnapshot(root, "timed");
    expect(client.listFeatures(snapshot)).toMatchObject([{ reason: "override_grant", cap: 7 }]);
    clock.set("2026-08-01T00:00:00Z");
    expect(client.listFeatures(snapshot)).toMatchObject([{ reason: "plan", cap: 2 }]);
    clock.set("2027-02-01T00:00:00Z");
    expect(client.listFeatures(snapshot)).toMatchObject([{ reason: "trial_expired" }]);
  });

  test.each([true, false])(
    "a contender that finishes early stops the lock wait (has session: %s)",
    async (connected) => {
      const contender = startAdmission(async (onSession) => {
        if (connected) onSession(0);
        throw new Error("admission failed");
      });
      await expect(contender.waitUntilBlocked(root)).rejects.toThrow("finished before blocking");
    },
  );

  test("admission reads one policy snapshot and orders its locks after billing writes", async () => {
    const clock = fakeClock();
    const entitlements = createEntitlements({ plans, clock });

    const limits = createLimits({
      clock,
      // A cancellation must override even a permissive host default.
      fallback: { cap: null, source: "default" },
      allowances: async ({ tenantId, executor }) =>
        entitlements
          .forTenant(tenantId)
          .listFeatures(await readSnapshot(executor ?? root, tenantId))
          .map((decision) => ({
            source: decision.reason,
            limits: { [decision.feature]: decision.status === "allowed" ? decision.cap : 0 },
          })),
      store: postgresLimitsStore(root, { schema }),
      meters: { exports: { window: windows.calendarMonth("UTC") } },
    });

    /** Billing writes and admissions take the tenant's policy lock first, then the meter lock. */
    function policyTransaction<T>(
      tenantId: string,
      work: (tx: SqlExecutor) => Promise<T>,
      onSession?: (pid: number) => void,
    ) {
      return root.transaction(async (tx) => {
        const { rows } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []);
        onSession?.(rows[0]!.pid);
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          JSON.stringify(["my-app.entitlements", tenantId]),
        ]);
        return work(tx);
      });
    }

    const exportOnce = (key: string, onSession?: (pid: number) => void) =>
      policyTransaction(
        "north",
        (tx) =>
          limits.inTransaction(tx).forTenant("north").meter("exports").record({ key, quantity: 1 }),
        onSession,
      );

    await expect(exportOnce("export-1")).resolves.toEqual({ status: "settled", key: "export-1" });
    await policyTransaction("north", (tx) =>
      tx.query(`UPDATE "${schema}".subscription SET revision = '2' WHERE tenant_id = 'north'`, []),
    );
    await expect(exportOnce("export-1")).resolves.toMatchObject({ status: "duplicate" });
    await expect(exportOnce("export-2")).rejects.toMatchObject({
      code: "LIMIT_REACHED",
      details: { cap: 1, left: 0 },
    });
    await expect(limits.forTenant("north").allowance("exports")).resolves.toEqual({
      cap: 1,
      source: "plan",
    });

    await policyTransaction("north", (tx) =>
      tx.query(
        `INSERT INTO "${schema}".entitlement_override VALUES ('north', 'exports', 'grant', 2, NULL)`,
        [],
      ),
    );

    let admission: Promise<unknown> | undefined;
    await policyTransaction("north", async (tx) => {
      await tx.query(
        `UPDATE "${schema}".subscription SET status = 'canceled' WHERE tenant_id = 'north'`,
        [],
      );
      await tx.query(`DELETE FROM "${schema}".entitlement_override WHERE tenant_id = 'north'`, []);
      // A stale policy would admit the next export. Only the cancellation should refuse it.
      const outside = await limits.forTenant("north").meter("exports").availability();
      expect(outside).toMatchObject({
        source: "override_grant",
        cap: 2,
        used: 1,
        left: 1,
      });

      const contender = startAdmission((onSession) => exportOnce("export-3", onSession));
      admission = contender.result;
      await contender.waitUntilBlocked(tx);
      // Billing already holds the policy lock; its joined operation takes the meter lock.
      await expect(
        limits
          .inTransaction(tx)
          .forTenant("north")
          .meter("exports")
          .record({ key: "export-1", quantity: 1 }),
      ).resolves.toMatchObject({ status: "duplicate" });
    });

    // The admission ran after billing committed, so it saw the canceled subscription.
    const refused = await admission;
    expect(isLimitsError(refused, "LIMIT_REACHED")).toBe(true);
    const decision = entitlements
      .forTenant("north")
      .check({ feature: "exports", ...(await readSnapshot(root, "north")) });
    expect(decision.reason).toBe("canceled");
    expect(await limits.forTenant("north").meter("exports").availability()).toMatchObject({
      source: "canceled",
      cap: 0,
      used: 1,
    });
  });
});
