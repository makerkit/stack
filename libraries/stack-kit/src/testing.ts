import { PGlite } from "@electric-sql/pglite";
import type { Extensions } from "@electric-sql/pglite";
import type { MigrationSet, TransactionalSqlExecutor } from "./sql/index.ts";
import { migrate } from "./sql/index.ts";
import { fromPGlite } from "./sql/pglite.ts";

export { fakeClock, type FakeClock } from "./testing/clock.ts";

/** Options for {@link createTestDatabase}. */
export interface TestDatabaseOptions {
  /** Migration sets to apply, in order. */
  migrations: MigrationSet | readonly MigrationSet[];
  /** Schema for every set; defaults to each set's `defaultSchema`. */
  schema?: string;
  /**
   * PGlite extensions to load, such as `{ btree_gist }` from
   * `@electric-sql/pglite/contrib/btree_gist`. Migrations still run `CREATE EXTENSION`.
   */
  extensions?: Extensions;
}

/** An in-process database with migrations applied. */
export interface TestDatabase {
  /** Executor over the database; pass it to a library's Postgres store. */
  readonly executor: TransactionalSqlExecutor;
  /** Closes the database and frees its memory. */
  close(): Promise<void>;
}

/**
 * Creates an in-memory PGlite database and runs the real migrations on it, so consumer
 * tests exercise the same SQL as production without Docker. PGlite is a single session:
 * use real PostgreSQL to test concurrency and isolation.
 *
 * @example
 * ```ts
 * const db = await createTestDatabase({ migrations });
 * try {
 *   const store = postgresApprovalsStore(db.executor);
 * } finally {
 *   await db.close();
 * }
 * ```
 */
export async function createTestDatabase(options: TestDatabaseOptions): Promise<TestDatabase> {
  const sets: readonly MigrationSet[] = Array.isArray(options.migrations)
    ? options.migrations
    : [options.migrations as MigrationSet];
  const database = new PGlite(options.extensions ? { extensions: options.extensions } : {});
  const executor = fromPGlite(database);
  try {
    for (const migrations of sets) {
      await migrate({
        executor,
        migrations,
        ...(options.schema === undefined ? {} : { schema: options.schema }),
      });
    }
  } catch (error) {
    await database.close();
    throw error;
  }
  return { executor, close: () => database.close() };
}
