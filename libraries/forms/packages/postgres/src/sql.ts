import { joinSql, sql } from "@makerkit/stack-kit/sql";
import type { SqlFragment } from "@makerkit/stack-kit/sql";

/** Runs one parameterized statement in the bound transaction and returns its rows. */
export type Execute = (statement: SqlFragment) => Promise<readonly unknown[]>;

/** Bind encoded JSON as text so drivers inferring jsonb never serialize it twice. */
export function jsonb(value: unknown): SqlFragment {
  const encoded = value == null ? null : JSON.stringify(value);
  return sql`${encoded}::text::jsonb`;
}

export function and(filters: readonly SqlFragment[]): SqlFragment {
  return joinSql(filters, sql` AND `);
}

/** Formats a timestamptz column as the API's UTC timestamp with milliseconds. */
export function utcTimestamp(column: SqlFragment): SqlFragment {
  return sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}
