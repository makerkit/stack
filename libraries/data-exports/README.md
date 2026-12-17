# Data Exports

![MakerKit Data Exports · @makerkit/data-exports](../../docs/artwork/data-exports/data-exports-wide.svg)

`@makerkit/data-exports` produces checkpointed, tenant-scoped CSV exports. It persists request
identity, progress, cancellation, expiry and bounded CSV parts. The host owns authorization, its
source snapshot and the worker schedule.

Use it when an export is too large to build inside one request. A worker writes the file one
page at a time, a failed page is retried from its checkpoint, and the requester downloads the
file once it is ready.

## Install

Install the package with `@makerkit/stack-kit` and your PostgreSQL driver.

```sh
pnpm add @makerkit/data-exports @makerkit/stack-kit pg
```

Apply the migrations once, in the `data_exports` schema or one you choose, on PostgreSQL 13 or
later. The store takes any `SqlExecutor` from `@makerkit/stack-kit` (`fromPg`, `fromPostgresJs`,
`fromPGlite`).

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type {
  AuthorizationDecision,
  DataExportsClient,
  DataExportsService,
  ExportAuthorization,
} from "@makerkit/data-exports";
import type { Page } from "@makerkit/data-exports";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";

declare const pool: Pool;
declare function authorizeExport(input: ExportAuthorization): Promise<AuthorizationDecision>;
declare function readFrozenRows(
  db: SqlExecutor,
  input: {
    tenantId: string;
    snapshot: string;
    after: string | null;
    limit: number;
  },
): Promise<Page>;
declare const service: DataExportsService;
declare const exports: DataExportsClient;
declare function enqueueExportJob(
  tx: SqlExecutor,
  job: {
    tenantId: string;
    id: string;
    limit: number;
    delayMs: number;
  },
): Promise<void>;
declare const tenantId: string, exportId: string, actorId: string, snapshotId: string;
declare const expiresAt: Date; // Persisted with the snapshot and reused on request retries.
declare const job: { tenantId: string; id: string; limit: number };
```

```ts
import { createDataExports } from "@makerkit/data-exports";
import { migrations, postgresDataExportsStore } from "@makerkit/data-exports/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations, schema: "data_exports" });

const service = createDataExports({
  store: postgresDataExportsStore(executor, { schema: "data_exports" }),
  authorize: authorizeExport,
  readPage: ({ tenantId, snapshot, after, limit, tx }) =>
    readFrozenRows(tx ?? executor, { tenantId, snapshot, after, limit }),
});
const exports = service.forTenant(tenantId);

// Record the request and enqueue the first job in one host transaction.
await executor.transaction(async (tx) => {
  const result = await exports.inTransaction(tx).request({
    id: exportId,
    actorId,
    snapshot: snapshotId,
    columns: ["Customer", "Account ID"],
    expiresAt,
  });
  if (result.status === "created") {
    await enqueueExportJob(tx, { tenantId, id: exportId, limit: 250, delayMs: 0 });
  }
});

// In the worker, commit the next job together with the checkpoint or failed attempt.
await executor.transaction(async (tx) => {
  const worker = service.forTenant(job.tenantId).inTransaction(tx);
  const step = await worker.advance({ id: job.id, limit: job.limit });
  if (step.status === "more") {
    await enqueueExportJob(tx, { ...job, delayMs: 0 });
  } else if (step.status === "retry") {
    const limit =
      step.code === "PAGE_TOO_LARGE" ? Math.max(1, Math.floor(job.limit / 2)) : job.limit;
    await enqueueExportJob(tx, { ...job, limit, delayMs: step.delayMs });
  }
  // "done", "idle", "lease_lost" and "failed" need no further job.
});

