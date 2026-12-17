import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import { Pool } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";
import { migrate } from "../helpers/session.ts";

it("exposes a real joined-read deadlock as retryable without replaying the caller transaction", async () => {
  const pool = new Pool({ connectionString: await getWorkerDatabaseUrl(inject), max: 2 });
  const first = await pool.connect();
  const second = await pool.connect();
  const schema = "joined_read_abort";
  let waiting: Promise<unknown> | undefined;
  try {
    await migrate({ client: first, schema });
    await first.query("BEGIN");
    await first.query("SET LOCAL deadlock_timeout = '100ms'");
    await first.query("SELECT pg_advisory_xact_lock(17011226, 1)");
    await second.query("BEGIN");
    await second.query("SET LOCAL deadlock_timeout = '10s'");
    await second.query(`LOCK TABLE ${schema}.resources IN ACCESS EXCLUSIVE MODE`);
    waiting = second
      .query("SELECT pg_advisory_xact_lock(17011226, 1)")
      .catch((error: unknown) => error);
    let calls = 0;
    async function query<R>(statement: string, values: unknown[]) {
      calls++;
      const result = await first.query(statement, values);
      return { rows: result.rows as R[] };
    }
    const adapter = postgresAdapter(fromPg(pool), { schema });
    const error: unknown = await adapter.read.resources
      .get({ tenantId: "t", id: "r" }, { transaction: { query } })
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED", retryable: true });
    expect(JSON.stringify(error)).not.toMatch(/40P01|deadlock|SELECT/);
    expect(calls).toBe(1);
  } finally {
    await first.query("ROLLBACK");
    await waiting;
    await second.query("ROLLBACK");
    await first.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    first.release();
    second.release();
    await pool.end();
  }
});
