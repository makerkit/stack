import { createConversations } from "@makerkit/conversations";
import type { ConversationsOptions, ConversationsService } from "@makerkit/conversations";
import {
  migrations as conversationsMigrations,
  postgresConversationsStore,
} from "@makerkit/conversations/postgres";
import type { Clock } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createSharedInbox } from "./index.ts";
import type { OutboundReply, SharedInboxOptions, SharedInboxService } from "./index.ts";
import { postgresSharedInboxStore, sharedInboxMigrations } from "./postgres.ts";

export type TestSharedInboxOptions = {
  /** Inbox authorization. Defaults to allowing every operation. */
  authorize?: SharedInboxOptions["authorize"];
  /** Conversations authorization. Defaults to `staff` for every actor. */
  authorizeConversation?: ConversationsOptions["authorize"];
  approvals?: SharedInboxOptions["approvals"];
  managedDeliveries?: boolean;
  deliveryLeaseMs?: number;
  isOutboundReply?: SharedInboxOptions["isOutboundReply"];
  clock?: Clock;
  /** Defaults to `shared_inbox`. */
  schema?: string;
  /** Defaults to `conversations`. */
  conversationsSchema?: string;
};

/** A Shared Inbox and its Conversations over an in-memory database. Call `close` when done. */
export type TestSharedInbox = {
  inbox: SharedInboxService;
  conversations: ConversationsService;
  /** Every reply handed to `enqueueReply`, in order, including any whose command rolled back. */
  replies: Omit<OutboundReply, "tx">[];
  executor: TransactionalSqlExecutor;
  close(): Promise<void>;
};

/**
 * Creates a Shared Inbox on an in-process PGlite database with the real Conversations and
 * Shared Inbox migrations applied, for consumer unit tests. PGlite is one session: prove
 * lock order and concurrency on PostgreSQL.
 */
export async function createTestSharedInbox(
  options: TestSharedInboxOptions = {},
): Promise<TestSharedInbox> {
  const { schema, conversationsSchema, clock } = options;
  const database = await createTestDatabase({
    migrations: conversationsMigrations,
    ...(conversationsSchema === undefined ? {} : { schema: conversationsSchema }),
  });
  const { executor } = database;
  try {
    await migrate({
      executor,
      migrations: sharedInboxMigrations(
        conversationsSchema === undefined ? {} : { conversationsSchema },
      ),
      ...(schema === undefined ? {} : { schema }),
    });

    const conversations = createConversations({
      store: postgresConversationsStore(
        executor,
        conversationsSchema === undefined ? {} : { schema: conversationsSchema },
      ),
      authorize: options.authorizeConversation ?? (() => "staff"),
      ...(clock === undefined ? {} : { clock }),
    });
    const replies: TestSharedInbox["replies"] = [];
    const inbox = createSharedInbox({
      conversations,
      store: postgresSharedInboxStore(executor, {
        ...(schema === undefined ? {} : { schema }),
        managedDeliveries: options.managedDeliveries ?? false,
      }),
      ...(options.deliveryLeaseMs === undefined
        ? {}
        : { deliveryLeaseMs: options.deliveryLeaseMs }),
      ...(options.isOutboundReply === undefined
        ? {}
        : { isOutboundReply: options.isOutboundReply }),
      authorize: options.authorize ?? (() => true),
      enqueueReply: async ({ tx: _tx, ...reply }) => {
        replies.push(reply);
      },
      ...(options.approvals === undefined ? {} : { approvals: options.approvals }),
      ...(clock === undefined ? {} : { clock }),
    });
    return { inbox, conversations, replies, executor, close: () => database.close() };
  } catch (error) {
    await database.close();
    throw error;
  }
}
