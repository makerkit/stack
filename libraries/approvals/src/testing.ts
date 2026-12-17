import type { Clock } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createApprovals } from "./index.ts";
import type {
  ApprovalDefinitions,
  ApprovalsOptions,
  ApprovalsService,
  ApprovalsStore,
} from "./index.ts";
import { migrations, postgresApprovalsStore } from "./postgres.ts";

export type TestApprovalsOptions<D extends ApprovalDefinitions> = {
  definitions: D;
  /** Defaults to allowing every operation. */
  authorize?: ApprovalsOptions<D>["authorize"];
  clock?: Clock;
  /** Defaults to `approvals`. */
  schema?: string;
};

/** An Approvals service over an in-memory database. Call `close` when done. */
export type TestApprovals<D extends ApprovalDefinitions> = {
  approvals: ApprovalsService<D>;
  store: ApprovalsStore;
  executor: TransactionalSqlExecutor;
  close(): Promise<void>;
};

/**
 * Creates an Approvals service on an in-process PGlite database with the real migrations
 * applied, for consumer unit tests. PGlite is one session: prove concurrency on PostgreSQL.
 */
export async function createTestApprovals<const D extends ApprovalDefinitions>(
  options: TestApprovalsOptions<D>,
): Promise<TestApprovals<D>> {
  const schema = options.schema;
  const database = await createTestDatabase({
    migrations,
    ...(schema === undefined ? {} : { schema }),
  });
  const store = postgresApprovalsStore(database.executor, schema === undefined ? {} : { schema });
  const approvals = createApprovals({
    store,
    definitions: options.definitions,
    authorize: options.authorize ?? (() => true),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return { approvals, store, executor: database.executor, close: () => database.close() };
}
