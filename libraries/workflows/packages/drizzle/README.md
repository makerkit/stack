# @makerkit/workflows-drizzle

Use a supported Drizzle PostgreSQL database with an interactive transaction. The adapter uses Stack Kit SQL and the Workflows migration. Install `drizzle-orm` in the host.

```ts
import { drizzleWorkflows } from "@makerkit/workflows-drizzle";
import type { DrizzleDatabase, DrizzleTransaction } from "@makerkit/stack-kit/sql/drizzle";
import type { WorkflowsClient, Trigger } from "@makerkit/workflows";

export function connect(database: DrizzleDatabase) {
  const bridge = drizzleWorkflows(database, { schema: "automation" });
  return {
    store: bridge.store,
    migrate: bridge.migrate,
    onWrite(client: WorkflowsClient, tx: DrizzleTransaction, event: Trigger) {
      return bridge.join(client, tx).accept(event);
    },
  };
}
```

Run `migrate()` once and construct your Workflows service with `store`. Call `onWrite` inside the application transaction that produced the event. Use a stable event key and timestamp. The dispatcher runs after commit. The PostgreSQL suite exercises rollback using Drizzle with node-postgres.
