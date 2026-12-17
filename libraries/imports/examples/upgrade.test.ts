// Each run overrides only the two schema names in the upgrade fixture.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test as testWithoutDatabase } from "node:test";
import { createImports } from "@makerkit/imports";
import { migrations, postgresImportsStore } from "@makerkit/imports/postgres";
import { PGlite } from "@electric-sql/pglite";
import { checkSchema, ident, migrate } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { connect } from "./database.ts";
import { databaseTest as test, databaseUrl } from "./environment.ts";
import { demoHost } from "./host.ts";
import { sources, support } from "./workflows.ts";

let database: Awaited<ReturnType<typeof connect>>;
const run = randomBytes(5).toString("hex");
const previewSchema = `imports_preview_${run}`;
const upgradedSchema = `imports_upgraded_${run}`;
const freshSchema = `imports_fresh_${run}`;
const missingSchema = `imports_missing_${run}`;
const strandedSchema = `imports_stranded_${run}`;
const emptyPreviewSchema = `imports_empty_${run}`;
const emptyTargetSchema = `imports_empty_target_${run}`;

async function dropSchemas() {
  for (const schema of [
    previewSchema,
    upgradedSchema,
    freshSchema,
    missingSchema,
    strandedSchema,
  ]) {
    await database.pool.query(`drop schema if exists ${ident(schema).text} cascade`);
  }
}

before(async () => {
  if (!databaseUrl) return;
  database = await connect(databaseUrl);
});
after(async () => {
  if (!database) return;
  try {
    await dropSchemas();
  } finally {
    await database.close();
  }
});

/** The upgrade SQL with only its two schema variables set. */
async function upgradeSql(preview = previewSchema, target = upgradedSchema) {
  const script = await readFile(new URL("./fixtures/upgrade.sql", import.meta.url), "utf8");
  const setVariable = (sql: string, name: string, value: string) => {
    const declaration = `${name} text := '`;
    assert.equal(sql.split(declaration).length, 2, `the SQL declares ${name} once`);
    return sql.replace(new RegExp(`${name} text := '[^']*'`), `${name} text := '${value}'`);
  };
  return setVariable(setVariable(script, "preview_schema", preview), "target_schema", target);
}

/**
 * Columns, constraints and indexes, relative to the schema; column order is excluded.
 * Constraints include PostgreSQL 18+ NOT NULL rows (`contype = 'n'`), whose names derive from
 * the table name when they are created.
 */
async function describeSchema(
  schema: string,
  executor: TransactionalSqlExecutor = database.executor,
) {
  return executor.transaction(async (tx) => {
    await tx.query(`set local search_path to ${ident(schema).text}`, []);
    const { rows } = await tx.query<{ entry: string }>(
      `SELECT format('column %s.%s %s %s %s', cl.relname, a.attname,
           format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END,
           coalesce(pg_get_expr(d.adbin, d.adrelid), '')) AS entry
         FROM pg_attribute a
         JOIN pg_class cl ON cl.oid = a.attrelid
         LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
         WHERE cl.relnamespace = quote_ident($1)::regnamespace AND cl.relkind IN ('r', 'p')
           AND a.attnum > 0 AND NOT a.attisdropped AND cl.relname <> 'schema_migrations'
       UNION ALL
       SELECT format('constraint %s.%s %s', cl.relname, co.conname, pg_get_constraintdef(co.oid))
         FROM pg_constraint co JOIN pg_class cl ON cl.oid = co.conrelid
         WHERE cl.relnamespace = quote_ident($1)::regnamespace
           AND cl.relname <> 'schema_migrations'
       UNION ALL
       SELECT format('index %s %s', indexname, replace(indexdef, quote_ident($1) || '.', ''))
         FROM pg_indexes WHERE schemaname = $1 AND tablename <> 'schema_migrations'
       ORDER BY 1`,
      [schema],
    );
    return rows.map((row) => row.entry);
  });
}

