# Makerkit Imports

![MakerKit Imports · @makerkit/imports](../../../../docs/artwork/imports/imports-wide.svg)

Use `@makerkit/imports` to preview and apply tenant-scoped CSV imports into PostgreSQL. Apply `migrations` from `@makerkit/imports/postgres` with `migrate` from `@makerkit/stack-kit/sql`; the tables go in the schema `imports` unless you choose another.

- Install `@makerkit/imports`, `@makerkit/stack-kit` and your PostgreSQL driver.
- Build the engine with `createImports({ store: postgresImportsStore(executor, { schema }), definition, host })` and take a client with `forTenant(tenantId, { actorId })`, using the tenant and actor from authenticated server context, never from request input.
- Supply host authorization, lookup, inspection and write callbacks; they run on the engine's transaction executor. `authorize` receives `{ actor, operation, runId, tx }` and returns `true` to allow; a denial throws `RUN_NOT_FOUND`, or `FORBIDDEN` for `stage`.
- Call `stage(runId, sources)` with CSV streams, then `preview(runId)`. Review predicted changes and obtain approval in your host before dispatching writes.
- Call `runBatch({ runId, checkpoint, size })` with the committed checkpoint required by the next delivery. It returns `running`, `complete`, `failed` (always with a `diagnostic`) or `stale` (with the `current` checkpoint).
- Call `reportPage` for a report and a page of row receipts at one committed checkpoint. Pass `ifReportVersion` with the previous version to avoid recomputing totals for unchanged pages.
- Expected refusals throw `ImportsError`; test them with `isImportsError(error, code)`.
- Pass the executor from a host transaction callback to `inTransaction(tx)`. Wrappers must forward `[sqlSession]` from `@makerkit/stack-kit/sql`. Await each operation before starting the next on that session to avoid `TRANSACTION_BUSY`. A failed staging call rolls back its own writes even when the host catches the error.

Change the definition revision when changing the interpretation of rows. Use a new run ID for a new export or mapping. See the [library guide](https://github.com/makerkit/stack/tree/main/libraries/imports#readme) for complete examples, the error codes, testing with `createTestImports` and the `@makerkit/imports/migration` helpers.