// In the download route:
const response = new Response(await exports.downloadStream({ id: exportId, actorId }), {
  headers: { "content-type": "text/csv; charset=utf-8" },
});
```

`request` returns `{ status: "created" }`, or `{ status: "duplicate" }` for an identical retry.
A different request under a taken ID throws `KEY_CONFLICT`.

A retry is identical when `actorId`, `snapshot`, `columns`, `expiresAt` and `formulaEscaping`
all match. Choose `expiresAt` once and store it with the snapshot: a value computed from the
current time on each attempt turns a retry into a conflict. `expiresAt` must be in the future,
and `columns` holds 1 to 100 header names.

## Snapshots and workers

Materialize or pin a deterministic, tenant-scoped snapshot and enqueue the first job in the same
transaction as the request. The opaque snapshot and cursor are host-owned.

`readPage` receives the run's `snapshot`, the cursor `after` (`null` for the first page) and a
`limit`, and returns `{ rows, next }`. Return rows in ascending, unique cursor order and
`next: null` for the last page. This `readFrozenRows` reads a snapshot table:

```ts
import { PermanentFailure } from "@makerkit/stack-kit";
import type { Page } from "@makerkit/data-exports";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

async function readFrozenRows(
  db: SqlExecutor,
  input: { tenantId: string; snapshot: string; after: string | null; limit: number },
): Promise<Page> {
  const frozen = await db.query(
    "select 1 from customer_snapshot where workspace = $1 and id = $2",
    [input.tenantId, input.snapshot],
  );
  // Retrying cannot bring a retired snapshot back, so fail the export at once.
  if (frozen.rows.length === 0) throw new PermanentFailure("The snapshot was retired.");

  const { rows } = await db.query<{ ordinal: string; customer: string; account_id: string }>(
    `select ordinal::text, customer, account_id from customer_snapshot_row
      where workspace = $1 and snapshot_id = $2 and ordinal > $3::bigint
      order by ordinal limit $4`,
    [input.tenantId, input.snapshot, input.after ?? "0", input.limit],
  );
  const last = rows.at(-1);
  return {
    rows: rows.map((row) => [row.customer, row.account_id]),
    // A full page may have rows after it. A short page is the last one.
    next: last && rows.length === input.limit ? last.ordinal : null,
  };
}
```

Each step atomically appends one page and advances the checkpoint: workers reading the same page
may duplicate source reads, but only one commits it and the other gets
`{ status: "lease_lost" }`. A page holds up to 1,000 rows (the caller's `limit`, default 250)
and at most 1 MiB of CSV.

When you use `inTransaction(tx)`, both `authorize` and `readPage` receive that executor.
Use it for reads from the same database so the hooks can see pending writes and avoid
waiting for another connection from a full pool. If a SQL error should count as a failed
page read, use a savepoint around the query. Otherwise PostgreSQL aborts the transaction
and the host must retry the job.

`advance` returns one of:

| `status`     | Meaning                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------ |
| `more`       | A page was written. Schedule another step.                                                 |
| `done`       | The last page was written. The export is ready to download.                                |
| `idle`       | Nothing to do: missing, expired, cancelled, failed or already ready.                       |
| `lease_lost` | Another worker wrote this page first, or the run was cancelled or expired during the read. |
| `retry`      | The page was not written (`code`). Schedule another step after `delayMs`.                  |
| `failed`     | The page failed permanently or the retry policy ran out (`code`). Run `failed`.            |

`retry` and `failed` carry a `code`:

| `code`           | Meaning                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `READ_FAILED`    | `readPage` threw. `PermanentFailure` fails the run at once; other errors spend an attempt.                   |
| `INVALID_PAGE`   | `readPage` returned rows or a cursor the SDK cannot store. Always `failed`: rereading returns the same page. |
| `PAGE_TOO_LARGE` | The page renders to more than 1 MiB of CSV. Spends an attempt; retry with a smaller `limit`.                 |

Every failed attempt at a page counts against the retry policy's `maxAttempts`; writing the page
resets the count.

The `retry` option takes a `RetryPolicy` from `@makerkit/stack-kit`. The default is
`{ maxAttempts: 5, initialDelayMs: 30_000, maxDelayMs: 3_600_000, multiplier: 2 }`: 5 attempts
per page, waiting 30 s, 1 min, 2 min and 4 min. Throw `PermanentFailure`, also from
`@makerkit/stack-kit`, in `readPage` to fail the export at once. Retry settings are copied at
construction. The largest supported attempt count is 2,147,483,647.

## Status, download and cancellation

`status` returns a client-safe view: `id`, `status` (`queued`, `ready` or `failed`), `columns`,
`rows` and `expiresAt` as an ISO string. Cursors, snapshots, generations and actors stay
internal.

`downloadStream` returns the CSV as a `ReadableStream` for a `Response`. `download` returns the
same bytes as an async generator of `Uint8Array` chunks, one per stored part. Both throw
`NOT_READY` while the export is queued or after it failed.

```ts
import { isDataExportsError } from "@makerkit/data-exports";

