import type { Clock } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createBulkOperations } from "./index.ts";
import type {
  BulkOperationsOptions,
  BulkOperationsService,
  BulkOperationsStore,
  Delivery,
} from "./index.ts";
import { migrations, postgresBulkOperationsStore } from "./postgres.ts";

/** Options for {@link createTestBulkOperations}. */
export interface TestBulkOperationsOptions<Code extends string = string> {
  /** Returns the action for a stored key and revision. Defaults to none. */
  resolveAction?: BulkOperationsOptions<Code>["resolveAction"];
  clock?: Clock;
  /** Defaults to `bulk_operations`. */
  schema?: string;
}

/** A service over an in-process database with the real migrations applied. */
export interface TestBulkOperations<Code extends string = string> {
  readonly service: BulkOperationsService<Code>;
  readonly store: BulkOperationsStore;
  /** Run host tables and selections on this executor. */
  readonly executor: TransactionalSqlExecutor;
  /** Every delivery enqueued so far, in order, without its transaction. */
  readonly deliveries: Omit<Delivery, "tx">[];
  /** Closes the database. */
  readonly close: () => Promise<void>;
}

/**
 * Creates a Bulk Operations service on an in-memory PGlite database, so consumer unit tests
 * need no PostgreSQL server. Deliveries are recorded in `deliveries`. Requires the optional
 * peer `@electric-sql/pglite`.
 */
export async function createTestBulkOperations<const Code extends string = string>(
  options: TestBulkOperationsOptions<Code> = {},
): Promise<TestBulkOperations<Code>> {
  const schema = options.schema === undefined ? {} : { schema: options.schema };
  const database = await createTestDatabase({ migrations, ...schema });
  const store = postgresBulkOperationsStore(database.executor, schema);
  const deliveries: Omit<Delivery, "tx">[] = [];
  const service = createBulkOperations<Code>({
    store,
    resolveAction: options.resolveAction ?? (() => undefined),
    async enqueue({ tenantId, runId, done }) {
      deliveries.push({ tenantId, runId, done });
    },
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return {
    service,
    store,
    executor: database.executor,
    deliveries,
    close: () => database.close(),
  };
}
