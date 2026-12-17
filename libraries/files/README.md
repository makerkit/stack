# Makerkit Files

![MakerKit Files · @makerkit/files](../../docs/artwork/files/files-wide.svg)

Private, resumable uploads to Cloudflare R2 (or any S3 API). A browser can resume a multipart
upload after a restart, a worker verifies the bytes against the declared SHA-256 outside the
request path, and the host attaches the file to a record in its own PostgreSQL transaction.

<!-- snippet:lib dom -->

| Import                     | Contents                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `@makerkit/files`          | `createFiles`, `FilesError`, `StorageError`, guards and types                          |
| `@makerkit/files/postgres` | `postgresFilesStore` and `migrations` (schema `files`)                                 |
| `@makerkit/files/r2`       | `r2MultipartStorage`: multipart operations and presigned part uploads                  |
| `@makerkit/files/browser`  | `describeFile` and `transferFile`, without a UI dependency                             |
| `@makerkit/files/testing`  | `createTestFiles` and `memoryStorage` on PGlite (optional peer `@electric-sql/pglite`) |

## Set up

Install `@makerkit/files`, `@makerkit/stack-kit` and your PostgreSQL driver.

Apply the migrations, then build the service once per process. Give Files exclusive write
ownership of its object prefix, use a private bucket with bucket-scoped server credentials, and
enable the bucket's incomplete multipart lifecycle with a lifetime longer than your upload
lifetime.

The browser sends parts straight to storage. In the bucket's CORS rules, allow `PUT` from your
application's origin and expose the `ETag` response header: `transferFile` refuses a part
response without it.

The examples call this host code:

<!-- snippet:preamble -->

```ts
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";

declare const pool: Pool;
declare const executor: TransactionalSqlExecutor;
declare const env: { R2_ENDPOINT: string; R2_ACCESS_KEY_ID: string; R2_SECRET_ACCESS_KEY: string };
declare function canUpload(tenantId: string, actorId: string): Promise<boolean>;
declare function assertWithinQuota(tenantId: string, bytes: number): Promise<void>;
declare function scanForMalware(body: ReadableStream<Uint8Array>): Promise<"clean" | "infected">;
declare function insertAttachment(
  tx: SqlExecutor,
  messageId: string,
  fileId: string,
): Promise<void>;
declare function deleteAttachment(
  tx: SqlExecutor,
  messageId: string,
  fileId: string,
): Promise<void>;
declare const files: import("@makerkit/files").FilesService;
```

```ts
import { createFiles } from "@makerkit/files";
import { migrations, postgresFilesStore } from "@makerkit/files/postgres";
import { r2MultipartStorage } from "@makerkit/files/r2";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });

const files = createFiles({
  store: postgresFilesStore(executor),
  storage: r2MultipartStorage({
    endpoint: env.R2_ENDPOINT,
    bucket: "private-uploads",
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  }),
  policy: {
    // Throw to refuse an upload. `start` rethrows the error unchanged.
    async admit({ tenantId, declaration }) {
      await assertWithinQuota(tenantId, declaration.size);
      return { partSize: 8 * 1024 ** 2, uploadLifetimeMs: 60 * 60 * 1000 };
    },
    // Optional. Runs in the verification worker once the SHA-256 has matched.
    async verify({ open }) {
      return (await scanForMalware(await open())) === "clean";
    },
    unclaimedLifetimeMs: 30 * 60 * 1000,
  },
  // Callers always see NOT_FOUND; the reason is kept on the error's cause for server logs.
  // Give a short code matching ^[a-z][a-z0-9_]{0,63}$; anything else is recorded as null.
  async authorize({ tenantId, actorId }) {
    return (await canUpload(tenantId, actorId)) || { allowed: false, reason: "no_upload_role" };
  },
});
```

