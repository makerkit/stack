import { createConversations } from "@makerkit/conversations";
import type { ConversationsOptions } from "@makerkit/conversations";
import {
  migrations as conversationsMigrations,
  postgresConversationsStore,
} from "@makerkit/conversations/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { sharedInboxMigrations } from "../../src/postgres.ts";

/** Calls `observe` with each statement's text before running it, on root and transaction executors. */
export function observed(
  executor: TransactionalSqlExecutor,
  observe: (text: string) => void,
): TransactionalSqlExecutor {
  const wrap = (inner: SqlExecutor): SqlExecutor => ({
    query<R>(text: string, params: readonly unknown[]) {
      observe(text);
      return inner.query<R>(text, params);
    },
  });
  return {
    query: (text, params) => wrap(executor).query(text, params),
    transaction: (work) => executor.transaction((tx) => work(wrap(tx))),
  };
}

/** Applies Conversations and Shared Inbox migrations to two schemas. */
export async function migrateBoth(
  executor: TransactionalSqlExecutor,
  schemas: { conversations: string; inbox: string },
): Promise<void> {
  await migrate({ executor, migrations: conversationsMigrations, schema: schemas.conversations });
  await migrate({
    executor,
    migrations: sharedInboxMigrations({ conversationsSchema: schemas.conversations }),
    schema: schemas.inbox,
  });
}

export function conversationsOn(
  executor: TransactionalSqlExecutor,
  schema: string,
  authorize: ConversationsOptions["authorize"],
) {
  return createConversations({
    store: postgresConversationsStore(executor, { schema }),
    authorize,
  });
}

/** Resolves once the session named `applicationName` waits on a lock. */
export async function waitUntilBlocked(
  observer: SqlExecutor,
  applicationName: string,
  settled: () => boolean,
): Promise<void> {
  // Deterministic barrier: poll PostgreSQL until the session reports a lock wait. A test
  // timeout only flags a stall; it proves nothing.
  for (;;) {
    if (settled()) throw new Error(`${applicationName} finished instead of waiting on a lock`);
    const { rows } = await observer.query<{ waiting: boolean }>(
      `SELECT true AS waiting FROM pg_catalog.pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [applicationName],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
