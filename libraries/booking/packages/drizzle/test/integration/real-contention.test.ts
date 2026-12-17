import {
  getWorkerDatabaseUrl,
  withClient,
  withDeadlockingCompetitor,
} from "@makerkit/booking-testing/integration";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { drizzleAdapter } from "../../src/index.ts";

// Same real-deadlock scenario as the postgres adapter test, through a Drizzle transaction.
it("a Drizzle owned transaction that deadlocks on every attempt throws CONCURRENCY_RETRY_EXHAUSTED", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  const pool = new Pool({ connectionString: url, max: 4 });
  const adapter = drizzleAdapter(drizzle(pool));

  try {
    const { outcome, attempts } = await withDeadlockingCompetitor(
      url,
      "real_contention_drizzle",
      async (probe) =>
        adapter.transaction!(async (transaction) => {
          const attempt = probe.nextAttempt();
          await transaction.execute(sql.raw(`UPDATE ${probe.table} SET v = v + 1 WHERE id = 1`));
          await probe.holdsFirst(attempt);
          await transaction.execute(sql.raw(`UPDATE ${probe.table} SET v = v + 1 WHERE id = 2`));
        }),
    );

    expect(outcome.status).toBe("rejected");
    const error = outcome.status === "rejected" ? outcome.reason : undefined;
    expect(error).toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED", retryable: true });
    expect(attempts).toBe(3);
  } finally {
    await pool.end();
    await withClient(url, (client) =>
      client.query('DROP SCHEMA IF EXISTS "real_contention_drizzle" CASCADE'),
    );
  }
}, 60_000);
