import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase, fakeClock } from "@makerkit/stack-kit/testing";
import type { FakeClock } from "@makerkit/stack-kit/testing";
import { migrations, postgresLimitsStore } from "./postgres.ts";
import { createLimits } from "./index.ts";
import type {
  LimitsOptions,
  LimitsService,
  LimitsStore,
  MeterDefinitions,
  NoMeters,
} from "./index.ts";

/** {@link createTestLimits} options: the service options without a store. */
export type TestLimitsOptions<Meters extends MeterDefinitions> = Omit<
  LimitsOptions<Meters>,
  "store" | "meters" | "clock"
> & {
  meters?: Meters;
  /** Defaults to a fake clock at 2026-01-01T00:00:00Z. */
  clock?: FakeClock;
  /** Defaults to `limits`. */
  schema?: string;
};

/** A Limits service on an in-process PGlite database with the real migrations applied. */
export interface TestLimits<MeterName extends string> {
  readonly limits: LimitsService<MeterName>;
  readonly store: LimitsStore;
  readonly executor: TransactionalSqlExecutor;
  readonly clock: FakeClock;
  /** Closes the database. */
  close(): Promise<void>;
}

/**
 * Creates a Limits service for consumer tests, backed by PGlite (install
 * `@electric-sql/pglite`). PGlite is one session: prove concurrency on real PostgreSQL.
 */
export async function createTestLimits<const Meters extends MeterDefinitions = NoMeters>(
  options: TestLimitsOptions<Meters> = {},
): Promise<TestLimits<keyof Meters & string>> {
  const { schema, clock = fakeClock(), meters, ...rest } = options;
  const database = await createTestDatabase({
    migrations,
    ...(schema === undefined ? {} : { schema }),
  });
  const store = postgresLimitsStore(database.executor, schema === undefined ? {} : { schema });
  const limits = createLimits({ ...rest, clock, store, meters: meters ?? ({} as Meters) });
  return { limits, store, executor: database.executor, clock, close: () => database.close() };
}
