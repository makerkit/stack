import { readFileSync } from "node:fs";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

function migratingSql(): string {
  return readFileSync(new URL("./upgrade.sql", import.meta.url), "utf8");
}

/** The upgrade SQL, moving `oldSchema` into `newSchema`; `targetSchema` fills the NOT NULL rename. */
export function upgradeSql(oldSchema: string, newSchema: string, targetSchema = newSchema): string {
  return migratingSql()
    .replace("old_schema text := 'public'", `old_schema text := '${oldSchema}'`)
    .replace("new_schema text := 'usage_metering'", `new_schema text := '${newSchema}'`)
    .replace("target_schema text := 'usage_metering'", `target_schema text := '${targetSchema}'`);
}

/**
 * docs/snippets/rename-not-null.sql with this library's schema and tables filled in. The
 * upgrade fixture must equal it, so the snippet's own test covers the upgrade.
 */
export function canonicalRenameNotNull(): string {
  return readFileSync(
    new URL("../../../../docs/snippets/rename-not-null.sql", import.meta.url),
    "utf8",
  )
    .replace("target_schema text := 'my_schema';", "target_schema text := 'usage_metering';")
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      "target_tables text[] := ARRAY['event', 'daily_usage'];",
    );
}

/** The NOT NULL rename block in the upgrade fixture. */
export function migratingRenameNotNull(): string {
  const sql = migratingSql();
  return sql.slice(sql.indexOf("-- PostgreSQL 18 and later store NOT NULL"));
}

/**
 * Columns, constraints, indexes, triggers and functions of a schema, with the schema name
 * normalized. Constraints include PostgreSQL 18+ NOT NULL rows (`contype = 'n'`), whose names
 * survive a table rename.
 */
export async function describeSchema(executor: SqlExecutor, schema: string) {
  const { rows } = await executor.query<{ kind: string; name: string; definition: string }>(
    `SELECT 'column' AS kind, table_name || '.' || column_name AS name,
            concat_ws(' ', data_type, is_nullable, column_default, ordinal_position) AS definition
       FROM information_schema.columns WHERE table_schema = $1
     UNION ALL
     SELECT 'constraint', conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid)
       FROM pg_catalog.pg_constraint WHERE connamespace = $1::regnamespace
     UNION ALL
     SELECT 'index', indexname, indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1
     UNION ALL
     SELECT 'trigger', tgname, pg_get_triggerdef(t.oid)
       FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = $1::regnamespace AND NOT t.tgisinternal
     UNION ALL
     SELECT 'function', proname, pg_get_functiondef(p.oid) || coalesce(proacl::text, '')
       FROM pg_catalog.pg_proc p WHERE pronamespace = $1::regnamespace
     ORDER BY 1, 2`,
    [schema],
  );
  return rows.map((row) => ({
    ...row,
    name: row.name.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""),
    definition: row.definition.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, ""),
  }));
}
