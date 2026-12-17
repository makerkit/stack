import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { expect, test } from "vite-plus/test";
import { migrations } from "../src/postgres.ts";

const renameMarker = "-- PostgreSQL 18 and later store NOT NULL";
const renameEnd = "$rename_not_null$;\n";

const previewSchema = readFileSync(
  new URL("./fixtures/preview-schema.sql", import.meta.url),
  "utf8",
);

const upgradeSql = readFileSync(new URL("./fixtures/upgrade.sql", import.meta.url), "utf8");

/** The NOT NULL rename block in the upgrade fixture. */
function migratingRenameNotNull(): string {
  const sql = upgradeSql;
  const start = sql.indexOf(renameMarker);
  return sql.slice(start, sql.indexOf(renameEnd, start) + renameEnd.length);
}

/** docs/snippets/rename-not-null.sql with this library's schema and tables filled in. */
function canonicalRenameNotNull(): string {
  return readFileSync(
    new URL("../../../docs/snippets/rename-not-null.sql", import.meta.url),
    "utf8",
  )
    .replace("target_schema text := 'my_schema';", "target_schema text := 'notifications';")
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      "target_tables text[] := ARRAY['preference', 'notification'];",
    );
}

/**
 * Columns, constraints and indexes of a schema, with the schema name normalized. Constraints
 * include PostgreSQL 18+ NOT NULL rows (`contype = 'n'`), whose names survive a table rename.
 */
async function describeSchema(executor: SqlExecutor, schema: string) {
  const { rows } = await executor.query<{ kind: string; name: string; definition: string }>(
    `SELECT 'column' AS kind, table_name || '.' || column_name AS name,
            concat_ws(' ', data_type, is_nullable, column_default, ordinal_position) AS definition
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name <> 'schema_migrations'
     UNION ALL
     SELECT 'constraint', conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid)
       FROM pg_catalog.pg_constraint
      WHERE connamespace = $1::regnamespace
        AND conrelid::regclass::text NOT LIKE '%schema_migrations'
     UNION ALL
     SELECT 'index', indexname, indexdef FROM pg_catalog.pg_indexes
      WHERE schemaname = $1 AND tablename <> 'schema_migrations'
     ORDER BY 1, 2`,
    [schema],
  );
  return rows.map((row) => ({
    ...row,
    name: row.name.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""),
    definition: row.definition.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""),
  }));
}

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows. The
// local and CI PostgreSQL servers may be older, so this is where the upgrade SQL meets them.
test("the preview upgrade renames PostgreSQL 18 NOT NULL constraints to the fresh-install names", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.query(previewSchema, []);
    // The upgrade script opens and commits its own transaction.
    await executor.query(upgradeSql, []);
    await executor.query(upgradeSql, []);
    await migrate({ executor, migrations, schema: "notifications", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await describeSchema(executor, "fresh");
    expect(expected).toContainEqual({
      kind: "constraint",
      name: "notification.notification_tenant_id_not_null",
      definition: "NOT NULL tenant_id",
    });
    const upgraded = await describeSchema(executor, "notifications");
    expect(upgraded).toEqual(expected);
    expect(upgraded.filter(({ name }) => name.includes("makerkit"))).toEqual([]);
  } finally {
    await database.close();
  }
});

test("the upgrade refuses inaccessible preview receipts and preferences without moving them", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.query(previewSchema, []);
    await executor.query(
      `INSERT INTO makerkit_notification
        (id,tenant_id,recipient_id,event_key,topic,title,body,defaults,inbox,email_state)
       VALUES ('old','t','r',$1,'news','Title','Body','{"inbox":true,"email":false}',true,'suppressed')`,
      ["event\tkey"],
    );
    await expect(executor.query(upgradeSql, [])).rejects.toThrow(/event_key/);
    await executor.query("ROLLBACK", []);
    await executor.query("UPDATE makerkit_notification SET event_key = 'remapped'", []);
    await executor.query(
      "INSERT INTO makerkit_notification_preferences VALUES ('t','r',$1,true,false)",
      ["news\u007f"],
    );
    await expect(executor.query(upgradeSql, [])).rejects.toThrow(/topic/);
    await executor.query("ROLLBACK", []);
    await executor.query("UPDATE makerkit_notification_preferences SET topic = 'news'", []);
    await executor.query(upgradeSql, []);
    expect(
      (await executor.query("SELECT event_key FROM notifications.notification", [])).rows,
    ).toEqual([{ event_key: "remapped" }]);
  } finally {
    await database.close();
  }
});

test("the upgrade embeds the shared NOT NULL rename snippet verbatim", () => {
  expect(migratingRenameNotNull()).toBe(canonicalRenameNotNull());
});

test("the NOT NULL rename stops when run in a separate transaction from the upgrade", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.query(previewSchema, []);
    const sql = upgradeSql;
    const split = sql.indexOf(renameMarker);
    const upgrade = sql.slice(sql.indexOf("DO $upgrade$"), split);
    // As if the BEGIN and COMMIT around the two blocks were dropped: each commits on its own.
    await executor.transaction((tx) => tx.query(upgrade, []));
    await expect(
      executor.transaction((tx) => tx.query(migratingRenameNotNull(), [])),
    ).rejects.toThrow("stack.upgrade_schema is not set");
  } finally {
    await database.close();
  }
});
