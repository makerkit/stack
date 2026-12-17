// Catalog helpers shared by the PostgreSQL suite and the PGlite upgrade test. They read no
// environment, so unit tests can import them.
import { readFileSync } from "node:fs";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

export const upgradeSql = readFileSync(new URL("./upgrade.sql", import.meta.url), "utf8");

/**
 * Columns, constraints and indexes of a schema, rendered relative to that schema so two
 * schemas built differently compare equal when their objects match.
 *
 * Constraints include PostgreSQL 18+ NOT NULL rows (`contype = 'n'`), whose names survive a
 * table rename, so an upgrade must rename them to match.
 *
 * Columns compare as a set sorted by name, so column order is deliberately excluded: an
 * upgrade appends new columns with `ADD COLUMN`, and PostgreSQL cannot reorder them without
 * rewriting the table. Types come from `pg_attribute` with their typmod, so `timestamptz(3)`
 * and `timestamptz` differ.
 */
export async function describeSchema(
  executor: TransactionalSqlExecutor,
  schema: string,
): Promise<string[]> {
  return executor.transaction(async (tx) => {
    await tx.query(`SET LOCAL search_path TO "${schema}"`, []);
    const { rows } = await tx.query<{ entry: string }>(
      `SELECT format('column %s.%s %s %s %s', cl.relname, a.attname,
           format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END,
           coalesce(pg_get_expr(d.adbin, d.adrelid), '')) AS entry
         FROM pg_attribute a
         JOIN pg_class cl ON cl.oid = a.attrelid
         LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
         WHERE cl.relnamespace = quote_ident($1)::regnamespace AND cl.relkind IN ('r', 'p')
           AND a.attnum > 0 AND NOT a.attisdropped
       UNION ALL
       SELECT format('constraint %s.%s %s', cl.relname, co.conname, pg_get_constraintdef(co.oid))
         FROM pg_constraint co JOIN pg_class cl ON cl.oid = co.conrelid
         WHERE cl.relnamespace = quote_ident($1)::regnamespace
       UNION ALL
       SELECT format('index %s %s', indexname, replace(indexdef, quote_ident($1) || '.', ''))
         FROM pg_indexes WHERE schemaname = $1 AND tablename <> 'schema_migrations'
       ORDER BY 1`,
      [schema],
    );
    return rows.map((row) => row.entry).filter((entry) => !entry.includes("schema_migrations"));
  });
}
