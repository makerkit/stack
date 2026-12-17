import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createDataExports } from "./index.ts";
import type { DataExportsOptions, DataExportsService, DataExportsStore } from "./index.ts";
import { migrations, postgresDataExportsStore } from "./postgres.ts";

/** Options for {@link createTestDataExports}. Every hook has a permissive default. */
export interface TestDataExportsOptions {
  /** Defaults to allowing everything. */
  authorize?: DataExportsOptions["authorize"];
  /** Defaults to an empty snapshot: one header-only export. */
  readPage?: DataExportsOptions["readPage"];
  clock?: Clock;
  retry?: RetryPolicy;
  /** Defaults to `data_exports`. */
  schema?: string;
}

/** A service over an in-process database with the real migrations applied. */
export interface TestDataExports {
  readonly service: DataExportsService;
  readonly store: DataExportsStore;
  readonly executor: TransactionalSqlExecutor;
  /** Closes the database. */
  readonly close: () => Promise<void>;
}

/**
 * Creates a Data Exports service on an in-memory PGlite database, so consumer unit tests need
 * no PostgreSQL server. Requires the optional peer `@electric-sql/pglite`.
 *
 * @example
 * ```ts
 * const { service, close } = await createTestDataExports({ readPage: async () => ({ rows: [], next: null }) });
 * ```
 */
export async function createTestDataExports(
  options: TestDataExportsOptions = {},
): Promise<TestDataExports> {
  const schema = options.schema === undefined ? {} : { schema: options.schema };
  const database = await createTestDatabase({ migrations, ...schema });
  const store = postgresDataExportsStore(database.executor, schema);
  const service = createDataExports({
    store,
    authorize: options.authorize ?? (async () => true),
    readPage: options.readPage ?? (async () => ({ rows: [], next: null })),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.retry === undefined ? {} : { retry: options.retry }),
  });
  return { service, store, executor: database.executor, close: () => database.close() };
}
