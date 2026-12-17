import { migrate, sqlSession, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createLimits, windows } from "../../src/index.ts";
import { migrations, postgresLimitsStore } from "../../src/postgres.ts";
import { barrier, databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";

const day = 86_400_000;

/** Answers the isolation guard's query with "read committed", as if the guard were absent. */
function withoutIsolationGuard(tx: SqlExecutor): SqlExecutor {
  return {
    [sqlSession]: tx[sqlSession],
    query<R>(sql: string, params: readonly unknown[]) {
      if (sql.includes("current_setting('transaction_isolation')")) {
        return Promise.resolve({ rows: [{ isolation: "read committed" }] as R[] });
      }
      return tx.query<R>(sql, params);
    },
  };
}

describeWithDatabase("Limits isolation on PostgreSQL", () => {
  const janitor = new SchemaJanitor();
  let pool: pg.Pool;
  let schema: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    schema = janitor.name("limits_iso");
    await migrate({ executor: fromPg(pool), migrations, schema });
  });

  afterAll(async () => {
    await janitor.drop(fromPg(pool));
    await pool.end();
  });

  function service() {
    return createLimits({
      allowances: [{ source: "plan", limits: { pages: 1 } }],
      store: postgresLimitsStore(fromPg(pool), { schema }),
      meters: { pages: { window: windows.calendarMonth("UTC") } },
    });
  }

  test("distinct wrappers over one session cannot each reserve the last unit", async () => {
    const limits = service();
    const executor = fromPg(pool);
    await executor.transaction(async (tx) => {
      const wrap = (): SqlExecutor => ({ [sqlSession]: tx[sqlSession], query: tx.query.bind(tx) });
      const reserve = (key: string) =>
        limits
          .inTransaction(wrap())
          .forTenant("wrapped")
          .meter("pages")
          .reserve({ key, quantity: 1, holdMs: day });
      const results = await Promise.allSettled([reserve("a"), reserve("b")]);
      expect(results).toMatchObject([
        { status: "fulfilled", value: { status: "held" } },
        { status: "rejected", reason: { code: "LIMIT_REACHED" } },
      ]);
    });
    expect((await limits.forTenant("wrapped").meter("pages").availability()).used).toBe(1);
  });

  /**
   * T2 opens a REPEATABLE READ snapshot, T1 then reserves the whole allowance and commits, and
   * only then does T2 reserve. Each step waits for the previous one, so the order is fixed.
   */
  async function staleSnapshotRace(tenantId: string, bypassGuard: boolean) {
    const executor = fromPg(pool);
    const limits = service();
    const snapshotTaken = barrier();
    const firstCommitted = barrier();

    const second = executor.transaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
      await tx.query(`SELECT count(*) FROM "${schema}".reservation`, []);
      snapshotTaken.open();
      await firstCommitted.promise;
      const joined = bypassGuard ? withoutIsolationGuard(tx) : tx;
      return limits
        .inTransaction(joined)
        .forTenant(tenantId)
        .meter("pages")
        .reserve({ key: "second", quantity: 1, holdMs: day });
    });

    await snapshotTaken.promise;
    const first = await limits
      .forTenant(tenantId)
      .meter("pages")
      .reserve({ key: "first", quantity: 1, holdMs: day });
    firstCommitted.open();
    return { first, second: await second.catch((error: unknown) => error), limits };
  }

  test("two REPEATABLE READ reservers over-admit when the isolation guard is bypassed", async () => {
    const { first, second, limits } = await staleSnapshotRace("bypassed", true);
    expect(first).toEqual({ status: "held", key: "first" });
    // The stale snapshot hid the committed hold: the allowance of 1 now holds 2.
    expect(second).toEqual({ status: "held", key: "second" });
    expect((await limits.forTenant("bypassed").meter("pages").availability()).used).toBe(2);
  });

  test("the isolation guard refuses the REPEATABLE READ reserver with UNSUPPORTED_ISOLATION", async () => {
    const { first, second, limits } = await staleSnapshotRace("guarded", false);
    expect(first).toEqual({ status: "held", key: "first" });
    expect(second).toMatchObject({
      name: "LimitsError",
      code: "UNSUPPORTED_ISOLATION",
      details: { isolation: "repeatable read" },
    });
    expect((await limits.forTenant("guarded").meter("pages").availability()).used).toBe(1);
  });

  test("a second READ COMMITTED reserver waits on the meter lock and sees the first hold", async () => {
    const executor = fromPg(pool);
    const limits = service();
    const firstHolds = barrier();
    const release = barrier();
    let contenderPid = (_pid: number) => {};
    const contender = new Promise<number>((resolve) => {
      contenderPid = resolve;
    });

    const first = executor.transaction(async (tx) => {
      const result = await limits
        .inTransaction(tx)
        .forTenant("locked")
        .meter("pages")
        .reserve({ key: "a", quantity: 1, holdMs: day });
      firstHolds.open();
      await release.promise;
      return result;
    });
    const second = executor.transaction(async (tx) => {
      const { rows } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []);
      contenderPid(rows[0]!.pid);
      await firstHolds.promise;
      return limits
        .inTransaction(tx)
        .forTenant("locked")
        .meter("pages")
        .reserve({ key: "b", quantity: 1, holdMs: day })
        .catch((error: unknown) => error);
    });

    try {
      const pid = await contender;
      await firstHolds.promise;
      // Wait until PostgreSQL reports the contender blocked on the advisory lock.
      for (;;) {
        const { rows } = await pool.query<{ wait_event: string | null }>(
          "SELECT wait_event FROM pg_stat_activity WHERE pid = $1",
          [pid],
        );
        if (rows[0]?.wait_event === "advisory") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release.open();
    }
    await expect(first).resolves.toEqual({ status: "held", key: "a" });
    await expect(second).resolves.toMatchObject({ code: "LIMIT_REACHED" });
  });
});
