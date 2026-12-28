import pg from "pg";
import { expect, test } from "vite-plus/test";
import { fromPg } from "../../src/sql/pg.ts";
import { barrier } from "../support/database.ts";
import { executorSuite } from "../support/executor-suite.ts";
import { migrationSuite } from "../support/migration-suite.ts";
import { databaseUrl, describeWithDatabase } from "./environment.ts";

async function openPool() {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  return { executor: fromPg(pool), close: () => pool.end() };
}

async function openClient() {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  return { executor: fromPg(client), close: () => client.end() };
}

describeWithDatabase("node-postgres", () => {
  executorSuite("pg Pool", openPool);
  executorSuite("pg Client", openClient);
  migrationSuite("pg Pool", openPool);

  test("a one-connection pool gets its client back after every outcome", async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const executor = fromPg(pool);
    try {
      await executor.transaction(async (tx) => tx.query("SELECT 1", []));
      await executor
        .transaction(async () => Promise.reject(new Error("rollback")))
        .catch(() => undefined);
      await executor
        .transaction(async (tx) => {
          await tx.query("SELECT 1/0", []).catch(() => undefined);
        })
        .catch(() => undefined);
      // With max: 1 this would wait forever if any transaction leaked its client.
      await expect(executor.query("SELECT 1 AS one", [])).resolves.toEqual({ rows: [{ one: 1 }] });
    } finally {
      await pool.end();
    }
  });

  test("a savepoint outliving its transaction sends nothing into the next borrower's transaction", async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const executor = fromPg(pool);
    try {
      const resume = barrier();
      let late: Promise<unknown> = Promise.resolve();
      await executor.transaction(async (tx) => {
        // Not awaited: the callback settles while the savepoint is still open.
        late = tx.savepoint!(async (savepoint) => {
          await resume.promise;
          return savepoint.query("SELECT 1", []);
        }).then(
          () => "resolved",
          (error: unknown) => error,
        );
      });
      // With max: 1 the next transaction borrows the same client.
      const next = await executor.transaction(async (tx) => {
        await tx.query("CREATE TEMP TABLE borrower_probe (id int)", []);
        resume.open();
        const outcome = await late;
        // A stray ROLLBACK TO SAVEPOINT here would have aborted this transaction.
        await tx.query("INSERT INTO borrower_probe VALUES (1)", []);
        return outcome;
      });
      expect(next).toMatchObject({ code: "TRANSACTION_CLOSED" });
    } finally {
      await pool.end();
    }
  });

  test("a second wrapper around one client cannot read uncommitted data", async () => {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const writer = fromPg(client);
    const reader = fromPg(client);
    try {
      await writer.query("CREATE TEMP TABLE isolated (id int)", []);
      let read: Promise<unknown> | undefined;
      await expect(
        writer.transaction(async (tx) => {
          await tx.query("INSERT INTO isolated VALUES (1)", []);
          read = reader.query("SELECT id FROM isolated", []);
          await tx.query("SELECT 1", []);
          throw new Error("undo");
        }),
      ).rejects.toThrow("undo");
      await expect(read).resolves.toEqual({ rows: [] });
    } finally {
      await client.end();
    }
  });

  test("with a single Client, root queries wait for the open transaction to finish", async () => {
    const { executor, close } = await openClient();
    const inside = barrier();
    const finish = barrier();
    try {
      await executor.query("CREATE TEMP TABLE queued (id int)", []);
      const transaction = executor.transaction(async (tx) => {
        await tx.query("INSERT INTO queued VALUES (1)", []);
        inside.open();
        await finish.promise;
      });
      await inside.promise;
      // Issued while the transaction is open; it must not run inside it.
      const root = executor.query<{ n: number }>("SELECT count(*)::int AS n FROM queued", []);
      finish.open();
      await transaction;
      await expect(root).resolves.toEqual({ rows: [{ n: 1 }] });
    } finally {
      await close();
    }
  });
});
