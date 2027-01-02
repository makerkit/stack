import {
  createPostgresReport,
  createPostgresRollups,
  type RollupResult,
} from "@makerkit/reporting";
import { sql } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString && process.env.CI)
  throw new Error("A disposable STACK_TEST_DATABASE_URL is required in CI.");

describe.skipIf(!connectionString)("host reporting database", () => {
  const schema = "report_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new pg.Pool({ connectionString, max: 3 });
  const executor = fromPg(pool);
  const rollups = createPostgresRollups({ executor, schema });
  const owner = { tenantId: "north", reportId: "trial" };
  const initial = {
    ...owner,
    expectedCheckpoint: 0,
    changes: [{ position: 1, before: null, after: "jan" }],
  };
  beforeAll(async () => {
    await rollups.migrate();
  });
  afterAll(async () => {
    try {
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, []);
    } finally {
      await pool.end();
    }
  });

  test("a competing worker sees the advanced checkpoint after waiting on the first one", async () => {
    let second: Promise<RollupResult>;
    await executor.transaction(async (tx) => {
      const result = await rollups.inTransaction(tx).refresh(initial, async () => "5");
      expect(result.status).toBe("applied");
      const ready = Promise.withResolvers<number>();
      second = executor.transaction(async (other) => {
        const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []);
        ready.resolve(rows[0]!.pid);
        return rollups.inTransaction(other).refresh(initial, async () => "999");
      });
      const pid = await Promise.race([
        ready.promise,
        second.then(() => {
          throw new Error("unexpected early result");
        }),
      ]);
      let blocked = false;
      for (let i = 0; i < 500 && !blocked; i++) {
        const { rows } = await executor.query<{ waiting: boolean }>(
          "SELECT cardinality(pg_blocking_pids($1))>0 AS waiting",
          [pid],
        );
        blocked = rows[0]!.waiting;
      }
      expect(blocked).toBe(true);
    });
    expect(await second!).toEqual({ status: "stale", checkpoint: 1 });
    expect(await rollups.read({ ...owner, labels: ["jan"] })).toEqual({
      checkpoint: 1,
      rows: [{ label: "jan", value: "5" }],
    });
  });

  test("drill-down visits the authorized relation again at click time", async () => {
    await executor.transaction(async (tx) => {
      await tx.query(
        `CREATE TEMP TABLE leads(tenant text, id text, sold numeric, allowed boolean, at timestamptz) ON COMMIT DROP;
         INSERT INTO leads VALUES ('north','a',0.1,true,'2026-01-01Z'),('north','b',0.2,true,'2026-01-02Z'),('south','c',8,true,'2026-01-03Z')`,
        [],
      );
      const report = createPostgresReport({
        executor: tx,
        tenantId: "north",
        source: sql`SELECT * FROM leads WHERE allowed`,
        columns: { tenantId: "tenant", id: "id", time: "at" },
        metrics: { total: { kind: "sum", column: "sold", precision: "decimal", missing: "null" } },
      });
      const [total] = await report.query({
        metric: "total",
        start: new Date("2026-01-01"),
        end: new Date("2026-02-01"),
      });
      expect(total?.value).toBe("0.3");
      expect((await total?.drillDown())?.ids).toEqual(["a", "b"]);
      await tx.query("UPDATE leads SET allowed=false WHERE id='a'", []);
      expect((await total?.drillDown())?.ids).toEqual(["b"]);
    });
  });
});