const view = await exports.status({ id: exportId, actorId });
console.log(view.status, view.rows, view.expiresAt);

try {
  const stream = await exports.downloadStream({ id: exportId, actorId });
  const response = new Response(stream, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="customers.csv"',
    },
  });
  console.log(response.status);
} catch (error) {
  // `details.status` is "queued" or "failed".
  if (isDataExportsError(error, "NOT_READY")) console.log(error.details["status"]);
  else throw error;
}

// Stop a queued export or withdraw a finished one.
const cancelled = await exports.cancel({ id: exportId, actorId });
console.log(cancelled.status); // "cancelled"
```

`cancel` works on a queued, ready or failed export. Afterwards `advance` returns `idle`,
`status` and downloads throw `NOT_FOUND`, and a download in progress errors before its next
part. Cancelling a missing, expired or already cancelled export throws `NOT_FOUND`.

A cancelled run keeps its ID until it expires and is purged. An identical `request` returns
`duplicate` and does not restart it, so request the export again under a new ID.

## Authorization

`authorize` receives `{ actor, operation, tenantId, id, generation?, tx? }`. Existing-run checks
carry a `generation` that identifies the exact run, since an ID is reusable once its run is
purged. A check without a generation covers access to the tenant and ID, including before a
status lookup or when no run exists. `tx` is the host transaction when the client was bound with
`inTransaction`.

| `operation` | Asked by                                                        | `actor`                         |
| ----------- | --------------------------------------------------------------- | ------------------------------- |
| `request`   | `request`                                                       | The `actorId` passed            |
| `advance`   | `advance`, before it reads the page and again before it writes  | The requester stored in the run |
| `read`      | `status`                                                        | The `actorId` passed            |
| `download`  | `download` and `downloadStream`, at the start and for each part | The `actorId` passed            |
| `cancel`    | `cancel`                                                        | The `actorId` passed            |

`purgeExpired` does not call the hook. A denial during `advance` throws `NOT_FOUND` from
`advance` and leaves the run queued.

A denied, missing, expired or cancelled export all throw `NOT_FOUND`, so callers cannot learn
which IDs exist. Return `{ allowed: false, reason }` instead of `false` to tell the cases apart
in server logs: the `NOT_FOUND` error's `cause` is a `FORBIDDEN` error whose `details` hold the
operation and your reason. Give `reason` as a short code matching `^[a-z][a-z0-9_]{0,63}$`;
anything else is recorded as `null`, so free text with personal data never reaches the logs.
`toJSON()` never includes the cause.

```ts
import { isDataExportsError } from "@makerkit/data-exports";

try {
  await exports.status({ id: exportId, actorId });
} catch (error) {
  if (isDataExportsError(error, "NOT_FOUND")) {
    console.warn("export unavailable", error.cause);
  } else throw error;
}
```

Downloads are authorized before the stream is created and again before each part, so revocation,
cancellation and expiry stop a download midway; the stream then errors. Use an authenticated
response when ongoing revocation matters. Bytes already delivered remain with the recipient. If
you transfer a finished artifact to Files, apply the same tenant authorization and expiry there.

## Time

Every export carries an `expiresAt`. Once it passes, the export behaves as missing: `status`,
downloads and `cancel` throw `NOT_FOUND`, `advance` returns `idle`, and `purgeExpired` can
remove it.

Expiry is decided by one clock per call. Pass `clock` (`{ now(): Date }`) to control it in tests;
without one the SDK reads the database clock once per call and passes it to every query, so the
SDK and the database always agree. Two steps read it again: `advance` reads it after `readPage`
returns, so a page read that outlasts the export is never written, and a download reads it before
each part, so an export that expires mid-download stops. `expiresAt` and the purge cutoff
accept a `Date`, a calendar date (`YYYY-MM-DD` at UTC midnight), or an ISO date-time with
`Z` or a `±hh:mm` offset and at most three fractional second digits. Years must be
0001–9999 after applying the offset.

## CSV output

A cell is a `string`, a finite `number`, a `bigint`, a `boolean` or `null`, and each row has one
cell per column. Any other page fails the run with `INVALID_PAGE`.

Every value except `null` is quoted. `null` writes an empty unquoted field and `""` writes `""`,
so the two stay distinguishable. Lines end with CRLF.

Text values that a spreadsheet would evaluate as a formula (starting with `=`, `+`, `-` or `@`,
optionally after whitespace, or with a tab or line break) are written with a leading `'`, as
the OWASP guidance on CSV injection recommends. Strict numbers such as `-5` or `+1.5e3` are left
alone. Pass `formulaEscaping: "none"` in a request to write every value verbatim; do that only
when the file never reaches a spreadsheet or its values cannot be attacker-controlled, because
the prefix is what stops a crafted cell from running as a formula.

