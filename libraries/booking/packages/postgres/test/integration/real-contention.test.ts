import { fromPg } from "@makerkit/stack-kit/sql/pg";
import {
  getWorkerDatabaseUrl,
  withClient,
  withDeadlockingCompetitor,
} from "@makerkit/booking-testing/integration";
import { Pool } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";

// R1/R3 under real contention, no mocks (PRD 12 US008): a second session deadlocks with the
// owned transaction on every attempt, so PostgreSQL itself aborts it with 40P01 three times.
it("an owned transaction that deadlocks on every attempt throws CONCURRENCY_RETRY_EXHAUSTED", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  const pool = new Pool({ connectionString: url, max: 4 });
  const adapter = postgresAdapter(fromPg(pool));

  try {
    const { outcome, attempts } = await withDeadlockingCompetitor(
      url,
      "real_contention",
      async (probe) =>
        adapter.transaction!(async (transaction) => {
          const attempt = probe.nextAttempt();
          await transaction.query(`UPDATE ${probe.table} SET v = v + 1 WHERE id = 1`, []);
          await probe.holdsFirst(attempt);
          await transaction.query(`UPDATE ${probe.table} SET v = v + 1 WHERE id = 2`, []);
        }),
    );

    expect(outcome.status).toBe("rejected");
    const error = outcome.status === "rejected" ? outcome.reason : undefined;
    expect(error).toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED", retryable: true });
    // Three real attempts, then the adapter stops retrying.
    expect(attempts).toBe(3);
    // No driver detail leaks through the mapped error.
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toMatch(
      /40P01|deadlock/i,
    );
  } finally {
    await pool.end();
    await withClient(url, (client) =>
      client.query('DROP SCHEMA IF EXISTS "real_contention" CASCADE'),
    );
  }
}, 60_000);
