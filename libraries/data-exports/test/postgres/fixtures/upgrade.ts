import { readFileSync } from "node:fs";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

const renameMarker = "-- PostgreSQL 18 and later store NOT NULL";

export function upgradeSql(): string {
  return readFileSync(new URL("./upgrade.sql", import.meta.url), "utf8");
}

/** The upgrade SQL split into the upgrade itself and the NOT NULL rename that follows it. */
export function upgradeBlocks(): { upgrade: string; renameNotNull: string } {
  const sql = upgradeSql();
  const split = sql.indexOf(renameMarker);
  return { upgrade: sql.slice(0, split), renameNotNull: sql.slice(split) };
}

/**
 * docs/snippets/rename-not-null.sql with this library's schema and tables filled in. The
 * upgrade fixture must equal it, so the snippet's own test covers the upgrade.
 */
export function canonicalRenameNotNull(): string {
  return readFileSync(
    new URL("../../../../../docs/snippets/rename-not-null.sql", import.meta.url),
    "utf8",
  )
    .replace("target_schema text := 'my_schema';", "target_schema text := 'data_exports';")
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      "target_tables text[] := ARRAY['run', 'part'];",
    );
}

/**
 * Columns, constraints and indexes of a schema, without its name. Constraints include
 * PostgreSQL 18+ NOT NULL rows (`contype = 'n'`), whose names survive a table rename.
 */
export async function catalog(executor: SqlExecutor, schema: string) {
  const columns = await executor.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
     FROM information_schema.columns WHERE table_schema=$1 AND table_name <> 'schema_migrations'
     ORDER BY table_name, column_name`,
    [schema],
  );
  const constraints = await executor.query(
    `SELECT c.conrelid::regclass::text LIKE '%part' AS on_part, c.conname,
       replace(pg_get_constraintdef(c.oid), $1, 'S') AS definition
     FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
     WHERE n.nspname=$2 AND c.conrelid::regclass::text NOT LIKE '%schema_migrations'
     ORDER BY c.conname`,
    [schema, schema],
  );
  const indexes = await executor.query(
    `SELECT indexname, replace(indexdef, $1, 'S') AS definition FROM pg_indexes
     WHERE schemaname=$2 AND tablename <> 'schema_migrations' ORDER BY indexname`,
    [schema, schema],
  );
  return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}
