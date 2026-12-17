# Makerkit Files

![MakerKit Files · @makerkit/files](../../../../docs/artwork/files/files-wide.svg)

Private, resumable uploads to Cloudflare R2 (or any S3 API) for TypeScript servers.

| Entry point                | Contents                                                                     |
| -------------------------- | ---------------------------------------------------------------------------- |
| `@makerkit/files`          | `createFiles`, `FilesError`, `StorageError`, guards and types                |
| `@makerkit/files/postgres` | `postgresFilesStore` and `migrations` (schema `files`)                       |
| `@makerkit/files/r2`       | `r2MultipartStorage`                                                         |
| `@makerkit/files/browser`  | `describeFile` and `transferFile`                                            |
| `@makerkit/files/testing`  | `createTestFiles` and `memoryStorage` (optional peer `@electric-sql/pglite`) |

Install `@makerkit/files`, `@makerkit/stack-kit` and your PostgreSQL driver.

1. Apply `migrations` with `migrate({ executor, migrations, schema? })` from
   `@makerkit/stack-kit/sql`, and build the service with
   `createFiles({ store, storage, policy, authorize })`.
2. Call `forTenant(tenantId)` with the tenant from authenticated context. Hash the browser
   selection once with `describeFile`, `start` the upload and pass the declaration to
   `transferFile`, which uploads missing parts in parallel and calls `complete`.
3. `complete` never reads the object back: it returns `verifying` until the verification worker
   (`service.verifyNext()`) has hashed it, then `ready` with the file's identity.
4. `claim` on `inTransaction(tx)` in the transaction that writes the owning record, `open` to
   stream, `release` to detach. Pass the executor from the transaction callback. Schedule
   `verifyNext` and `sweep`. A transaction-bound `abort` leaves deletion to `sweep` after commit.

Failures throw `FilesError` or `StorageError` with stable codes. Keep storage credentials on the
server. See the [library guide](https://github.com/makerkit/stack/tree/main/libraries/files#readme)
for the full workflow with examples, the error codes, testing with `createTestFiles`, and why
verification runs in a worker.
