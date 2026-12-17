import { readFileSync } from "node:fs";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

export function upgradeSql(): string {
  return readFileSync(new URL("./upgrade.sql", import.meta.url), "utf8");
}

/**
 * Columns, constraints and indexes of a schema, with the schema name masked. Constraints
 * include PostgreSQL 18+ NOT NULL rows (`contype = 'n'`), whose names survive a table rename.
 */
export async function catalog(executor: SqlExecutor, schema: string) {
  const columns = await executor.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
     FROM information_schema.columns WHERE table_schema=$1 AND table_name <> 'schema_migrations'
     ORDER BY table_name, column_name`,
    [schema],
  );
  const constraints = await executor.query(
    `SELECT c.conname, replace(pg_get_constraintdef(c.oid), $1, 'S') AS definition
     FROM pg_constraint c
     WHERE c.connamespace=$1::regnamespace AND c.conrelid::regclass::text NOT LIKE '%schema_migrations'
     ORDER BY c.conname`,
    [schema],
  );
  const indexes = await executor.query(
    `SELECT indexname, replace(indexdef, $1, 'S') AS definition FROM pg_indexes
     WHERE schemaname=$1 AND tablename <> 'schema_migrations' ORDER BY indexname`,
    [schema],
  );
  return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}
