import { sql } from "kysely";
import type { OperationNodeSource, RawBuilder } from "kysely";
import { rowDecodeFailed } from "../rows/scalars.ts";

/** Aggregates correlated child projections in the root statement's MVCC snapshot. */
export function aggregateRows(query: OperationNodeSource, order: RawBuilder<unknown>) {
  return sql<unknown[]>`(
    select coalesce(jsonb_agg(child_row order by ${order}), '[]'::jsonb)
    from (${query}) as child_row
  )`;
}

/** Rejects transports that do not decode the aggregate JSON array. */
export function childRows(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) return rowDecodeFailed(field);

  return value;
}
