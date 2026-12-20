import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import pg from "pg";
import postgres from "postgres";
import { expect, test } from "vite-plus/test";
import { fromDrizzle } from "../../src/sql/drizzle.ts";
import { barrier } from "../support/database.ts";
import { executorSuite } from "../support/executor-suite.ts";
import { migrationSuite } from "../support/migration-suite.ts";
import { databaseUrl, describeWithDatabase } from "./environment.ts";

async function openNodePgDatabase() {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  return { db: drizzlePg({ client: pool }), close: () => pool.end() };
}

async function openPostgresJsDatabase() {
  const client = postgres(databaseUrl!, { max: 4, onnotice: () => undefined });
  return { db: drizzlePostgresJs({ client }), close: () => client.end() };
}

async function openNodePg() {
  const { db, close } = await openNodePgDatabase();
  return { executor: fromDrizzle(db), close };
}

async function openPostgresJs() {
  const { db, close } = await openPostgresJsDatabase();
  return { executor: fromDrizzle(db), close };
}

describeWithDatabase("Drizzle", () => {
  executorSuite("Drizzle node-postgres", openNodePg);
  executorSuite("Drizzle postgres.js", openPostgresJs, { failsOnStatementError: true });
  migrationSuite("Drizzle node-postgres", openNodePg);
  migrationSuite("Drizzle postgres.js", openPostgresJs);

  test.each([
    ["node-postgres", openNodePgDatabase],
    ["postgres.js", openPostgresJsDatabase],
  ] as const)(
    "joins a transaction the application opened with %s, and commits or rolls back with it",
    async (_label, open) => {
      const { db, close } = await open();
      const schema = `kit_drizzle_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const root = fromDrizzle(db);
      try {
        await root.query(`CREATE SCHEMA "${schema}"`, []);
        await root.query(`CREATE TABLE "${schema}".note (id text PRIMARY KEY, tags text[])`, []);
        await db.transaction(async (tx) => {
          const joined = fromDrizzle(tx);
          await joined.query(`INSERT INTO "${schema}".note VALUES ($1, $2)`, ["kept", ["x", "y"]]);
          await joined.savepoint!(async (savepoint) => {
            await savepoint.query(`INSERT INTO "${schema}".note (id) VALUES ($1)`, ["undone"]);
            await savepoint.query(`INSERT INTO "${schema}".note (id) VALUES ($1)`, ["undone"]);
          }).catch(() => undefined);
          // The failed savepoint left the application's transaction usable.
          await joined.query(`INSERT INTO "${schema}".note (id) VALUES ($1)`, ["after"]);
        });
        await expect(
          db.transaction(async (tx) => {
            await fromDrizzle(tx).query(`INSERT INTO "${schema}".note (id) VALUES ($1)`, [
              "rolled-back",
            ]);
            throw new Error("the application rolls back");
          }),
        ).rejects.toThrow("the application rolls back");

        const { rows } = await root.query<{ id: string; tags: string[] | null }>(
          `SELECT id, tags FROM "${schema}".note ORDER BY id`,
          [],
        );
        expect(rows).toEqual([
          { id: "after", tags: null },
          { id: "kept", tags: ["x", "y"] },
        ]);
      } finally {
        await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, []);
        await close();
      }
    },
  );

  test("a reused placeholder with no context of its own needs a cast", async () => {
    const { db, close } = await openNodePgDatabase();
    const executor = fromDrizzle(db);
    try {
      // Each occurrence is its own parameter, so `$1 IS NULL` cannot borrow the type
      // PostgreSQL infers for the other occurrence.
      await expect(
        executor.query("SELECT $1 IS NULL OR $1 = 'a'::text AS hit", ["a"]),
      ).rejects.toMatchObject({ code: "42P18" });
      await expect(
        executor.query("SELECT $1::text IS NULL OR $1 = 'a'::text AS hit", ["a"]),
      ).resolves.toEqual({ rows: [{ hit: true }] });
    } finally {
      await close();
    }
  });

  test("a savepoint outliving its Drizzle transaction sends nothing into the next borrower's transaction", async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const executor = fromDrizzle(drizzlePg({ client: pool }));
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
});
