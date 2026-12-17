import postgres from "postgres";
import { expect, test } from "vite-plus/test";
import { fromPostgresJs } from "../../src/sql/postgres-js.ts";
import { barrier } from "../support/database.ts";
import { executorSuite } from "../support/executor-suite.ts";
import { migrationSuite } from "../support/migration-suite.ts";
import { databaseUrl, describeWithDatabase } from "./environment.ts";

async function openPostgresJs() {
  const sql = postgres(databaseUrl!, { max: 4, onnotice: () => undefined });
  return { executor: fromPostgresJs(sql), close: () => sql.end() };
}

describeWithDatabase("postgres.js", () => {
  executorSuite("postgres.js", openPostgresJs, { failsOnStatementError: true });
  migrationSuite("postgres.js", openPostgresJs);

  test("a savepoint whose query failed and that rejects after its transaction settled reports TRANSACTION_CLOSED", async () => {
    const sent: string[] = [];
    const sql = postgres(databaseUrl!, {
      max: 1,
      onnotice: () => undefined,
      debug: (_connection, query) => sent.push(query),
    });
    const executor = fromPostgresJs(sql);
    try {
      const queryFailed = barrier();
      const resume = barrier();
      const failure = new Error("callback failure after its transaction settled");
      let late: Promise<unknown> = Promise.resolve();
      const first = executor.transaction(async (tx) => {
        // Not awaited: the callback settles while the savepoint is still open.
        late = tx.savepoint!(async (savepoint) => {
          await savepoint.query("SELECT 1/0", []).catch(() => queryFailed.open());
          await resume.promise;
          throw failure;
        }).then(
          () => "resolved",
          (error: unknown) => error,
        );
        await queryFailed.promise;
      });
      // The failed query aborted the transaction, so it rolls back.
      await expect(first).rejects.toBeDefined();
      const afterFirst = sent.length;

      // With max: 1 the next transaction borrows the same connection.
      const outcome = await executor.transaction(async (tx) => {
        await tx.query("CREATE TEMP TABLE late_savepoint_probe (id int)", []);
        resume.open();
        const error = await late;
        // A stray ROLLBACK TO SAVEPOINT here would have aborted this transaction.
        await tx.query("INSERT INTO late_savepoint_probe VALUES (1)", []);
        return error;
      });

      expect(outcome).toMatchObject({ code: "TRANSACTION_CLOSED" });
      expect((outcome as Error).cause).toBe(failure);
      expect(sent.slice(afterFirst).map((query) => query.trim().split(/\s+/)[0])).toEqual([
        "begin",
        "CREATE",
        "INSERT",
        "commit",
      ]);
    } finally {
      await sql.end();
    }
  });
});
