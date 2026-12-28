# @makerkit/workflows-postgres

Store workflows in PostgreSQL with the Stack Kit SQL executor. Install `@makerkit/stack-kit` and your driver in the application. Run migration 1 once during application migrations. Pass the same schema to both calls.

```ts
import { migrate, type TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { migrations, postgresWorkflowsStore } from "@makerkit/workflows-postgres";

export async function prepare(executor: TransactionalSqlExecutor) {
  await migrate({ executor, migrations, schema: "automation" });
  return postgresWorkflowsStore(executor, { schema: "automation" });
}
```

Pass the returned store to `createWorkflows`. Use `fromPg(pool)` from `@makerkit/stack-kit/sql/pg` with node-postgres. Use READ COMMITTED. Join the executor supplied by `executor.transaction` using `client.inTransaction(tx)`. A savepoint contains SDK failures. Throw on failed business writes so the outer transaction rolls back too.

Rows have a tenant, bucket, owner and key. Composite foreign keys tie runs to versions and attempts, commands and signals to runs. Version and receipt insertion is append-only through the adapter. Restrict raw SQL access to trusted services. Indexes support subscription lookup, due commands and ordered history. Each short operation serializes by tenant using an advisory transaction lock. Establish a single lock order with application records and retry deadlocks from the outer transaction using the original keys. Keep handlers fast. Network calls belong outside the lock.

[Application integration](https://github.com/makerkit/stack/blob/main/libraries/workflows/docs/application.md) · [Operations](https://github.com/makerkit/stack/blob/main/libraries/workflows/docs/operations.md)
