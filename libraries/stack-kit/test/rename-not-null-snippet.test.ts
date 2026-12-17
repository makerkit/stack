import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vite-plus/test";

// docs/snippets/rename-not-null.sql is copied into library upgrade fixtures. This test
// holds it to PostgreSQL's own choice of names: PGlite 0.6 runs PostgreSQL 19, which stores NOT
// NULL as named constraints, so a fresh CREATE TABLE is the ground truth.
const snippet = readFileSync(
  new URL("../../../docs/snippets/rename-not-null.sql", import.meta.url),
  "utf8",
);

/**
 * The snippet filled in for `schema`, preceded by the setting an upgrade block records in the
 * same transaction; pass `recorded: null` for the snippet alone.
 */
function renameNotNull(
  schema: string,
  tables: readonly string[],
  order: readonly string[] = [],
  recorded: string | null = schema,
): string {
  const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
  const filled = snippet
    .replace("target_schema text := 'my_schema';", `target_schema text := '${schema}';`)
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      `target_tables text[] := ARRAY[${list(tables)}];`,
    )
    .replace(
      "not_null_order text[] := ARRAY[]::text[];",
      order.length === 0
        ? "not_null_order text[] := ARRAY[]::text[];"
        : `not_null_order text[] := ARRAY[${list(order)}];`,
    );
  if (!filled.includes(`target_schema text := '${schema}';`)) {
    throw new Error("the snippet's parameter lines changed");
  }
  return recorded === null
    ? filled
    : `SELECT set_config('stack.upgrade_schema', '${recorded}', true);\n${filled}`;
}

const longTable = "subscription_entitlement_overrides_by_tenant_and_region_x";
const longColumn = "organization_billing_customer_identifier_for_the_ledger";
const wideTable = "ééééééééééééééééééééééééééééééé";
const wideColumn = "ççççççççççççççççç";

/** Tables in creation order; `listed` are the ones the snippet names. */
const listed = [
  longTable,
  "short",
  "both_long_table_name_that_goes_on_and_on_and_on_and_on",
  wideTable,
  "collides",
  "swapped",
  "parent",
  "child",
] as const;

/** Creates the tricky tables in `schema`; `prefix` gives them other names to rename from. */
function create(schema: string, prefix: string): string {
  const name = (table: string) => `"${schema}"."${prefix}${table}"`;
  return `
    CREATE TABLE ${name(longTable)} (id int NOT NULL);
    CREATE TABLE ${name("short")} ("${longColumn}" int NOT NULL);
    CREATE TABLE ${name("both_long_table_name_that_goes_on_and_on_and_on_and_on")}
      ("${longColumn}" int NOT NULL, b int NOT NULL);
    CREATE TABLE ${name(wideTable)} ("${wideColumn}" int NOT NULL);
    -- Another table's CHECK already holds collides_x_not_null and collides_x_not_null1.
    CREATE TABLE ${name("blocker")} (v int,
      CONSTRAINT collides_x_not_null CHECK (v > 0), CONSTRAINT collides_x_not_null1 CHECK (v > 1));
    CREATE TABLE ${name("collides")} (x int NOT NULL);
    CREATE TABLE ${name("swapped")} (a int NOT NULL, b int NOT NULL);
    CREATE TABLE ${name("parent")} (p int NOT NULL);
    CREATE TABLE ${name("child")} (c int NOT NULL) INHERITS (${name("parent")});
    CREATE TABLE ${name("unrelated")} (u int NOT NULL);`;
}

/** Each NOT NULL row's name with its inheritance state, which a rename must not change. */
async function notNullRows(db: PGlite, schema: string) {
  const { rows } = await db.query(
    `SELECT t.relname AS table, c.conname AS name, c.conislocal, c.coninhcount
       FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      WHERE c.connamespace = $1::regnamespace AND c.contype = 'n'
      ORDER BY 1, 2`,
    [schema],
  );
  return rows;
}

async function notNullNames(db: PGlite, schema: string) {
  const { rows } = await db.query<{ table: string; column: string; name: string }>(
    `SELECT t.relname AS table, a.attname AS column, c.conname AS name
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.connamespace = $1::regnamespace AND c.contype = 'n'
      ORDER BY 1, 2`,
    [schema],
  );
  return rows;
}

