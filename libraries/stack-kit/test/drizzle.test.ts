import { PGlite } from "@electric-sql/pglite";
import type { SQL } from "drizzle-orm";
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

  test("refuses Drizzle's PGlite driver, which runs one statement per call", async () => {
    const client = new PGlite();
    try {
      expect(() => fromDrizzle(drizzle({ client }))).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          details: { path: "database", reason: "unsupported_driver" },
        }),
      );
    } finally {
      await client.close();
    }
  });
});
