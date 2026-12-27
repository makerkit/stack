# @makerkit/workflows-testing

Use `testWorkflow` with a synthetic context, a registry with explicit simulation handlers and a fake clock. Check resolved inputs in `calls` and outputs in `results`. Fixtures are indexed by node ID. Tests never fall through to live handlers.

For SQL integration install the `@electric-sql/pglite` peer. Reuse one database for related cases and isolate them by tenant.

```ts
import { createTestWorkflows } from "@makerkit/workflows-testing";
const db = await createTestWorkflows();
try {
  await db.executor.query("SELECT 1", []);
} finally {
  await db.close();
}
```

Pass `db.store` to `createWorkflows`. A single PGlite session cannot establish concurrent PostgreSQL behavior. Use the [repository suites](https://github.com/makerkit/stack/blob/main/libraries/workflows/README.md#run-the-repository-examples) for locking and provider checks.
