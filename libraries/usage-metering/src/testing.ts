import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase, fakeClock } from "@makerkit/stack-kit/testing";
import type { FakeClock } from "@makerkit/stack-kit/testing";
import { createUsageMeter } from "./index.ts";
import type { UsageMeterService, UsageStore } from "./index.ts";
import { migrations, postgresUsageStore } from "./postgres.ts";

export type TestUsageMeterOptions = {
  /** Supplies omitted `occurredAt` values. Defaults to a fake clock at 2026-01-01T00:00:00Z. */
  clock?: FakeClock;
  /** Defaults to `usage_metering`. */
  schema?: string;
};

/** A usage meter on an in-process PGlite database with the real migrations applied. */
export interface TestUsageMeter {
  readonly meter: UsageMeterService;
  readonly store: UsageStore;
  readonly executor: TransactionalSqlExecutor;
  readonly clock: FakeClock;
  /** Closes the database. */
  close(): Promise<void>;
}

/**
 * Creates a usage meter for consumer tests, backed by PGlite (install `@electric-sql/pglite`).
 * PGlite is one session: prove concurrency on real PostgreSQL.
 */
export async function createTestUsageMeter(
  options: TestUsageMeterOptions = {},
): Promise<TestUsageMeter> {
  const { schema, clock = fakeClock() } = options;
  const schemaOption = schema === undefined ? {} : { schema };
  const database = await createTestDatabase({ migrations, ...schemaOption });
  const store = postgresUsageStore(database.executor, schemaOption);
  return {
    meter: createUsageMeter({ store, clock }),
    store,
    executor: database.executor,
    clock,
    close: () => database.close(),
  };
}
