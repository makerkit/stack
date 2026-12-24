import type { Clock } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createConversations } from "./index.ts";
import type { ConversationsOptions, ConversationsService, ConversationsStore } from "./index.ts";
import { messageMetadataMigrations, migrations, postgresConversationsStore } from "./postgres.ts";

export type TestConversationsOptions = {
  /** Defaults to granting `staff` to every actor. */
  authorize?: ConversationsOptions["authorize"];
  clock?: Clock;
  /** Install and enable optional staff message metadata. */
  messageMetadata?: boolean;
  /** Defaults to `conversations`. */
  schema?: string;
};

/** A Conversations service over an in-memory database. Call `close` when done. */
export type TestConversations = {
  conversations: ConversationsService;
  store: ConversationsStore;
  executor: TransactionalSqlExecutor;
  close(): Promise<void>;
};

/**
 * Creates a Conversations service on an in-process PGlite database with the real migrations
 * applied, for consumer unit tests. PGlite is one session: prove concurrency on PostgreSQL.
 */
export async function createTestConversations(
  options: TestConversationsOptions = {},
): Promise<TestConversations> {
  const schema = options.schema;
  const target = schema === undefined ? {} : { schema };
  const messageMetadata = options.messageMetadata === true;
  const database = await createTestDatabase({
    migrations: messageMetadata ? [migrations, messageMetadataMigrations] : migrations,
    ...target,
  });
  const store = postgresConversationsStore(database.executor, { ...target, messageMetadata });
  const conversations = createConversations({
    store,
    authorize: options.authorize ?? (() => "staff"),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return { conversations, store, executor: database.executor, close: () => database.close() };
}
