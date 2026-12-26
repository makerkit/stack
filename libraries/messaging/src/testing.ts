import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createMessaging } from "./index.ts";
import type { MessagingOptions, MessagingService, MessagingStore } from "./index.ts";
import { migrations, postgresMessagingStore } from "./postgres.ts";

export type TestMessagingOptions = Omit<MessagingOptions, "store"> & { readonly schema?: string };

export interface TestMessaging {
  readonly messaging: MessagingService;
  readonly store: MessagingStore;
  readonly executor: TransactionalSqlExecutor;
  close(): Promise<void>;
}

/** In-memory PGlite with the production migrations. Use PostgreSQL for concurrency tests. */
export async function createTestMessaging(
  options: TestMessagingOptions = {},
): Promise<TestMessaging> {
  const { schema, ...config } = options;
  const target = schema === undefined ? {} : { schema };
  const database = await createTestDatabase({ migrations, ...target });
  try {
    const store = postgresMessagingStore(database.executor, target);
    const messaging = createMessaging({ ...config, store });
    return { messaging, store, executor: database.executor, close: () => database.close() };
  } catch (error) {
    await database.close();
    throw error;
  }
}
