import type { Clock } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createChangeHistory } from "./index.ts";
import type {
  ChangeHistoryOptions,
  ChangeHistoryService,
  ChangeHistoryStore,
  KindDefinitions,
} from "./index.ts";
import { migrations, postgresChangeHistoryStore } from "./postgres.ts";

export { assertHeadsMatch, type HeadMismatch } from "./heads.internal-assert.ts";

export type TestChangeHistoryOptions<K extends KindDefinitions> = {
  kinds: K;
  /** Defaults to allowing every operation. */
  authorize?: ChangeHistoryOptions<K>["authorize"];
  clock?: Clock;
  /** Defaults to a fixed test secret. */
  requestSecret?: string;
  /** Defaults to `change_history`. */
  schema?: string;
};

/** A Change History service over an in-memory database. Call `close` when done. */
export type TestChangeHistory<K extends KindDefinitions> = {
  history: ChangeHistoryService<K>;
  store: ChangeHistoryStore;
  executor: TransactionalSqlExecutor;
  close(): Promise<void>;
};

/**
 * Creates a Change History service on an in-process PGlite database with the real migrations
 * applied, for consumer unit tests. PGlite is one session: prove concurrency, and the feed's
 * ordering under concurrent commits, on PostgreSQL.
 */
export async function createTestChangeHistory<const K extends KindDefinitions>(
  options: TestChangeHistoryOptions<K>,
): Promise<TestChangeHistory<K>> {
  const schema = options.schema;
  const database = await createTestDatabase({
    migrations,
    ...(schema === undefined ? {} : { schema }),
  });
  const store = postgresChangeHistoryStore(
    database.executor,
    schema === undefined ? {} : { schema },
  );
  const history = createChangeHistory({
    store,
    kinds: options.kinds,
    requestSecret: options.requestSecret ?? "test-request-secret-for-change-history",
    authorize: options.authorize ?? (() => true),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return { history, store, executor: database.executor, close: () => database.close() };
}
