import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createIntegrations } from "./index.ts";
import type { IntegrationService } from "./index.ts";
import { migrations, postgresIntegrationStore } from "./postgres.ts";

/** Options for {@link createTestIntegrations}. */
export interface TestIntegrationsOptions {
  /** Pass `fakeClock()` from `@makerkit/stack-kit/testing` to control time. */
  readonly clock?: Clock;
  readonly retry?: RetryPolicy;
  /** Defaults to `integrations`. */
  readonly schema?: string;
}

/** An integrations service over an in-process database. */
export interface TestIntegrations {
  readonly integrations: IntegrationService;
  /** The database executor, for assertions and host-transaction tests. */
  readonly executor: TransactionalSqlExecutor;
  /** Closes the database. */
  close(): Promise<void>;
}

/**
 * Creates an integrations service backed by in-memory PGlite with the real migrations
 * applied. Requires `@electric-sql/pglite` as a dev dependency. PGlite is one session, so
 * prove concurrency against real PostgreSQL.
 */
export async function createTestIntegrations(
  options: TestIntegrationsOptions = {},
): Promise<TestIntegrations> {
  const schema = options.schema;
  const database = await createTestDatabase({
    migrations,
    ...(schema === undefined ? {} : { schema }),
  });
  const integrations = createIntegrations({
    store: postgresIntegrationStore(database.executor, schema === undefined ? {} : { schema }),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.retry ? { retry: options.retry } : {}),
  });
  return { integrations, executor: database.executor, close: () => database.close() };
}