## Retention

Call `service.purgeExpired()` from a recurring sweep. It removes expired runs of every tenant,
oldest first, and returns `{ runs, parts }`. `client.purgeExpired()` does the same for one
tenant. Options: `before` (default now, never in the future), `runLimit` (1 to 100, default 20)
and `partLimit` (from `runLimit` to 1,000, default 200). A large run is trimmed across calls
before it is removed, so `runs` can be zero while `parts` is not.

```ts
// In a scheduled job: sweep until a call removes nothing.
let removed: number;
do {
  const { runs, parts } = await service.purgeExpired({ runLimit: 50, partLimit: 500 });
  removed = runs + parts;
} while (removed > 0);
```

Once a run is purged its ID can be used again; keep request IDs globally unique in the host if
retry protection must outlast expiry. Retire the matching source snapshots under your own
retention policy.

Direct-to-object-storage assembly, ZIP archives and consistent snapshots across external systems
are extension points for the host.

## Errors

Every error is a `DataExportsError` with a stable `code`; match it with
`isDataExportsError(error, code)`.

| Code                   | When                                                                              |
| ---------------------- | --------------------------------------------------------------------------------- |
| `INVALID_INPUT`        | An argument failed validation; `details` holds `{ path, reason }`.                |
| `NOT_FOUND`            | Missing, expired, cancelled or not authorized.                                    |
| `KEY_CONFLICT`         | The ID is taken by a different request.                                           |
| `NOT_READY`            | Download of an export that is still queued or failed (`details.status`).          |
| `TRANSACTION_REQUIRED` | Pass the callback executor to `inTransaction` instead of a pool or root executor. |

The code union has three more members that are never thrown on their own. `FORBIDDEN` is only
the `cause` of a `NOT_FOUND`. `INVALID_PAGE` and `PAGE_TOO_LARGE` are only the `code` of an
`advance` result.

## Testing

`@makerkit/data-exports/testing` runs the real migrations on an in-process PGlite database. It
needs the optional peer `@electric-sql/pglite`.

<!-- snippet:reset -->

```ts
import { createTestDataExports } from "@makerkit/data-exports/testing";

const { service, close } = await createTestDataExports({
  readPage: async () => ({ rows: [["Ada", 1]], next: null }),
});
const exports = service.forTenant("acme");
await exports.request({
  id: "customers",
  actorId: "user-1",
  snapshot: "snapshot-1",
  columns: ["Name", "ID"],
  expiresAt: new Date(Date.now() + 60_000),
});
const step = await exports.advance({ id: "customers" });
const csv = await new Response(
  await exports.downloadStream({ id: "customers", actorId: "user-1" }),
).text();
console.log(step.status, csv); // "done" and '"Name","ID"\r\n"Ada","1"\r\n'
await close();
```

Options: `authorize` (default allow), `readPage` (default an empty snapshot), `clock`, `retry`
and `schema`. To test expiry without waiting, pass `clock: fakeClock()` from
`@makerkit/stack-kit/testing` and call its `advance(ms)`.

## Development

```sh
pnpm exec vp run --filter @makerkit/data-exports build
pnpm --filter @makerkit/data-exports test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/data-exports test:postgres
```

`test:postgres` runs in uniquely named schemas that it drops afterwards. It skips with a hint
when `STACK_TEST_DATABASE_URL` is unset and fails when `CI` is set.
