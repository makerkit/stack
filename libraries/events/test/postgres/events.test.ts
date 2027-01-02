import type { JsonObject } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { createEvents } from "@makerkit/events";
import { migrations, postgresEventsStore } from "@makerkit/events/postgres";
import { createProfiles, profileMigrations } from "@makerkit/events/profiles";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString) {
  if (process.env.CI) throw new Error("STACK_TEST_DATABASE_URL is required in CI.");
  console.warn("Set STACK_TEST_DATABASE_URL to run PostgreSQL Events tests.");
}

describe.skipIf(!connectionString)("independent PostgreSQL sessions", () => {
  const schema = "events_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new pg.Pool({ connectionString, max: 4 });
  const other = new pg.Client({ connectionString, application_name: schema });
  const executor = fromPg(pool);
  const definitions = { arrival: { 1: (data: JsonObject) => data } };
  const input = {
    source: "checkout",
    subjectId: "person",
    eventId: "x",
    type: "arrival" as const,
    version: 1 as const,
    data: {},
    occurredAt: new Date("2026-01-01T00:00:00Z"),
  };
  const events = createEvents({ definitions, store: postgresEventsStore(executor, { schema }) });
  const live = { mode: "live" } as const;
  beforeAll(async () => {
    await other.connect();
    await migrate({ executor, migrations, schema });
    await migrate({ executor, migrations: profileMigrations, schema });
  });
  afterAll(async () => {
    try {
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, []);
    } finally {
      await other.end();
      await pool.end();
    }
  });

  // The contender must actually be waiting for our lock before the first transaction commits.
  async function blocked(waiting: Promise<unknown>) {
    let settled = false;
    void waiting.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    for (;;) {
      const result = await executor.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
        [schema],
      );
      if (result.rows.length) return;
      if (settled) throw new Error("Contender did not block");
    }
  }

  test("two overlapping ingestions issue one live result, and deletion fences a concurrent unseen key", async () => {
    const first = events.forTenant("tenant");
    const contender = createEvents({
      definitions,
      store: postgresEventsStore(fromPg(other), { schema }),
    }).forTenant("tenant");
    let pending: ReturnType<typeof first.ingest>;
    await executor.transaction(async (tx) => {
      expect(await first.inTransaction(tx).ingest([input], live)).toMatchObject([
        { status: "recorded" },
      ]);
      pending = contender.ingest([input], live);
      await blocked(pending);
    });
    expect(await pending!).toMatchObject([{ status: "duplicate" }]);
    await executor.transaction(async (tx) => {
      await first.inTransaction(tx).eraseSubject({ subjectId: input.subjectId });
      pending = contender.ingest([{ ...input, eventId: "late" }], live);
      await blocked(pending);
    });
    expect(await pending!).toMatchObject([{ status: "retired" }]);
    expect((await first.list()).items).toEqual([]);
  });

  test("a committed younger transaction cannot advance replay past an uncommitted older row", async () => {
    const owner = events.forTenant("replay");
    const secondXid = await executor.transaction(async (tx) => {
      await owner.inTransaction(tx).ingest([input], live);
      const xid = await executor.transaction(async (second) => {
        await owner
          .inTransaction(second)
          .ingest([{ ...input, subjectId: "other", eventId: "y" }], live);
        const { rows } = await second.query<{ xid: string }>(
          "SELECT pg_current_xact_id()::text AS xid",
          [],
        );
        return rows[0]!.xid;
      });
      expect((await owner.replay()).items).toEqual([]);
      return xid;
    });
    // PostgreSQL's xmin is cluster-wide. Unrelated sessions can legitimately delay
    // publication even after both of our writes have committed. Observe that boundary
    // directly before taking the one post-commit read.
    const deadline = performance.now() + 15_000;
    for (;;) {
      const { rows } = await executor.query(
        "SELECT 1 WHERE pg_snapshot_xmin(pg_current_snapshot()) > $1::xid8",
        [secondXid],
      );
      if (rows.length) break;
      if (performance.now() > deadline)
        throw new Error("Replay watermark blocked by an older transaction.");
    }
    expect((await owner.replay()).items.map((e) => e.eventId)).toEqual(["x", "y"]);
  });

  test("simultaneous claims of the same brand identifier cannot steal ownership", async () => {
    const service = createProfiles({ executor, schema, reconcile: async () => "allow" })
      .forTenant("profile")
      .forBrand("brand");
    const contender = createProfiles({
      executor: fromPg(other),
      schema,
      reconcile: async () => "allow",
    })
      .forTenant("profile")
      .forBrand("brand");
    const identity = {
      subjectId: "one",
      kind: "identified" as const,
      expectedRevision: 0,
      traitsVersion: 1,
      traits: {},
      identifiers: [{ namespace: "crm", value: "customer" }],
    };
    let pending: Promise<unknown>;
    await executor.transaction(async (tx) => {
      await service.inTransaction(tx).save(identity);
      pending = contender.save({ ...identity, subjectId: "two" }).catch((error: unknown) => error);
      await blocked(pending);
    });
    expect(await pending!).toMatchObject({ code: "IDENTITY_CONFLICT" });
    expect(await service.get("two")).toBeNull();
    expect((await service.resolve(identity.identifiers[0]!))?.subjectId).toBe("one");
  });
});
