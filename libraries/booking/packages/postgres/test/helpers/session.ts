import { migrate as migrateSchema, renderSql } from "@makerkit/stack-kit/sql";
import type { MigrateResult, SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { checkSchema as checkBookingSchema } from "../../src/internal/check-schema.ts";
import { migrations } from "../../src/migrations.ts";

/** One connected, exclusively borrowed session: a node-postgres client or a PGlite wrapper. */
export interface MigrationClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * Runs transactions with BEGIN/COMMIT on one session. Tests use it to drive the shared
 * migrator through the same client they later inspect; production code uses the kit's
 * executors instead.
 */
export function sessionExecutor(client: MigrationClient): TransactionalSqlExecutor {
  const query = async <R>(sql: string, params: readonly unknown[]) => {
    // Without values, drivers use the simple protocol, which accepts multi-statement SQL.
    const result: unknown = await (params.length === 0
      ? client.query(sql)
      : client.query(sql, [...params]));
    // node-postgres answers a multi-statement simple query with one result per statement; the
    // SqlExecutor contract returns the last statement's rows.
    const last = Array.isArray(result) ? result.at(-1) : result;
    return { rows: ((last as { rows?: unknown[] } | undefined)?.rows ?? []) as R[] };
  };
  return {
    query,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      await client.query("BEGIN");
      try {
        const value = await fn({ query });
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
  };
}

/** Installs Booking's migrations on the client's session, as `migrate` from the kit does. */
export async function migrate(input: {
  client: MigrationClient;
  schema?: string;
}): Promise<MigrateResult> {
  return migrateSchema({
    executor: sessionExecutor(input.client),
    migrations,
    ...(input.schema === undefined ? {} : { schema: input.schema }),
  });
}

/** The plain installation script for external migration tools. */
export async function migrationSql(schema?: string): Promise<string> {
  return renderSql({ migrations, ...(schema === undefined ? {} : { schema }) });
}

/** Booking's startup check (ledger plus drift) on the client's session. */
export async function checkSchema(input: {
  client: MigrationClient;
  schema?: string;
}): Promise<{ version: number }> {
  return checkBookingSchema({
    executor: sessionExecutor(input.client),
    schema: input.schema ?? migrations.defaultSchema,
  });
}
