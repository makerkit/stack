import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase, fakeClock, type FakeClock } from "@makerkit/stack-kit/testing";
import {
  createEvents,
  type EventDefinitions,
  type EventsService,
  type EventsStore,
  type LiveEnqueue,
} from "./index.ts";
import { migrations, postgresEventsStore } from "./postgres.ts";

export type TestEvents<D extends EventDefinitions> = {
  events: EventsService<D>;
  store: EventsStore;
  executor: TransactionalSqlExecutor;
  clock: FakeClock;
  close(): Promise<void>;
};

export async function createTestEvents<const D extends EventDefinitions>(options: {
  definitions: D;
  schema?: string;
  clock?: FakeClock;
  enqueueLive?: LiveEnqueue;
}): Promise<TestEvents<D>> {
  const { clock = fakeClock(), schema } = options;
  const configured = schema === undefined ? {} : { schema };
  const db = await createTestDatabase({ migrations, ...configured });
  try {
    const store = postgresEventsStore(db.executor, configured);
    const events = createEvents({ ...options, store, clock });
    return { ...db, store, events, clock };
  } catch (error) {
    await db.close();
    throw error;
  }
}
