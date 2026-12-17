# Makerkit Bulk Operations

![MakerKit Bulk Operations · @makerkit/bulk-operations](../../../../docs/artwork/bulk-operations/bulk-operations-wide.svg)

Apply an action to a reviewed set of records, resume safely after interruption, and explain what
happened to every record.

`@makerkit/bulk-operations` stores runs in PostgreSQL through any `SqlExecutor` from
`@makerkit/stack-kit` and includes a batch runner for adapting existing tables. The
[library guide](https://github.com/makerkit/stack/tree/main/libraries/bulk-operations#readme)
has complete examples of every step.

```sh
pnpm add @makerkit/bulk-operations @makerkit/stack-kit pg
```

| Entry point                          | Contents                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `@makerkit/bulk-operations`          | `createBulkOperations`, `executeBatch`, `RefuseItem`, errors and types      |
| `@makerkit/bulk-operations/postgres` | `postgresBulkOperationsStore` and `migrations` (schema `bulk_operations`)   |
| `@makerkit/bulk-operations/testing`  | `createTestBulkOperations` on PGlite (optional peer `@electric-sql/pglite`) |

1. Apply `migrations` with `migrate({ executor, migrations, schema? })` from
   `@makerkit/stack-kit/sql`.
2. Create the service with `createBulkOperations({ store, resolveAction, enqueue })` and call
   `forTenant(tenantId)` with the tenant from authenticated context. Bind a host transaction
   with `inTransaction(tx)`; unbound calls open their own.
3. Build selections with the `sql` tag from `@makerkit/stack-kit/sql`, so every value is bound.
   They project unique, non-null text `record_id` and nullable text `expected_version`, and
   filter to the authorized tenant.
4. `snapshot` freezes candidates (`queue` or `preview`), `confirm` starts a preview, `batch`
   settles items from a delivered checkpoint, and `report` and `items` read the outcomes. Each
   item runs in a savepoint; call `refuse(code)` for a row-local refusal.
5. `enqueue({ tenantId, runId, done, tx })` runs in the same transaction as the run or batch.
   Use the tuple as the delivery identity and pass `done` as `expectedDone`.

Pass the host transaction callback's executor to `inTransaction`. Wrappers must forward
`[sqlSession]` from `@makerkit/stack-kit/sql` and the native `savepoint` method when available.
Each joined write rolls back to its own savepoint on failure. Use the executor supplied to an
action or enqueue callback only inside that callback. Await writes across independently
bundled copies in sequence when sharing a transaction.

Results are `{ status }` unions, and failures throw `BulkOperationsError` with a stable `code`.
See the [library guide](https://github.com/makerkit/stack/tree/main/libraries/bulk-operations#readme)
for the full workflow, worker semantics, cancellation, reports and testing.
