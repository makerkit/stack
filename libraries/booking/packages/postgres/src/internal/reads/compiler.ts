import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from "kysely";
import type { CompiledQuery, SelectQueryBuilder } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { CursorContext } from "../cursor.ts";
import { decodeCursor, validateLimit } from "../cursor.ts";
import {
  concurrencyError,
  driverError,
  isTransactionAbortCode,
  normalizeDriverError,
} from "../driver-errors.ts";
import { validateSchemaName } from "../schema-name.ts";
import type { Database } from "./database.ts";

/** Creates a PostgreSQL SQL builder with no pool, connection, or executing driver. */
export function createReadDatabase(schema = "booking"): Kysely<Database> {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }).withSchema(validateSchemaName(schema));
}

/** Starts a domain query with its mandatory, bound tenant predicate, including child tables. */
export function tenantSelect<T extends keyof Database>(
  db: Kysely<Database>,
  table: T,
  tenantId: string,
) {
  // Table names here are literal Database keys, never aliases or table expressions.
  // Kysely's conditional SelectFrom type cannot resolve a generic key until asserted.
  const query = db.selectFrom(table) as SelectQueryBuilder<Database, T, Record<never, never>>;
  return query.where(sql<boolean>`${sql.ref(`${table}.tenant_id`)} = ${tenantId}`);
}

/** Applies root keyset ordering and one lookahead row before any child hydration. */
export function paginateQuery<DB, TB extends keyof DB, O>(
  query: SelectQueryBuilder<DB, TB, O>,
  context: CursorContext,
  input: { limit: number; cursor?: string },
): SelectQueryBuilder<DB, TB, O> {
  const limit = validateLimit(input.limit);
  const id = sql`${sql.ref("id")} collate "C"`;
  if (input.cursor !== undefined) {
    const after = decodeCursor(input.cursor, context);
    query =
      context.collection === "bookings"
        ? query.where(
            sql<boolean>`(${sql.ref("starts_at")}, ${id}) > (${after.startsAt}::timestamptz, ${after.id}::text collate "C")`,
          )
        : query.where(sql<boolean>`${id} > ${after.id}::text collate "C"`);
  }
  if (context.collection === "bookings") query = query.orderBy(sql.ref("starts_at"), "asc");
  return query.orderBy(id, "asc").limit(limit + 1);
}

/** Groups child rows by their parent id, preserving row order within each group. */
export function groupByParent<R>(
  rows: readonly R[],
  parentId: (row: R) => string,
): Map<string, R[]> {
  const groups = new Map<string, R[]>();
  for (const row of rows) {
    const group = groups.get(parentId(row)) ?? [];
    group.push(row);
    groups.set(parentId(row), group);
  }
  return groups;
}

/** Executes only compiled SQL through the caller's transport and sanitizes driver failures. */
export async function executeRead<R>(
  executor: SqlExecutor,
  query: CompiledQuery<R>,
): Promise<{ rows: R[] }> {
  try {
    return await executor.query<R>(query.sql, [...query.parameters]);
  } catch (error) {
    if (isTransactionAbortCode(normalizeDriverError(error).code)) throw concurrencyError();
    throw driverError();
  }
}