test("the NOT NULL rename snippet chooses the names a fresh CREATE TABLE chooses", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE SCHEMA fresh; CREATE SCHEMA upgraded; ${create("fresh", "")}`);
    // The upgraded copy is created under old names and renamed, as a preview install is.
    await db.exec(create("upgraded", "old_"));
    for (const table of [...listed, "blocker", "unrelated"]) {
      await db.exec(`ALTER TABLE upgraded."old_${table}" RENAME TO "${table}"`);
    }
    // Two constraints holding each other's fresh names must swap.
    await db.exec(`
      ALTER TABLE upgraded.swapped RENAME CONSTRAINT old_swapped_a_not_null TO tmp;
      ALTER TABLE upgraded.swapped RENAME CONSTRAINT old_swapped_b_not_null TO swapped_a_not_null;
      ALTER TABLE upgraded.swapped RENAME CONSTRAINT tmp TO swapped_b_not_null;`);

    const fresh = await notNullNames(db, "fresh");
    expect(fresh).toEqual(
      expect.arrayContaining([
        {
          table: longTable,
          column: "id",
          name: "subscription_entitlement_overrides_by_tenant_and_re_id_not_null",
        },
        {
          table: "both_long_table_name_that_goes_on_and_on_and_on_and_on",
          column: longColumn,
          name: "both_long_table_name_that_g_organization_billing_custo_not_null",
        },
        { table: wideTable, column: wideColumn, name: "ééééééééééééé_ççççççççççççç_not_null" },
        { table: "collides", column: "x", name: "collides_x_not_null2" },
        { table: "child", column: "c", name: "child_c_not_null" },
        { table: "child", column: "p", name: "parent_p_not_null" },
      ]),
    );
    const unrelatedBefore = (await notNullNames(db, "upgraded")).filter(
      ({ table }) => table === "unrelated",
    );
    expect(unrelatedBefore).toEqual([
      { table: "unrelated", column: "u", name: "old_unrelated_u_not_null" },
    ]);

    await db.exec(renameNotNull("upgraded", listed));
    await db.exec(renameNotNull("upgraded", listed));

    const upgraded = await notNullNames(db, "upgraded");
    expect(upgraded.filter(({ table }) => table !== "unrelated")).toEqual(
      fresh.filter(({ table }) => table !== "unrelated"),
    );
    expect(upgraded.filter(({ table }) => table === "unrelated")).toEqual(unrelatedBefore);
  } finally {
    await db.close();
  }
});

test("the NOT NULL rename snippet leaves correct names untouched on a second run", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE SCHEMA s; ${create("s", "")}`);
    const before = await db.query(`SELECT oid, conname, xmin::text FROM pg_catalog.pg_constraint
      WHERE connamespace = 's'::regnamespace ORDER BY oid`);
    await db.exec(renameNotNull("s", listed));
    const after = await db.query(`SELECT oid, conname, xmin::text FROM pg_catalog.pg_constraint
      WHERE connamespace = 's'::regnamespace ORDER BY oid`);
    expect(after.rows).toEqual(before.rows);
  } finally {
    await db.close();
  }
});

/** Creates `ddl(schema, prefix)` fresh and under old names, renames the old ones, then upgrades. */
async function freshAndUpgraded(
  ddl: (schema: string, prefix: string) => string,
  tables: readonly string[],
  order: readonly string[] = [],
) {
  const db = new PGlite();
  await db.exec(
    `CREATE SCHEMA fresh; CREATE SCHEMA upgraded; ${ddl("fresh", "")} ${ddl("upgraded", "old_")}`,
  );
  for (const table of tables)
    await db.exec(`ALTER TABLE upgraded."old_${table}" RENAME TO "${table}"`);
  const run = () => db.exec(renameNotNull("upgraded", tables, order));
  return {
    db,
    run,
    fresh: () => notNullNames(db, "fresh"),
    upgraded: () => notNullNames(db, "upgraded"),
  };
}

async function expectFreshNames(...args: Parameters<typeof freshAndUpgraded>) {
  const { db, run, fresh, upgraded } = await freshAndUpgraded(...args);
  try {
    await run();
    await run();
    expect(await upgraded()).toEqual(await fresh());
    expect(await notNullRows(db, "upgraded")).toEqual(await notNullRows(db, "fresh"));
  } finally {
    await db.close();
  }
}

test("a domain's NOT NULL constraint in the schema takes its name", async () => {
  await expectFreshNames(
    (s, p) =>
      `CREATE DOMAIN ${s}.foo_bar AS int NOT NULL; CREATE TABLE ${s}.${p}foo (bar int NOT NULL);`,
    ["foo"],
  );
});

test("a partition created with PARTITION OF follows its parent's new name", async () => {
  await expectFreshNames(
    (s, p) => `CREATE TABLE ${s}.${p}pt (k int NOT NULL, j int NOT NULL) PARTITION BY LIST (k);
      CREATE TABLE ${s}.${p}pt_1 PARTITION OF ${s}.${p}pt FOR VALUES IN (1);`,
    ["pt", "pt_1"],
  );
});

const a60 = "a".repeat(60);
const b60 = "b".repeat(60);

test("PRIMARY KEY columns are named after inline NOT NULLs when the order is given (order)", async () => {
  const ddl = (s: string, p: string) =>
    `CREATE TABLE ${s}.${p}t ("${a60}1" int, "${a60}2" int NOT NULL, PRIMARY KEY ("${a60}1"));`;
  const { db, fresh } = await freshAndUpgraded(ddl, ["t"]);
  // The two names truncate to one prefix, so the order decides which gets the suffix.
  expect((await fresh()).map(({ name }) => name.slice(-9))).toEqual(["not_null1", "_not_null"]);
  await db.close();
  await expectFreshNames(ddl, ["t"], [`t.${a60}2`, `t.${a60}1`]);
});

