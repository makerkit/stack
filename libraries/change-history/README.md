# Change History

![MakerKit Change History · @makerkit/change-history](../../docs/artwork/change-history/change-history-wide.svg)

`@makerkit/change-history` records every change to a tenant's records once, attributed, ordered and erasable, inside your own PostgreSQL transaction. It is for apps that accept writes from AI assistants, APIs and people:

- **Idempotent writes.** A retry with the same key replays instead of applying twice.
- **Version checks.** An edit made against an old version is refused, naming who changed the record and when.
- **A complete change feed.** It never skips a change, even when transactions commit out of order.
- **Single-use confirmations.** An action that expires and runs once, after a person confirms it.
- **Erasure.** It reaches every copy of a record's text that the library holds.

Your tables stay yours. The library attaches to them by `(kind, id)` and keeps its own rows in a dedicated schema, `change_history` by default.

## Use cases

- **AI assistant and MCP write tools.** An assistant retries a tool call after a timeout. The retry carries the same key, so it returns the first call's result instead of writing a second time. A plain `INSERT` with a unique constraint can't do this: it can't tell a retry from a different request that reused the key.
- **Several clients editing one record.** A founder edits a draft in the browser while an assistant edits it over MCP. Whichever writes second, against the version it read, gets `stale`, with who changed the record and when. It can then reload and retry instead of silently overwriting.
- **"What changed since?"** A daily brief, a sync job or a search indexer reads `changesSince` from its own cursor and acknowledges what it handled. It sees each change once, including a change from a slow transaction that committed after a faster one. A query on `updated_at` would miss that late change.
- **Decisions that cite records.** A decision records a snapshot of the evidence it relied on. Later, `checkSnapshot` shows which cited records were corrected or erased, and `changesSince({ snapshot })` lists what happened after the decision was made.
- **Actions a person must confirm.** An assistant prepares "publish this survey", "erase this quote" or "revoke this key". It takes effect only when a person confirms it, once, within 30 minutes, and only if the records have not moved since the person was shown them. A prompt injection or a text-only client can propose the action but cannot complete it.
- **Erasure and redaction requests.** A customer asks you to remove their quote. One call removes its text from every revision, summary and replay key the library holds, and keeps a tombstone showing that the record existed and who erased it.
- **A record-level trail.** Support asks who set this record's status and why. `history` answers with each version's changed fields, actor, reason and time.

Not a fit:

- **Security audit.** Sign-ins, key creation and role changes belong in your security audit log.
- **Reviewer workflows.** Use [Approvals](../approvals/README.md) to assign reviewers with a decision vocabulary.
- **Background work after a change.** Enqueue it in your outbox in the same transaction. The feed is for readers that catch up; it does not run jobs.

## Install and migrate

Install `@makerkit/change-history`, `@makerkit/stack-kit` and your PostgreSQL driver. Apply the migrations with `migrate` from `@makerkit/stack-kit/sql`; a rerun is a no-op. PostgreSQL 13 or later is required for `xid8`; Stack supports 16 and later.

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { Pool } from "pg";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

declare const pool: Pool;
declare const orgId: string, evidenceId: string, idempotencyKey: string, userId: string;
declare const requestSecret: string;
declare const requestBody: { status: string };
declare function can(orgId: string, actorId: string, operation: string): Promise<boolean>;
declare function dismissEvidenceRow(tx: SqlExecutor, id: string): Promise<void>;
declare function deleteEvidenceRow(tx: SqlExecutor, id: string): Promise<void>;
```

Declare your record kinds and their fields once. Mark the fields that hold text: erasure removes them, and redaction may rewrite them. Later examples use `history`, `tenant` and `actor` from here.

<!-- snippet:preamble -->

```ts
import { createChangeHistory } from "@makerkit/change-history";
import { migrations, postgresChangeHistoryStore } from "@makerkit/change-history/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });

const history = createChangeHistory({
  store: postgresChangeHistoryStore(executor),
  kinds: {
    evidence: { fields: ["status", "excerpt", "url"], text: ["excerpt", "url"] },
    decision: { fields: ["status", "body"], text: ["body"] },
  },
  requestSecret, // at least 32 characters; keys the request hashes
  authorize: ({ actor, operation }) => can(actor.tenantId, actor.id, operation),
});

const tenant = history.forTenant(orgId);
const actor = { type: "user", id: userId };
```

## Recording a write

`record()` is the only write path for a declared kind. It runs in a savepoint of your transaction, in this order:

1. Claims the idempotency key.
2. Checks the version.
3. Runs your write.
4. Stores the revision and a feed entry.

Any status except `recorded` leaves no library rows behind, not even the key.

```ts
const result = await executor.transaction(async (tx) =>
  tenant.inTransaction(tx).record(
    {
      actor,
      operation: "evidence_review",
      key: idempotencyKey,
      request: requestBody,
      target: { kind: "evidence", id: evidenceId, expectedVersion: 3 },
      changes: { status: "dismissed" },
      reason: "Duplicate of a cross-post",
    },
    async (savepoint) => {
      await dismissEvidenceRow(savepoint, evidenceId); // your own write
      return { evidence: evidenceId }; // refs only, never text
    },
  ),
);

