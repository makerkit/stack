import { expect, test } from "@playwright/test";
import { Pool } from "pg";
import { createRunId, holdRunLock, runSchemaNames, sweepDeadRunSchemas } from "./run-schemas.ts";

const connectionString = process.env.STACK_TEST_DATABASE_URL;

async function existing(pool: Pool, names: readonly string[]): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    "SELECT nspname AS name FROM pg_namespace WHERE nspname = ANY($1::text[])",
    [names],
  );
  return rows.map((row) => row.name).sort();
}

test("sweeps only the schemas of runs that no longer hold their lock", async () => {
  test.skip(!connectionString, "needs STACK_TEST_DATABASE_URL");
  const live = createRunId();
  const dead = createRunId();
  const died = createRunId();
  const liveNames = runSchemaNames(live);
  const sweptNames = [...runSchemaNames(dead), ...runSchemaNames(died)];
  // Names without the run marker, including ones the earlier unmarked format produced.
  const unmarked = [
    `forms_e2e_${createRunId()}`,
    `vendor_demo_e2e_${createRunId()}`,
    `${liveNames[0]}_copy`,
    `reports_e2e_run_${dead}`,
  ];
  const all = [...liveNames, ...sweptNames, ...unmarked];
  const pool = new Pool({ connectionString });
  // A long-lived run, such as `--ui`, holds its lock for as long as its process lives.
  const liveLock = await holdRunLock(connectionString!, live);
  const diedLock = await holdRunLock(connectionString!, died);
  const created: string[] = [];
  try {
    for (const name of all) {
      await pool.query(`CREATE SCHEMA "${name}"`);
      created.push(name);
    }
    // A run whose process died loses its session, and with it the lock.
    await diedLock.release();

    await sweepDeadRunSchemas(connectionString!);
    expect(await existing(pool, all)).toEqual([...liveNames, ...unmarked].sort());

    await liveLock.release();
    await sweepDeadRunSchemas(connectionString!);
    expect(await existing(pool, all)).toEqual([...unmarked].sort());
  } finally {
    await liveLock.release();
    await diedLock.release();
    for (const name of created) await pool.query(`DROP SCHEMA IF EXISTS "${name}"`);
    await pool.end();
  }
});
