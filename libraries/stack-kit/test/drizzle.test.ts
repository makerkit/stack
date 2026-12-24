import { PGlite } from "@electric-sql/pglite";
import type { SQL } from "drizzle-orm";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate as drizzleMigrate } from "drizzle-orm/pglite/migrator";
import { defineMigrations, renderSql, migrate } from "../src/sql/index.ts";
import { executorSuite } from "./support/executor-suite.ts";
import { migrationSuite } from "./support/migration-suite.ts";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, test } from "vite-plus/test";
import { fromDrizzle } from "../src/sql/drizzle.ts";

const dialect = new PgDialect();

/** Compiles what the executor hands Drizzle, as Drizzle's PostgreSQL drivers would send it. */
async function compile(text: string, params: readonly unknown[]) {
  let sent: { sql: string; params: unknown[] } | undefined;
  const database = {
    execute(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query);
      sent = { sql, params };
      return Promise.resolve({ rows: [] });
    },
    transaction: () => Promise.reject(new Error("not used")),
  };
  await fromDrizzle(database).query(text, params);
  return sent!;
}

describe("fromDrizzle statements", () => {
  test("sends parameterless SQL unchanged, so it may hold several statements", async () => {
    const text = "CREATE TABLE a (id int); SELECT '$1' AS x";
    expect(await compile(text, [])).toEqual({ sql: text, params: [] });
  });

  test("binds each occurrence of a reused placeholder to the same value", async () => {
    expect(await compile("SELECT $1::int = $1::int, $2::text", [7, "b"])).toEqual({
      sql: "SELECT $1::int = $2::int, $3::text",
      params: [7, 7, "b"],
    });
  });

  test("binds placeholders that appear out of order", async () => {
    expect(await compile("SELECT $2::text, $1::text", ["one", "two"])).toEqual({
      sql: "SELECT $1::text, $2::text",
      params: ["two", "one"],
    });
  });

  test("leaves $n inside literals, quoted identifiers, comments and dollar quotes alone", async () => {
    const text = [
      "SELECT '$1 it''s', E'\\'$1', $$ $1 $$, $tag$ $2 $tag$, $1 AS \"col$1\", a$1",
      "-- $2 in a comment",
      "/* $2 in /* a nested */ block */",
    ].join("\n");
    expect(await compile(text, ["bound"])).toEqual({ sql: text, params: ["bound"] });
  });

  test("binds an array as one parameter", async () => {
    expect(await compile("SELECT $1::text[]", [["x", "y"]])).toEqual({
      sql: "SELECT $1::text[]",
      params: [["x", "y"]],
    });
  });

  test.each([
    ["a placeholder past the last parameter", "SELECT $2::text", ["a"], "placeholder_out_of_range"],
    ["$0", "SELECT $0::text", ["a"], "placeholder_out_of_range"],
    ["a parameter no placeholder uses", "SELECT $1::text", ["a", "b"], "unused_parameter"],
  ] as const)("refuses %s", async (_label, text, params, reason) => {
    await expect(compile(text, params)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { path: "params", reason },
    });
  });
});

async function openDatabase() {
  const client = new PGlite();
  const db = drizzle({ client });
  return { db, executor: fromDrizzle(db), close: () => client.close() };
}

executorSuite("Drizzle PGlite", openDatabase);
migrationSuite("Drizzle PGlite", openDatabase);

test("parameterless batches run inside the caller's Drizzle PGlite transaction", async () => {
  const { db, executor, close } = await openDatabase();
  try {
    await executor.query("CREATE TABLE item (id int)", []);
    await expect(
      db.transaction(async (tx) => {
        const joined = fromDrizzle(tx);
        await joined.query("INSERT INTO item VALUES ($1)", [1]);
        const result = await joined.query(
          "INSERT INTO item VALUES (2); SELECT * FROM item ORDER BY id",
          [],
        );
        expect(result.rows).toEqual([{ id: 1 }, { id: 2 }]);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect((await executor.query("SELECT * FROM item", [])).rows).toEqual([]);
  } finally {
    await close();
  }
});

test("Drizzle migrates a rendered file with procedural SQL and shares the Stack ledger", async () => {
  const migrations = defineMigrations({
    namespace: "example",
    defaultSchema: "example",
    migrations: [
      {
        version: 1,
        name: "init",
        sql: "CREATE TABLE __SCHEMA__.item (id int); DO $$ BEGIN INSERT INTO item VALUES (1); END $$;",
      },
    ],
  });
  const script = await renderSql({ migrations, statementSeparator: "--> statement-breakpoint" });
  const { db, executor, close } = await openDatabase();
  const migrationsFolder = await mkdtemp(join(tmpdir(), "stack-drizzle-"));
  try {
    await mkdir(join(migrationsFolder, "meta"));
    await writeFile(
      join(migrationsFolder, "meta/_journal.json"),
      JSON.stringify({
        entries: [{ tag: "0001_stack", when: 1, breakpoints: true }],
      }),
    );
    await writeFile(join(migrationsFolder, "0001_stack.sql"), script);
    await drizzleMigrate(db, { migrationsFolder });
    expect((await executor.query("SELECT * FROM example.item", [])).rows).toEqual([{ id: 1 }]);
    expect((await migrate({ migrations, executor })).applied).toEqual([]);
  } finally {
    await close();
    await rm(migrationsFolder, { recursive: true, force: true });
  }
});

test.each(["", "   ", "--> statement-breakpoint"])(
  "refuses an empty or ambiguous statement marker %j",
  async (statementSeparator) => {
    const migrations = defineMigrations({
      namespace: "example",
      defaultSchema: "example",
      migrations: [{ version: 1, name: "init", sql: "SELECT '--> statement-breakpoint';" }],
    });
    await expect(renderSql({ migrations, statementSeparator })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { path: "statementSeparator" },
    });
  },
);