switch (result.status) {
  case "recorded": // result.change.version is the new version
  case "replayed": // the same key and request ran before; result.result holds its refs
    break;
  case "stale": // result.head names the current version, who changed it and when
  case "erased": // the record was erased and accepts no changes
  case "unavailable": // missing, or the actor may not see it
    break;
}
```

- **The key.** A key is unique per `operation` within the tenant. The library stores an HMAC-SHA-256 of the request under `requestSecret`, never the request itself. The same key with a different request throws `IDEMPOTENCY_CONFLICT`. Object keys may arrive in any order.
- **Versions.** The library owns each record's version. Use `expectedVersion: 0` to create a record. If two creations race, the loser gets `stale`. Give records that existed before you adopted the library a head with `adopt({ actor, target, version })`, which writes no revision. You may mirror the version on your own row; `assertHeadsMatch` from `./testing` checks the two agree.
- **Your write.** Write through the executor the callback receives. If it throws, the whole savepoint rolls back, your rows included. Writes through your outer `tx` also land in the savepoint.
- **Isolation.** `record()` requires READ COMMITTED. Under REPEATABLE READ a concurrent key claim would fail instead of waiting, so it throws `UNSUPPORTED_ISOLATION`.
- **Field names.** `fields` and revision `values` list the changed field names in sorted order.

Read with `head({ actor, target })` and `history({ actor, target, cursor?, limit? })`. History lists revisions newest first, holding the changed values. Both return `null` for a target that is missing or that the actor may not see.

## The change feed

`changesSince({ actor, cursor?, kinds?, limit? })` returns every committed change after the cursor, exactly once:

```ts
let cursor: string | null = null;
const page = await tenant.changesSince({ actor, cursor, kinds: ["evidence"] });
if (page) cursor = page.nextCursor;
```

A feed never ends, so `nextCursor` is always set and `more` says whether another page is ready now. Feed entries hold field names, never values.

How ordering works:

- Each change stores its writing transaction's id (`xid8`).
- A read returns only rows below the oldest transaction still running, its watermark. No row below the watermark can still appear.
- Rows come in transaction-start order, not commit order. Each one still carries `createdAt` for display.

As a result, a transaction that has written and stays open holds back the feed, anywhere in the cluster, until it ends. The feed lags by up to your longest write transaction. Set `idle_in_transaction_session_timeout` and a statement timeout. To alert on lag, `feedStatus({ actor })` returns `heldSince`, the time of the oldest committed change still held back.

A named reader moves only when it acknowledges, never when it reads. A daily brief, for example, can read the same changes again until it acknowledges them:

```ts
const brief = `brief:${userId}`;
const since = await tenant.changesSince({
  actor,
  cursor: await tenant.readerCursor({ actor, reader: brief }),
});
if (since) await tenant.acknowledge({ actor, reader: brief, cursor: since.nextCursor });
```

## Snapshots

A snapshot records what a decision saw:

- the feed position at the time it began
- the versions it cited

Call `beginSnapshot()` inside your transaction before you read the records you will cite, then `save` with the versions you read. Under READ COMMITTED a change that commits between your reads and the save would otherwise count as seen.

```ts
await executor.transaction(async (tx) => {
  const inTx = tenant.inTransaction(tx);
  const draft = await inTx.beginSnapshot();
  // ... read the evidence the decision cites ...
  await draft.save({
    actor,
    label: "SNAP-D01-2",
    pin: [{ kind: "evidence", id: evidenceId, version: 4 }],
  });
});
```

- `changesSince({ actor, snapshot: id })` lists the changes the snapshot did not see. That includes a write that was still open when it was taken, and excludes the snapshot's own transaction.
- `checkSnapshot({ actor, id })` reports each pin as `unchanged`, `changed`, `erased` or `missing`.

## Prepared changes

A prepared change lets an assistant propose a consequential action that takes effect only when a person confirms it. The confirmation counts only once, before the action expires, and only against the target versions the person was shown.

```ts
const prepared = await tenant.prepare({
  actor: { type: "assistant", id: "claude" },
  action: "erase_evidence",
  key: idempotencyKey,
  request: requestBody,
  targets: [{ kind: "evidence", id: evidenceId, expectedVersion: 4 }],
  summary: "Erase the quote from the March interview",
});

