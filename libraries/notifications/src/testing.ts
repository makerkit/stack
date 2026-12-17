import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createNotifications } from "./index.ts";
import type { NotificationsService } from "./index.ts";
import { migrations, postgresNotificationsStore } from "./postgres.ts";

/** Options for {@link createTestNotifications}. */
export interface TestNotificationsOptions {
  /** Pass `fakeClock()` from `@makerkit/stack-kit/testing` to control time. */
  readonly clock?: Clock;
  readonly retry?: RetryPolicy;
  /** Defaults to `notifications`. */
  readonly schema?: string;
}

/** A notifications service over an in-process database. */
export interface TestNotifications {
  readonly notifications: NotificationsService;
  /** The database executor, for assertions and host-transaction tests. */
  readonly executor: TransactionalSqlExecutor;
  /** Closes the database. */
  close(): Promise<void>;
}

/**
 * Creates a notifications service backed by in-memory PGlite with the real migrations
 * applied. Requires `@electric-sql/pglite` as a dev dependency. PGlite is one session, so
 * prove concurrency against real PostgreSQL.
 */
export async function createTestNotifications(
  options: TestNotificationsOptions = {},
): Promise<TestNotifications> {
  const schema = options.schema;
  const database = await createTestDatabase({
    migrations,
    ...(schema === undefined ? {} : { schema }),
  });
  const notifications = createNotifications({
    store: postgresNotificationsStore(database.executor, schema === undefined ? {} : { schema }),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.retry ? { retry: options.retry } : {}),
  });
  return { notifications, executor: database.executor, close: () => database.close() };
}
