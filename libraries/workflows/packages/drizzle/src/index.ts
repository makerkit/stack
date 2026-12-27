import {
  fromDrizzle,
  type DrizzleTransaction,
  type DrizzleDatabase,
} from "@makerkit/stack-kit/sql/drizzle";
import { migrate } from "@makerkit/stack-kit/sql";
import { migrations, postgresWorkflowsStore } from "@makerkit/workflows-postgres";
import type { WorkflowsClient } from "@makerkit/workflows";
export function drizzleWorkflows(database: DrizzleDatabase, options: { schema?: string } = {}) {
  const executor = fromDrizzle(database);
  return {
    store: postgresWorkflowsStore(executor, options),
    migrate: () => migrate({ executor, migrations, ...options }),
    join: <C>(client: WorkflowsClient<C>, tx: DrizzleTransaction) =>
      client.inTransaction(fromDrizzle(tx)),
  };
}