test("SET NOT NULL after CREATE TABLE is named last when the order is given (order)", async () => {
  await expectFreshNames(
    (s, p) => `CREATE TABLE ${s}.${p}t ("${b60}1" int, "${b60}2" int NOT NULL);
      ALTER TABLE ${s}.${p}t ALTER COLUMN "${b60}1" SET NOT NULL;`,
    ["t"],
    [`t.${b60}2`, `t.${b60}1`],
  );
});

test("a child that declares its own NOT NULL on an inherited column stops the block", async () => {
  const { db, run, fresh, upgraded } = await freshAndUpgraded(
    (s, p) => `CREATE TABLE ${s}.${p}parent (p int NOT NULL);
      CREATE TABLE ${s}.${p}child (p int NOT NULL) INHERITS (${s}.${p}parent);`,
    ["parent", "child"],
  );
  try {
    const before = await upgraded();
    const error: unknown = await run().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      message: expect.stringMatching(
        /cannot rename NOT NULL constraint old_child_p_not_null of upgraded\.child: .* renamed nothing, the parent included/,
      ),
      hint: expect.stringContaining(
        "ALTER TABLE upgraded.child NO INHERIT upgraded.parent; <the upgrade>; " +
          "ALTER TABLE upgraded.child INHERIT upgraded.parent;",
      ),
    });
    // The whole block aborted, so the parent kept its old name too.
    expect(await upgraded()).toEqual(before);

    // The route the hint names reaches the fresh names.
    await db.exec(`BEGIN;
      ALTER TABLE upgraded.child NO INHERIT upgraded.parent;
      ${renameNotNull("upgraded", ["parent", "child"])}
      ALTER TABLE upgraded.child INHERIT upgraded.parent;
      COMMIT;`);
    await run();
    expect(await notNullRows(db, "upgraded")).toEqual(await notNullRows(db, "fresh"));
    expect(await upgraded()).toEqual(await fresh());
  } finally {
    await db.close();
  }
});

test("a child's SET NOT NULL on an inherited column follows its parent's name", async () => {
  await expectFreshNames(
    (s, p) => `CREATE TABLE ${s}.${p}parent (p int NOT NULL);
      CREATE TABLE ${s}.${p}child () INHERITS (${s}.${p}parent);
      ALTER TABLE ${s}.${p}child ALTER COLUMN p SET NOT NULL;`,
    ["parent", "child"],
  );
});

test("a child of two parents stops the block", async () => {
  const { db, run } = await freshAndUpgraded(
    (s, p) => `CREATE TABLE ${s}.${p}p1 (x int NOT NULL); CREATE TABLE ${s}.${p}p2 (x int NOT NULL);
      CREATE TABLE ${s}.${p}c () INHERITS (${s}.${p}p1, ${s}.${p}p2);`,
    ["p1", "p2", "c"],
  );
  try {
    await expect(run()).rejects.toThrow(/cannot rename NOT NULL constraint/);
  } finally {
    await db.close();
  }
});

test("the block refuses to run outside the upgrade's transaction", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE SCHEMA u; CREATE TABLE u.t (x int NOT NULL);`);
    // Separate transactions, as psql runs statements without -1: the setting is gone.
    await db.exec(`DO $$ BEGIN PERFORM set_config('stack.upgrade_schema', 'u', true); END $$;`);
    const error: unknown = await db.exec(renameNotNull("u", ["t"], [], null)).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      message: expect.stringContaining("stack.upgrade_schema is not set"),
      hint: expect.stringContaining("one transaction"),
    });
  } finally {
    await db.close();
  }
});

test("the block refuses a missing schema, a missing table and a schema other than the upgrade's", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE SCHEMA u; CREATE TABLE u.t (x int NOT NULL);`);
    await expect(db.exec(renameNotNull("limits", ["t"]))).rejects.toThrow(
      "schema limits does not exist",
    );
    await expect(db.exec(renameNotNull("u", ["t", "gone"]))).rejects.toThrow(
      "schema u has no table gone",
    );
    await expect(db.exec(renameNotNull("u", ["t"], ["t.y"]))).rejects.toThrow(/not_null_order/);
    await expect(db.exec(renameNotNull("u", ["t"], ["t.x", "t.x"]))).rejects.toThrow(
      /not_null_order .* exactly once/,
    );
    await db.exec(`CREATE SCHEMA other; CREATE TABLE other.t (x int NOT NULL)`);
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('stack.upgrade_schema', 'u', true)`);
        await tx.exec(renameNotNull("other", ["t"], [], null));
      }),
    ).rejects.toThrow("The upgrade block recorded schema u, but target_schema is other");
  } finally {
    await db.close();
  }
});
