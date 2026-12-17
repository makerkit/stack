import { describe, expect, test } from "vite-plus/test";
import {
  defineMigrations,
  ident,
  isSqlFragment,
  joinSql,
  SqlFragment,
  sql,
  unsafeRawSql,
  validateSchemaName,
} from "../src/sql/index.ts";

describe("sql", () => {
  test("binds interpolated values as numbered parameters", () => {
    const query = sql`SELECT * FROM t WHERE a = ${1} AND b = ${"x"} AND c = ${null}`;
    expect(query.text).toBe("SELECT * FROM t WHERE a = $1 AND b = $2 AND c = $3");
    expect(query.values).toEqual([1, "x", null]);
  });

  test("splices nested fragments and renumbers their placeholders", () => {
    const where = sql`tenant_id = ${"t1"} AND id = ${"i1"}`;
    const query = sql`SELECT ${"lit"} FROM ${ident("Schema", "table")} WHERE ${where} LIMIT ${10}`;
    expect(query.text).toBe(
      'SELECT $1 FROM "Schema"."table" WHERE tenant_id = $2 AND id = $3 LIMIT $4',
    );
    expect(query.values).toEqual(["lit", "t1", "i1", 10]);
  });

  test("binds arrays and objects as single values", () => {
    const query = sql`SELECT ${[1, 2]}::int[], ${{ a: 1 }}::jsonb`;
    expect(query.text).toBe("SELECT $1::int[], $2::jsonb");
    expect(query.values).toEqual([[1, 2], { a: 1 }]);
  });

  test("rejects undefined values", () => {
    expect(() => sql`SELECT ${undefined}`).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: { path: "sql[0]", reason: "undefined_value" },
      }),
    );
  });

  test("recognizes fragments from another loaded copy by brand", () => {
    // Another copy's fragment is an instance of its own class, not this one: build the
    // branded shape without the class.
    const foreign = {
      segments: ["a = ", ""],
      values: [5],
      [Symbol.for("@makerkit/stack-kit/SqlFragment")]: true,
    };
    expect(foreign).not.toBeInstanceOf(SqlFragment);
    expect(isSqlFragment(foreign)).toBe(true);
    const query = sql`WHERE ${foreign} AND b = ${6}`;
    expect(query.text).toBe("WHERE a = $1 AND b = $2");
    expect(query.values).toEqual([5, 6]);
  });

  test("isSqlFragment refuses unbranded look-alikes", () => {
    expect(isSqlFragment(sql`a = ${1}`)).toBe(true);
    expect(isSqlFragment({ segments: ["a"], values: [] })).toBe(false);
    expect(isSqlFragment(null)).toBe(false);
    expect(isSqlFragment("SELECT 1")).toBe(false);
  });
});

describe("joinSql", () => {
  test("joins with a default comma separator", () => {
    const joined = joinSql([sql`${1}`, sql`${2}`, sql`${3}`]);
    expect(joined.text).toBe("$1, $2, $3");
    expect(joined.values).toEqual([1, 2, 3]);
  });

  test("joins with a custom separator and nests", () => {
    const conditions = joinSql([sql`a = ${1}`, sql`b = ${2}`], unsafeRawSql(" AND "));
    const query = sql`SELECT 1 WHERE ${conditions} OR c = ${3}`;
    expect(query.text).toBe("SELECT 1 WHERE a = $1 AND b = $2 OR c = $3");
  });

  test("an empty list is an empty fragment", () => {
    expect(joinSql([]).text).toBe("");
    expect(joinSql([]).values).toEqual([]);
  });
});

describe("ident", () => {
  test("double-quotes parts and doubles embedded quotes", () => {
    expect(ident('we"ird').text).toBe('"we""ird"');
    expect(ident("MixedCase").text).toBe('"MixedCase"');
  });

  test.each([
    [[], "empty"],
    [[""], "empty"],
    [["a\0b"], "nul_character"],
    [["x".repeat(64)], "too_long"],
    [["é".repeat(32)], "too_long"],
  ])("rejects %j", (parts, reason) => {
    expect(() => ident(...parts)).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: expect.objectContaining({ reason }),
      }),
    );
  });
});

describe("validateSchemaName", () => {
  test("returns the default when the name is undefined", () => {
    expect(validateSchemaName(undefined, "approvals")).toBe("approvals");
  });

  test.each(["MixedCase", "_under", "a".repeat(63), "shared_inbox", "x1"])(
    "accepts %s and preserves case",
    (name) => {
      expect(validateSchemaName(name, "approvals")).toBe(name);
    },
  );

  test.each([
    ["public", "reserved"],
    ["PUBLIC", "reserved"],
    ["information_schema", "reserved"],
    ["pg_catalog", "reserved"],
    ["PG_custom", "reserved"],
    ["1abc", "malformed"],
    ["has-dash", "malformed"],
    ['quote"', "malformed"],
    ["", "malformed"],
    ["a".repeat(64), "malformed"],
    [42, "not_string"],
    [null, "not_string"],
  ])("rejects %j as %s", (name, reason) => {
    expect(() => validateSchemaName(name, "approvals")).toThrow(
      expect.objectContaining({ code: "INVALID_SCHEMA", details: { path: "schema", reason } }),
    );
  });
});