void test("a 0.2 preview install upgrades in place and keeps its runs", async () => {
  const preview = await readFile(new URL("./fixtures/preview-0.2.sql", import.meta.url), "utf8");
  await database.pool.query(preview.replaceAll("makerkit_imports", previewSchema));
  const tenantId = "upgrade-tenant";
  // Two host codes, including the name reserved for host rejections in the new release.
  await database.pool.query(
    `insert into ${previewSchema}.runs
       (tenant_id, run_id, definition, status, source_count, checkpoint, created, rejected)
     values ('upgrade-tenant', 'old', 'old-definition', 'complete', 3, 3, 1, 2);
     insert into ${previewSchema}.rows
       (tenant_id, run_id, ordinal, entity, external_key, source_file, source_row, plan, result)
     values
       ('upgrade-tenant', 'old', 1, 'customer', 'C1', 'customer.csv', 2,
        '{"verdict":{"action":"create"},"current":null,"links":{}}',
        '{"outcome":"created","target":{"id":"1","revision":"1"}}'),
       ('upgrade-tenant', 'old', 2, 'customer', 'C2', 'customer.csv', 3,
        '{"verdict":{"action":"rejected","diagnostic":{"code":"REQUIRED","field":"label","reason":"empty"}},"current":null,"links":{}}',
        '{"outcome":"rejected","diagnostic":{"code":"REQUIRED","field":"label","reason":"empty"}}'),
       ('upgrade-tenant', 'old', 3, 'customer', 'C3', 'customer.csv', 4,
        '{"verdict":{"action":"rejected","diagnostic":{"code":"HOST_REJECTED"}},"current":null,"links":{}}',
        '{"outcome":"rejected","diagnostic":{"code":"HOST_REJECTED"}}')`,
  );

  const sql = await upgradeSql();
  for (let attempt = 0; attempt < 2; attempt++) {
    await database.executor.transaction((tx) => tx.query(sql, []));
  }
  const result = await migrate({
    executor: database.executor,
    migrations,
    schema: upgradedSchema,
    baseline: 1,
  });
  assert.equal(result.schema, upgradedSchema);
  assert.deepEqual(
    result.baselined.map((migration) => migration.version),
    [1],
  );
  assert.deepEqual(result.applied, []);
  const checked = await checkSchema({
    executor: database.executor,
    migrations,
    schema: upgradedSchema,
  });
  assert.equal(checked.version, 1);
  await migrate({ executor: database.executor, migrations, schema: freshSchema });
  const fresh = await describeSchema(freshSchema);
  assert.ok(fresh.length > 10);
  assert.deepEqual(await describeSchema(upgradedSchema), fresh);
  assert.equal(
    (await database.pool.query(`select 1 from pg_namespace where nspname = $1`, [previewSchema]))
      .rowCount,
    0,
  );

  const store = postgresImportsStore(database.executor, { schema: upgradedSchema });
  const host = demoHost({ tenantId, table: database.records });
  const imports = createImports({ store, definition: support, host }).forTenant(tenantId, {
    actorId: "upgrade-operator",
  });
  assert.equal((await imports.report("old")).status, "complete");
  const old = await imports.row({ runId: "old", file: "customer.csv", row: 3 });
  const rejected = { code: "HOST_REJECTED", reason: "REQUIRED", field: "label" };
  assert.deepEqual(old?.result, { outcome: "rejected", diagnostic: rejected });
  assert.deepEqual(old?.preview, { action: "rejected", diagnostic: rejected });
  const collision = await imports.row({ runId: "old", file: "customer.csv", row: 4 });
  const diagnostic = { code: "HOST_REJECTED", reason: "HOST_REJECTED" };
  assert.deepEqual(collision?.preview, { action: "rejected", diagnostic });
  assert.deepEqual(collision?.result, { outcome: "rejected", diagnostic });

  await imports.stage("new", sources("support"));
  await imports.preview("new");
  let checkpoint = 0;
  for (;;) {
    const next = await imports.runBatch({ runId: "new", checkpoint, size: 10 });
    if (next.status === "complete") break;
    assert.equal(next.status, "running");
    checkpoint = next.checkpoint;
  }
  assert.deepEqual(await imports.reconcile("new"), { status: "reconciled" });
});

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows, so it
// runs without STACK_TEST_DATABASE_URL. The upgrade renames the schema but keeps the table
// names, so the NOT NULL names, which derive from the table and column, already match a fresh
// install's and the upgrade needs no NOT NULL rename.
void testWithoutDatabase(
  "on PostgreSQL 18+, an upgraded 0.2 install has the fresh install's NOT NULL names",
  async () => {
    const pglite = new PGlite();
    const executor = fromPGlite(pglite);
    try {
      const preview = await readFile(
        new URL("./fixtures/preview-0.2.sql", import.meta.url),
        "utf8",
      );
      await executor.transaction((tx) => tx.query(preview, []));
      const sql = await upgradeSql("makerkit_imports", "imports");
      await executor.transaction((tx) => tx.query(sql, []));
      await executor.transaction((tx) => tx.query(sql, []));
      await migrate({ executor, migrations, schema: "imports", baseline: 1 });
      await migrate({ executor, migrations, schema: "imports_fresh" });
      const fresh = await describeSchema("imports_fresh", executor);
      assert.ok(fresh.includes("constraint runs.runs_tenant_id_not_null NOT NULL tenant_id"));
      assert.deepEqual(await describeSchema("imports", executor), fresh);
    } finally {
      await pglite.close();
    }
  },
);

void test("the upgrade SQL refuses a preview_schema that holds no 0.2 tables", async () => {
  // Regression: it returned silently, and `migrate({ baseline: 1 })` then recorded an empty
  // schema as installed.
  const sql = await upgradeSql(missingSchema, strandedSchema);
  await assert.rejects(
    database.executor.transaction((tx) => tx.query(sql, [])),
    /No preview import tables in schema/,
  );
  const { rows } = await database.pool.query(
    "select 1 from pg_namespace where nspname = any($1::text[])",
    [[missingSchema, strandedSchema]],
  );
  assert.deepEqual(rows, []);
});

void test("the upgrade SQL refuses an existing preview schema without the 0.2 tables and changes nothing", async () => {
  // The block renames the preview schema before it checks for the tables; the refusal must
  // roll that rename back. Only `rows` exists here, so the check must also require `runs`.
  await database.pool.query(
    `create schema ${ident(emptyPreviewSchema).text};
     create table ${ident(emptyPreviewSchema, "rows").text} (tenant_id text)`,
  );
  const sql = await upgradeSql(emptyPreviewSchema, emptyTargetSchema);
  await assert.rejects(
    database.executor.transaction((tx) => tx.query(sql, [])),
    /No preview import tables in schema/,
  );
  const { rows: schemas } = await database.pool.query<{ name: string }>(
    "select nspname as name from pg_namespace where nspname = any($1::text[]) order by 1",
    [[emptyPreviewSchema, emptyTargetSchema]],
  );
  assert.deepEqual(schemas, [{ name: emptyPreviewSchema }]);
  const { rows: tables } = await database.pool.query<{ name: string }>(
    "select tablename as name from pg_tables where schemaname = $1",
    [emptyPreviewSchema],
  );
  assert.deepEqual(tables, [{ name: "rows" }]);
});