if (prepared.status === "prepared") {
  // Later, from your confirm page, after your own checks:
  const outcome = await tenant.confirm({ actor, id: prepared.prepared.id }, async (scope) => {
    await deleteEvidenceRow(scope.tx, evidenceId);
    await scope.history.erase({ actor, target: { kind: "evidence", id: evidenceId } });
    return { erased: evidenceId };
  });
}
```

`prepare` pins each target at the version the caller read and returns `stale` if the record has since moved. It stores the summary for the confirm page (`getPrepared`) and expires after `ttlMs`, 30 minutes by default and at most.

`confirm` does the following, in order:

1. Locks the action, so racing confirmations run the effect once. The second one gets `already_confirmed` with the stored result.
2. Checks that the actor may confirm. A refusal returns `unavailable` and leaves the action pending for someone who may.
3. Refuses an expired action for good: `expired`, and `refused` from then on.
4. Locks the pinned records and rechecks their versions. A record that moved refuses the action for good: `stale`, and `refused` from then on.
5. Runs your effect in a savepoint. The `history` it receives stamps every change with the prepared id. If the effect throws, nothing is written and the action stays pending.

Use `cancel` to withdraw a pending action.

## Erasure and redaction

`erase({ actor, target, reason? })` runs in your transaction, usually inside a confirmed prepared change. It:

- Marks the head `erased`, so later writes return `erased`.
- Nulls the kind's text fields and the `reason` of every revision of the target.
- Nulls the summary of every prepared change that pinned or created the target.
- Deletes the target's replay keys, whose hashes cover the erased text.
- Records one `erase` change that holds no values.

The erase `reason` stays on the tombstone revision. It must not quote the erased text.

`redact({ actor, target, field, value, reason? }, apply?)` records a new value for one text field and removes the old one from earlier revisions. History lists removed fields in `removed` and shows their values as `null`.

What erasure does not reach:

- **Rows outside the library.** It cannot reach your outbox payloads or exports, so keep those to ids only.
- **Dead tuples, WAL and backups.** These keep the text until VACUUM and for their own retention periods.
- **Other records' reasons.** A `reason` on another record that quotes the text cannot be found by target, so never quote record text in a reason.

## Drizzle and Cloudflare Workers

Pass `fromDrizzle(db)` from `@makerkit/stack-kit/sql/drizzle` as the store's executor, and `fromDrizzle(tx)` to `inTransaction` inside your own `db.transaction`. `record()`'s savepoints then nest inside your Drizzle transaction.

The package's `test:workers` smoke test runs the built package in local workerd through Drizzle's postgres.js and node-postgres drivers over a Hyperdrive binding. It checks joined writes, replays, savepoint rollback, stale refusals, a confirmed erasure and the feed. That binding connects to PostgreSQL directly, so hosted Hyperdrive's own pooling is not yet verified.

## Workers and tenant deletion

- **`sweep()`** is a worker step that returns `{ status: "done" | "idle" }`. It purges replay keys older than `operationRetentionMs`, 30 days by default. It also purges finished prepared changes older than that, including expired ones. Schedule it yourself. Feed entries and revisions are kept: history is what the library is for.
- **`eraseTenant(tenantId)`** deletes a batch of the tenant's rows from every table and returns `{ status: "done" | "retry" }`. Library rows have no foreign keys to your tables, so they do not cascade when you delete an organization. Call it from your organization-delete job until it returns `done`.

## Authorization and errors

`authorize({ actor, operation, target, tx })` runs for every call:

- `actor` carries the tenant.
- `target` is `null` for tenant-wide operations: `feed`, `snapshot` and `acknowledge`.
- Only `true` allows. `false` or `{ reason }` denies.

A denied or missing target gets the same answer, so callers cannot enumerate records. Commands return `{ status: "unavailable" }` and reads return `null`.

Every expected failure is a `ChangeHistoryError`, recognized with `isChangeHistoryError(error, code)`:

| Code                    | When                                                               |
| ----------------------- | ------------------------------------------------------------------ |
| `INVALID_INPUT`         | An argument failed validation; `details` holds `{ path, reason }`. |
| `IDEMPOTENCY_CONFLICT`  | A key was reused for a different request.                          |
| `TRANSACTION_REQUIRED`  | `inTransaction` got an executor that is not a host transaction.    |
| `UNSUPPORTED_ISOLATION` | A write ran outside READ COMMITTED.                                |

## Testing

<!-- snippet:reset -->

`createTestChangeHistory` from `@makerkit/change-history/testing` runs the real migrations on in-process PGlite. It allows every operation unless you pass `authorize`.

```ts
import { assertHeadsMatch, createTestChangeHistory } from "@makerkit/change-history/testing";

const harness = await createTestChangeHistory({
  kinds: { evidence: { fields: ["status", "excerpt"], text: ["excerpt"] } },
});
const testTenant = harness.history.forTenant("org_1");
await assertHeadsMatch(testTenant, { type: "user", id: "u1" }, []);
await harness.close();
```

PGlite is a single session. It proves the SQL, but not the feed's ordering under concurrent commits or racing confirmations. This package's PostgreSQL suite proves those with two real connections and deterministic barriers.

## Choices and limits

- **One secret.** `requestSecret` takes a single value. Rotating it makes in-flight retries conflict, so rotate between retry windows.
- **No retention per kind.** Revisions and feed entries are kept until erasure or tenant deletion.
- **Redacted values appear as markers.** History returns redacted revisions, with `null` values and the field names listed in `removed`. It does not omit them.

## Development

```sh
pnpm --filter @makerkit/change-history test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/change-history test:postgres
```