describe("defineMigrations", () => {
  const valid = {
    namespace: "approvals",
    defaultSchema: "approvals",
    migrations: [
      { version: 1, name: "0001_init", sql: "CREATE TABLE __SCHEMA__.a (id text);" },
      { version: 2, name: "0002_more", sql: "CREATE TABLE __SCHEMA__.b (id text);" },
    ],
  };

  test("returns a frozen copy", () => {
    const set = defineMigrations(valid);
    expect(set).toEqual({ ...valid, placeholder: "__SCHEMA__" });
    expect(Object.isFrozen(set)).toBe(true);
    expect(Object.isFrozen(set.migrations)).toBe(true);
    expect(Object.isFrozen(set.migrations[0])).toBe(true);
  });

  test.each([
    [{ ...valid, namespace: "Approvals" }, "migrations.namespace"],
    [{ ...valid, namespace: "" }, "migrations.namespace"],
    [{ ...valid, migrations: [] }, "migrations.migrations"],
    [
      { ...valid, migrations: [{ ...valid.migrations[0]!, version: 2 }] },
      "migrations.migrations[0].version",
    ],
    [
      { ...valid, migrations: [valid.migrations[0]!, { ...valid.migrations[1]!, version: 3 }] },
      "migrations.migrations[1].version",
    ],
    [
      { ...valid, migrations: [{ ...valid.migrations[0]!, name: "" }] },
      "migrations.migrations[0].name",
    ],
    [
      { ...valid, migrations: [{ ...valid.migrations[0]!, sql: " \n" }] },
      "migrations.migrations[0].sql",
    ],
    [{ ...valid, placeholder: "SCHEMA" }, "migrations.placeholder"],
    [{ ...valid, placeholder: "__schema__" }, "migrations.placeholder"],
    // Placeholders follow the token grammar, so the undeclared-token scan reads them whole.
    [{ ...valid, placeholder: "__APP__SCHEMA__" }, "migrations.placeholder"],
    [{ ...valid, placeholder: "__S___" }, "migrations.placeholder"],
  ])("rejects an invalid set (%#)", (input, path) => {
    expect(() => defineMigrations(input)).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: expect.objectContaining({ path }),
      }),
    );
  });

  test("rejects an undeclared __TOKEN__ at define time instead of rendering it literally", () => {
    const sql = "CREATE TABLE __SCHEMA__.a (id text REFERENCES __OTHER_SCHEMA__.b (id));";
    const declared = { ...valid, references: { OTHER_SCHEMA: { default: "other" } } };
    expect(() =>
      defineMigrations({
        ...declared,
        migrations: [valid.migrations[0]!, { ...valid.migrations[1]!, sql: `${sql} -- __TYPO__` }],
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: {
          path: "migrations.migrations[1].sql",
          reason: "undeclared_token",
          token: "__TYPO__",
        },
      }),
    );
    // A reference the set does not declare is refused the same way.
    expect(() =>
      defineMigrations({ ...valid, migrations: [{ ...valid.migrations[0]!, sql }] }),
    ).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ token: "__OTHER_SCHEMA__" }) }),
    );
    // A custom placeholder replaces __SCHEMA__, which is then undeclared.
    expect(() => defineMigrations({ ...valid, placeholder: "__LEGACY_SCHEMA__" })).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ token: "__SCHEMA__" }) }),
    );
    expect(() =>
      defineMigrations({ ...declared, migrations: [{ ...valid.migrations[0]!, sql }] }),
    ).not.toThrow();
    // The scan does not parse SQL: comments, string literals and quoted identifiers count.
    for (const text of ["-- __TODO__", "SELECT '__INIT__'", 'CREATE TABLE "__X__" (id int)']) {
      expect(() =>
        defineMigrations({ ...valid, migrations: [{ ...valid.migrations[0]!, sql: text }] }),
      ).toThrow(
        expect.objectContaining({
          details: expect.objectContaining({ reason: "undeclared_token" }),
        }),
      );
    }
  });

  test("rejects a reserved default schema", () => {
    expect(() => defineMigrations({ ...valid, defaultSchema: "public" })).toThrow(
      expect.objectContaining({ code: "INVALID_SCHEMA" }),
    );
  });
});