| Option                       | Default              | Meaning                                                                                                                                                                                        |
| ---------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                      | required             | `postgresFilesStore(executor, { schema? })`. The schema defaults to `files` and must be the one the migrations ran in.                                                                         |
| `storage`                    | required             | `r2MultipartStorage({ endpoint, bucket, credentials })`, or your own `MultipartStorage`.                                                                                                       |
| `policy.admit`               | required             | Returns `{ partSize, uploadLifetimeMs }` for a new upload. `partSize` is 5 MiB to 5 GiB and must fit the file in 10,000 parts. `uploadLifetimeMs` is at least 1000.                            |
| `policy.verify`              | none                 | Checks verified bytes in the worker. Return `false` or throw `PermanentFailure` from `@makerkit/stack-kit` to reject the file. Any other error is retried.                                     |
| `policy.unclaimedLifetimeMs` | required             | How long a completed upload waits for verification, and a verified file for a claim, before `sweep` removes it.                                                                                |
| `authorize`                  | required             | Runs before every client operation with `{ tenantId, actorId, operation, id?, owner?, tx? }`. `operation` is `start`, `resume`, `signPart`, `complete`, `abort`, `claim`, `release` or `open`. |
| `prefix`                     | `files`              | Object key prefix: letters, digits, `_`, `-` and `/`, up to 128 characters. Objects are stored as `<prefix>/<file id>`.                                                                        |
| `clock`                      | system clock         | See [Time](#time).                                                                                                                                                                             |
| `retry`                      | `defaultRetryPolicy` | Retries of failed verification reads: 5 attempts, waiting 30 s, 1 min, 2 min and 4 min.                                                                                                        |
| `verificationLeaseMs`        | five minutes         | See [Workers](#workers). At least 1000.                                                                                                                                                        |

`fromPg` is one of the [executor adapters](../stack-kit/README.md#executors) in
`@makerkit/stack-kit`.

## Upload

1. In the browser, hash the selection once with `describeFile` and send the declaration and a
   stable request key to your authenticated endpoint, which calls `start`. Keep the returned
   session ID to resume after an interruption.
2. Pass the same declaration to `transferFile`. It asks `resume` which parts storage holds, sends
   the rest to presigned URLs with up to `concurrency` (default 4) parts in flight, and calls
   `complete`. A same-name, same-length file with different bytes is refused. If a part fails,
   PUTs already in flight can finish. The failed transfer starts no more PUTs and reports
   no further progress. Resume with the same file and session ID.
3. `complete` assembles the parts and records the object without reading it, then returns
   `{ status: "verifying" }`. The verification worker hashes the object, applies `policy.verify`
   and marks the file `ready`; `complete` then returns `{ status: "ready", identity }`.

<!-- snippet:preamble -->

```ts
/** The browser's selection, such as `input.files[0]`. */
declare const selection: File;
```

```ts
import type { UploadSession } from "@makerkit/files";
import { describeFile, transferFile } from "@makerkit/files/browser";
import type { UploadClient } from "@makerkit/files/browser";

// Posts JSON to your authenticated upload endpoints (shown below).
async function call<Result>(operation: string, input: object): Promise<Result> {
  const response = await fetch(`/api/uploads/${operation}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`Upload ${operation} failed with ${response.status}`);
  return (await response.json()) as Result;
}
const client: UploadClient = {
  resume: (input) => call("resume", input),
  signPart: (input) => call("signPart", input),
  complete: (input) => call("complete", input),
};

const declaration = await describeFile(selection);
// Store the session ID, for example in sessionStorage, to resume after a reload.
const { id } = await call<UploadSession>("start", {
  requestKey: crypto.randomUUID(),
  declaration,
});
const result = await transferFile({
  file: selection,
  declaration,
  id,
  client,
  onProgress: ({ completedParts, totalParts }) => console.log(completedParts, "of", totalParts),
});

// result.status is "verifying" until the worker accepts the bytes. Poll `complete` until it
// is "ready". If the worker rejects the file, `complete` throws VERIFICATION_FAILED.
let status = result.status;
while (status === "verifying") {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  status = (await client.complete({ id })).status;
}
```

To resume after a reload or a failed part, call `describeFile` on the same file and
`transferFile` with the stored session ID. Only the missing parts are sent. Calling `start`
again with the same request key and declaration returns the same session.

`transferFile` also takes `concurrency` (1 to 16) and an `AbortSignal` as `signal`. `onProgress`
receives `{ reusedParts, completedParts, totalParts }` when the transfer starts and after each
part.

On the server, each endpoint forwards to the tenant client with the tenant and actor from the
authenticated session. Every method validates its input and throws `INVALID_INPUT` for a
malformed field.

```ts
import type { Declaration } from "@makerkit/files";

type UploadRequest =
  | { operation: "start"; requestKey: string; declaration: Declaration }
  | { operation: "resume"; id: string; sha256: string }
  | { operation: "signPart"; id: string; sha256: string; number: number }
  | { operation: "complete"; id: string }
  | { operation: "abort"; id: string };

function handleUpload(auth: { tenantId: string; actorId: string }, request: UploadRequest) {
  const uploads = files.forTenant(auth.tenantId);
  const { actorId } = auth;
  switch (request.operation) {
    case "start": // { id, partSize, partCount, expiresAt, status }
      return uploads.start({
        actorId,
        requestKey: request.requestKey,
        declaration: request.declaration,
      });
    case "resume": // { session, parts }: the parts storage already holds
      return uploads.resume({ actorId, id: request.id, sha256: request.sha256 });
    case "signPart": // { url, headers, expiresAt }: valid for at most five minutes
      return uploads.signPart({
        actorId,
        id: request.id,
        sha256: request.sha256,
        number: request.number,
      });
    case "complete": // { status: "verifying" } or { status: "ready", identity }
      return uploads.complete({ actorId, id: request.id });
    case "abort": // { status: "aborted" }
      return uploads.abort({ actorId, id: request.id });
  }
}
```

Only the actor who started an upload can resume, complete, abort or claim it. A request key is
1 to 128 letters, digits, `_` or `-`.

`abort` cancels an upload that is still uploading or waiting for verification. A verified or
claimed file throws `CONFLICT`: let an unclaimed file expire, and `release` a claimed one.

## Workers

Run both workers from a scheduler. `verifyNext` leases one uploaded file, so several workers
verify different files; call it until it returns `idle`. Failed reads retry with `retry`
(default `defaultRetryPolicy`); a `PermanentFailure` or `false` from `policy.verify` rejects the
file. `sweep` deletes expired uploads, rejected files and released claims, and retries a failed
deletion a minute later.

```ts
for (;;) {
  const result = await files.verifyNext();
  if (result.status === "idle") break;
  if (result.status === "rejected") console.warn("Upload rejected", result.id, result.reason);
}

const { deleted, failed } = await files.sweep({ limit: 100 });
if (failed.length > 0) console.warn("Storage deletions to retry", failed);
```

`verifyNext` returns one of:

| `status`     | Fields                      | Meaning                                                                                                                                    |
| ------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `idle`       | none                        | No uploaded file is due.                                                                                                                   |
| `verified`   | `tenantId`, `id`            | The bytes matched the declaration and the policy. The file is `ready` to claim.                                                            |
| `rejected`   | `tenantId`, `id`, `reason`  | The file is scheduled for deletion. `reason` is `size_mismatch`, `digest_mismatch`, `policy_rejected`, `source_changed` or `unverifiable`. |
| `retry`      | `tenantId`, `id`, `delayMs` | Reading the object failed. A worker takes the file again after `delayMs`.                                                                  |
| `failed`     | `tenantId`, `id`            | Reading failed on the last allowed attempt. The file is scheduled for deletion as `unverifiable`.                                          |
| `lease_lost` | `tenantId`, `id`            | Cleanup or another worker took the file while this attempt ran.                                                                            |

After a rejection, the uploader's `complete` throws `VERIFICATION_FAILED` with the reason in
`details.reason`.

`sweep` takes a `limit` of 1 to 1000 (default 100) and returns `{ deleted, failed }`: the number
of files deleted and the IDs whose storage deletion failed.

A verification lease lasts `verificationLeaseMs` (default five minutes). The worker renews it
before each read of the object, so hashing a large file keeps its lease however long it takes.
A renewal that finds the file moved on (aborted, or taken by cleanup) stops the read and
returns `lease_lost`. A worker that stalls loses the lease and the next worker takes the file
again. Cleanup leaves at least one lease interval after the next takeover or retry time
for a worker to pick up the file.

Each take counts as an attempt. Once attempts exceed `retry.maxAttempts` the file is
rejected as `unverifiable`.

Set storage read timeouts and any pause in `policy.verify` that does
not read the stream below `verificationLeaseMs`, and storage delete timeouts below the
five-minute cleanup lease.

### Time

Files defaults to the system clock, unlike the database-clock default in the
[conventions](../../docs/conventions.md) §7. Storage checks presigned part URLs against wall
time, so the clock that signs them, reports their `expiresAt` and bounds them by the upload
deadline must be wall time too. An injected `clock` is passed to storage as the signing time,
so a URL and the expiry the service reports always agree. Keep worker hosts' clocks
synchronized: leases are compared across them.

## Claim, download, release

Claim a ready file in the transaction that writes the record that owns it, so ownership commits
or rolls back with it. Authorize downloads through that record, then stream with `open`; pass
the stored identity as `expected` from background jobs. Release the claim in the transaction
that removes the reference; cleanup deletes the object after `retainUntil`.

```ts
const identity = await executor.transaction(async (tx) => {
  await insertAttachment(tx, "message-1", "file-1");
  return files
    .forTenant("tenant-1")
    .inTransaction(tx)
    .claim({ actorId: "user-1", id: "file-1", owner: "message:message-1" });
});

const download = await files
  .forTenant("tenant-1")
  .open({ actorId: "user-1", id: "file-1", owner: "message:message-1", expected: identity });
// `body` is a ReadableStream of the verified bytes. `name` is the declared file name.
const response = new Response(download.body, {
  headers: { "content-length": String(download.identity.size) },
});

await executor.transaction(async (tx) => {
  await deleteAttachment(tx, "message-1", "file-1");
  await files
    .forTenant("tenant-1")
    .inTransaction(tx)
    .release({
      actorId: "user-1",
      id: "file-1",
      owner: "message:message-1",
      retainUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
});
```

`claim` returns the file's identity: `{ id, etag, size, sha256 }`. Claiming again with the same
owner returns it again. Claiming a file that is still being verified throws `CONFLICT` with
`details: { status: "verifying" }`.

`open` and `release` take any actor your `authorize` hook allows and must name the claiming
`owner`. After `release`, `open` throws `NOT_FOUND`. `retainUntil` is a `Date` or an ISO 8601
string.

Pass the executor from the host transaction callback to `inTransaction(tx)`. Passing a root
executor or calling `claim` or `release` without a transaction throws `TRANSACTION_REQUIRED`.
Inside a transaction, `abort` marks the file for `sweep` after commit. Rollback preserves
the stored bytes. Outside a transaction, `abort` attempts storage cleanup immediately.

## Errors

Expected refusals throw `FilesError`. Test them with `isFilesError(error, code)`.

| Code                   | When                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`        | An argument failed validation. `details: { path, reason }`                                                                                                                 |
| `NOT_FOUND`            | The file does not exist, belongs to another tenant or actor, or `authorize` denied the operation. A denial's `cause` is `FORBIDDEN` with `details: { operation, reason }`. |
| `CONFLICT`             | The request does not match the file's state or declaration, such as different bytes on `resume`. `retryable` is set when a reservation lost a race.                        |
| `EXPIRED`              | The upload session or the unclaimed lifetime has ended, or the file was deleted.                                                                                           |
| `INCOMPLETE`           | `complete` found parts missing or of the wrong size. Resume and send the rest.                                                                                             |
| `VERIFICATION_FAILED`  | The stored bytes did not match the declaration, or `policy.verify` rejected them. `details.reason` says which. The file is scheduled for deletion.                         |
| `SOURCE_CHANGED`       | The stored object is not the one the file recorded, or not the `expected` identity given to `open`. It is not served.                                                      |
| `TRANSACTION_REQUIRED` | `claim` or `release` ran outside `inTransaction(tx)`, or `inTransaction` received a root executor.                                                                         |

Object store failures throw `StorageError`, from the R2 adapter and from `transferFile` in the
browser. Test them with `isStorageError(error, code)`. The codes are `STORAGE_UNAVAILABLE`
(retryable), `STORAGE_REJECTED` and `STORAGE_INVALID_RESPONSE`. `details.status` holds the HTTP
status when there is one.

```ts
import { isFilesError, isStorageError } from "@makerkit/files";

try {
  await files.forTenant("tenant-1").complete({ actorId: "user-1", id: "file-1" });
} catch (error) {
  if (isFilesError(error, "INCOMPLETE")) {
    console.warn("Parts are missing. The browser resumes and sends the rest.");
  } else if (isFilesError(error, "VERIFICATION_FAILED")) {
    console.warn("Upload rejected", error.details.reason);
  } else if (isStorageError(error) && error.retryable) {
    console.warn("Object storage is unavailable. Try again later.");
  } else {
    throw error;
  }
}
```

## Testing

`createTestFiles()` from `@makerkit/files/testing` applies the real migrations to an in-process
PGlite database and uses in-memory storage, so unit tests need neither PostgreSQL nor an object
store. Install `@electric-sql/pglite` as a dev dependency. Pass your own `memoryStorage()` to
store part bytes with `put`, in place of the browser's `PUT`.

```ts
import { describeFile } from "@makerkit/files/browser";
import { createTestFiles, memoryStorage } from "@makerkit/files/testing";

const storage = memoryStorage();
const { service, executor, close } = await createTestFiles({ storage });
try {
  const uploads = service.forTenant("tenant-1");
  const declaration = await describeFile(new File(["hello"], "hello.txt"));
  const session = await uploads.start({ actorId: "user-1", requestKey: "upload-1", declaration });
  const access = { actorId: "user-1", id: session.id };

  const part = await uploads.signPart({ ...access, number: 1, sha256: declaration.sha256 });
  storage.put(part.url, new TextEncoder().encode("hello"));

  console.log(await uploads.complete(access)); // { status: "verifying" }
  console.log((await service.verifyNext()).status); // "verified"

  const owned = { ...access, owner: "message:message-1" };
  await executor.transaction((tx) => uploads.inTransaction(tx).claim(owned));
  const opened = await uploads.open(owned);
  console.log(await new Response(opened.body).text()); // "hello"
} finally {
  await close();
}
```

`createTestFiles` also accepts `authorize`, `policy`, `clock`, `retry`, `verificationLeaseMs` and
`schema`. By default it allows every operation and admits 5 MiB parts with a one-hour upload
lifetime and a 30-minute unclaimed lifetime. Pass `fakeClock()` from
`@makerkit/stack-kit/testing` as `clock` to test expiry and retries.

## Why verification runs in a worker

Object storage cannot check the SHA-256 the browser declares. For a multipart upload, S3 and R2
offer SHA-256 only as a composite checksum: a checksum of the part checksums, not the SHA-256
of the whole object. Full-object multipart checksums cover the CRC algorithms only. See
[S3 checksum types](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html#ChecksumTypes-Uploads)
and [R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/).

A composite checksum cannot be compared with the whole-file SHA-256 the browser declares, so
something has to read the object. `complete` only assembles the parts and
records the object (`uploaded`), and the worker moves it through `verifying` to `ready`. The
request path never streams the object; the unit test "complete() never downloads the object"
counts the bytes read.

## Develop

Run these from `libraries/files` with the workspace's Node and pnpm versions:

```sh
pnpm install --frozen-lockfile
pnpm ready
```

`pnpm ready` builds, checks types and formatting, runs the unit tests (PGlite, no Docker),
checks the API reports and installs the packed tarball for an import check. It needs no
database. `pnpm test:lifecycle` runs the package's PostgreSQL tests and the packed transactional
lifecycle suite against `STACK_TEST_DATABASE_URL`, in unique schemas it drops afterwards; it
skips without the variable and fails when `CI` is set. Refresh the reports with
`pnpm build:library && pnpm api-report`. The [packed demos](demos/README.md) exercise a browser,
RustFS and the Imports library with Docker.
