import { BookingError } from "@makerkit/booking";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";
import { bindCompiledSql } from "../src/internal/bind-sql.ts";

const dialect = new PgDialect();

function compile(text: string, parameters: unknown[]) {
  return dialect.sqlToQuery(bindCompiledSql(text, parameters));
}

describe("bindCompiledSql (EC001–EC005)", () => {
  it.each([
    "SELECT E'q', $1",
    "SELECT e'q', $1",
    "SELECT $$backslash\\$$, $1",
    "SELECT $tag$backslash\\$tag$, $1",
    "SELECT $2::text AS a, E'q'\n'\\' || $1::text || ' ' AS b, $1::text AS c",
    "SELECT 'backslash\\', $1",
    "SELECT 'escaped\\'quote', $1",
  ])("DZ2 rejects escape strings and backslashes in quoted literals: %s", (text) => {
    const parameters = text.includes("$2") ? ["A", "B"] : ["A"];

    expect(() => compile(text, parameters)).toThrowError(
      expect.objectContaining({
        code: "ADAPTER_ERROR",
        details: { reason: "sql_binding_invalid", value: "query" },
      }),
    );
  });

  it.each([
    sql.raw("'INJECTED'"),
    sql`${"x"} || 'INJECTED'`,
    Object.create(null) as unknown,
    new Date("2026-11-01T05:30:00.123Z"),
    new Map(),
    () => "PRIVATE",
    Symbol("PRIVATE"),
    [sql.raw("'INJECTED'")],
    [{ label: "object in a top-level array" }],
    { nested: sql.raw("'INJECTED'") },
    { nested: Object.create(null) as unknown },
    {
      get label() {
        throw new TypeError("PRIVATE");
      },
    },
  ])("DZ3 rejects unsupported parameter %# with sql_binding_invalid", (value) => {
    expect(() => compile("SELECT $1", [value])).toThrowError(
      expect.objectContaining({
        code: "ADAPTER_ERROR",
        details: { reason: "sql_binding_invalid", value: "query" },
      }),
    );
  });

  it("DZ3 binds primitives, primitive arrays and nested plain JSON as opaque values", () => {
    const json = { nested: { values: [1, true, null, { label: "東京" }] } };
    const values = ["text", 42, true, null, undefined, 42n, ["a", 1, false, null], json];
    const text = "SELECT $1, $2, $3, $4, $5, $6, $7, $8";

    expect(compile(text, values)).toMatchObject({ sql: text, params: values });
  });

  it("binds hostile data, arrays, JSON and exact timestamps without encoding twice", () => {
    const metadata = JSON.stringify({ label: "O'Reilly \\ 東京 $1; SELECT 1; --" });
    const instant = "2026-11-01T05:30:00.123Z";
    const values = [metadata, instant, ["one", "two"], null, undefined];
    const text = "SELECT $1::text::jsonb, $2::timestamptz, $3::text[], $4, $5";
    const result = compile(text, values);

    expect(result.sql).toBe(text);
    expect(result.params).toEqual(values);
    expect(result.params[2]).toBe(values[2]);
  });

  it("repeats and reorders bound parameters, including multi-digit tokens", () => {
    const parameters = Array.from({ length: 12 }, (_, index) => index);
    const result = compile("SELECT $12,$2,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11", parameters);

    expect(result.sql).toBe("SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13");
    expect(result.params).toEqual([11, 1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it.each([
    "SELECT '$1', 'it''s $2', $1",
    'SELECT "$1", "a""$2", $1',
    "SELECT $$ $9 '$2' $$, $tag_1$ $8 $tag_1$, $1",
    "SELECT $東京$ $9 $東京$, $1",
    "SELECT /* $9 /* nested $8 */ $7 */ $1",
    "SELECT -- $8\n$1 -- $9",
    "SELECT -- $8\r$1 -- $9",
    "SELECT foo$9, naïve$8, _a$7, $1",
    "SELECT $, $1",
  ])("preserves non-parameter text: %s", (text) => {
    expect(compile(text, ["value"])).toMatchObject({ sql: text, params: ["value"] });
  });

  it.each(["", "SELECT 1", "SELECT -- $1", "SELECT /* $1 */ 1"])(
    "accepts parameter-free SQL: %s",
    (text) => {
      expect(compile(text, [])).toMatchObject({ sql: text, params: [] });
    },
  );

  it.each([
    ["SELECT $0", [1]],
    ["SELECT $2", [1]],
    ["SELECT $9007199254740992", [1]],
    ["SELECT 1", [1]],
    ["SELECT $2", [1, 2]],
    ["SELECT '$1", []],
    ['SELECT "x', []],
    ["SELECT E'escaped\\'", []],
    ["SELECT /* unclosed", []],
    ["SELECT /* /* */", []],
    ["SELECT $$ unclosed", []],
    ["SELECT $tag$ wrong $other$", []],
  ] satisfies [string, unknown[]][])(
    "rejects malformed compiler output: %s",
    (text, parameters) => {
      let caught: unknown;

      try {
        compile(text, parameters);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(BookingError);
      expect(caught).toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "sql_binding_invalid", value: "query" },
      });
      expect(JSON.stringify(caught)).not.toContain(text);
    },
  );

  it("handles large input and many occurrences without recursive parsing", () => {
    const value = "東京 '$1' \\".repeat(100_000);
    const text = `SELECT ${Array.from({ length: 20_000 }, () => "$1").join(",")}`;
    const result = compile(text, [value]);

    expect(result.params).toHaveLength(20_000);
    expect(result.params.every((parameter) => parameter === value)).toBe(true);
    expect(result.sql).toContain("$20000");
    expect(compile(`${"/*".repeat(10_000)} ${"*/".repeat(10_000)} SELECT $1`, [1]).params).toEqual([
      1,
    ]);
  });
});
