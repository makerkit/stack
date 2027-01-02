# MakerKit Events

![MakerKit Events · @makerkit/events](../../docs/artwork/events/events-wide.svg)

Record business activity within a trusted tenant. Use event time for analysis and ingestion time to explain what was known when. Only a newly recorded live event can enqueue work. A delivery outbox and a business activity log have separate retention and replay policies.

The PostgreSQL adapter accepts a Stack Kit transactional executor. Use the optional `@electric-sql/pglite` peer for `@makerkit/events/testing`. The [synthetic trial example](examples/activity.ts) exercises retries, backfill, correction and an outbox without submitting to a provider.

## Try the example

**Source preview.** From a Stack checkout containing `libraries/events`, use Node.js 24.11 or later in the 24.x line and the pnpm version in the root manifest.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/events...' build
node libraries/events/examples/activity.ts
```

## Record activity

Run `migrate({ executor, migrations })` with the migration set from `@makerkit/events/postgres`. The default schema is `events`. To review SQL first, use Stack Kit's `renderSql`. Give both the migration and the store the same `schema` override. For a different database implement `EventsStore`, including atomic deduplication, retirement checks, revision comparisons and the transaction boundary for live work.

<!-- snippet:preamble -->

```ts
import { createEvents } from "@makerkit/events";
import { migrations, postgresEventsStore } from "@makerkit/events/postgres";
import { migrate, type TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import type { JsonObject } from "@makerkit/stack-kit";

declare const executor: TransactionalSqlExecutor;
declare const tenantId: string; // from authenticated server context
```

```ts
await migrate({ executor, migrations });

const events = createEvents({
  store: postgresEventsStore(executor),
  definitions: {
    "email.clicked": {
      1(data: JsonObject) {
        if (typeof data.issueId !== "string") throw new Error("Missing issue ID.");
        return { issueId: data.issueId, bot: data.bot === true };
      },
    },
  },
  async enqueueLive({ tx, event }) {
    // The application owns this queue and its workers.
    await tx.query("INSERT INTO app_queue (tenant_id, source, event_id) VALUES ($1,$2,$3)", [
      event.tenantId,
      event.source,
      event.eventId,
    ]);
  },
}).forTenant(tenantId);

await executor.transaction(async (tx) => {
  // Recheck permission, consent and the current host record in this transaction.
  await events.inTransaction(tx).ingest(
    [
      {
        source: "esp",
        eventId: "receipt-42",
        subjectId: "subscriber-19",
        type: "email.clicked",
        version: 1,
        occurredAt: "2026-01-01T09:30:00Z",
        data: { issueId: "issue-12", bot: false },
      },
    ],
    { mode: "live" },
  );
});
```

Derive the tenant, subject and mode server-side. Validate signatures and map provider records before ingestion. Use opaque IDs without personal data. IDs are case sensitive. In a multi-brand tenant, namespace event subjects and sources by brand. A tenant client can read its entire scope. Check host permissions before exposing history or mutating it. Version parsers must be synchronous and deterministic, return JSON objects and throw on invalid data. Add new versions without removing parsers still needed for retries. The generic input type ties event names and version numbers to parser results. Date inputs accept a Date or an offset-bearing ISO instant with up to millisecond precision. Outputs use Dates to enable comparisons in process. Encode them explicitly at JSON boundaries.

- `ingest` accepts 1 to 250 events. Each payload allows up to 16 KiB of JSON, 16 nested levels and a bounded traversal. An identical `(tenantId, source, eventId)` returns `duplicate` with the original revision, even if the retry requests live delivery after an import. Reusing a key with changed data raises `KEY_CONFLICT` and rolls back the batch. A retired key returns `retired`.
- Choose `{ mode: "backfill" }` for historical imports. Only `recorded` live events reach `enqueueLive`. Use its transaction to enqueue IDs. Never call a provider inside it. Throwing rolls back the batch and the hook writes, even if the host catches the error outside the savepoint. Recheck mutable eligibility before delivery. A correction cannot recall an already submitted message.
- `correct({ ...replacement, expectedRevision })` appends a revision and can change data, schema version and event time. The subject, type and source key stay fixed. A stale writer receives `stale`. Read the latest revision before deciding whether to retry.
- `list({ from, to, type, subjectId, limit, cursor })` reads latest revisions in occurrence order over `[from, to)`. All filters are optional. Hold filters constant while paging. Concurrent late arrivals or corrections can move between pages.
- Use `sameEventRevision(a, b)` to compare repeated deliveries of a revision, including its source, tenant, timestamps and data. Object key order is ignored. Array order matters. Malformed revisions throw `EventsError` with code `INVALID_INPUT`.
- `replay({ limit, cursor })` reads retained revisions in transaction-ID and sequence order below PostgreSQL's active transaction watermark. A long transaction can delay publication. Stop on an empty page and persist the last cursor with projection updates. Compare revision numbers per source key because transaction ID order can differ from correction order. Never dispatch live actions from replay. A live row retains its original mode even when replayed. Both page APIs default to 100 and cap at 500 rows.
- Drain `expire({ before, limit })` and `eraseSubject({ subjectId, limit })` until `status` is `done`. Expiry uses the latest event time and drops all payload revisions for each retired key. Erasure immediately hides the entire subject, fences later arrivals and removes stored revisions in bounded batches. Opaque source keys and subject fences remain for deduplication. A host that needs tenant removal can drop all rows for that tenant in dependency order after stopping its writers. Also erase any materialized projections, pending jobs and external copies. Replay does not regenerate erased rows or emit deletion events.

## Optional profiles

Install `profileMigrations` from `@makerkit/events/profiles` in its own default schema `event_profiles`. Keep existing account and contact tables authoritative. Use the same opaque subject IDs for events. The profile layer adds a brand-scoped identity index and versioned traits. It does not infer consent from identifiers or traits.

<!-- snippet:reset -->

<!-- snippet:preamble -->

```ts
import { createProfiles, profileMigrations, type ProfileDecision } from "@makerkit/events/profiles";
import { migrate, type TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

declare const executor: TransactionalSqlExecutor;
declare function reconcile(change: ProfileDecision): Promise<"allow" | "deny">;
```

```ts
await migrate({ executor, migrations: profileMigrations });
const profiles = createProfiles({ executor, reconcile }).forTenant("workspace").forBrand("brand");
await profiles.save({
  subjectId: "brand/contact-12",
  kind: "identified",
  expectedRevision: 0,
  identifiers: [{ namespace: "crm", value: "contact-12" }],
  traitsVersion: 1,
  traits: { locale: "en" },
});
```

Inside `reconcile` and `enqueueLive`, bind nested operations to the supplied `tx`. Reads on the outer bound client wait for the entire savepoint, including rollback. Await all client operations before using the original executor again.

Implement `reconcile` with your authorization and consent policy. Recheck verified identifier ownership and contact status using `change.tx`. Preserve suppressions across all aliases, never transfer an opt-in implicitly, and deny unresolved merges. On erasure or anonymous expiry, fence each previous subject ID in Events and queue remaining cleanup in this transaction. A denial rolls back all writes. Never store addresses or credentials as IDs. Use trusted host references and normalize identifiers before saving.

`save` replaces the complete identifier set and traits under revision control. Zero creates. Each profile accepts up to 64 identifiers, each namespace up to 64 bytes. A collision raises `IDENTITY_CONFLICT`. `merge` requires both current revisions and an identified target. It moves identifiers, drops source traits, keeps target traits and flattens up to 128 historical subject IDs. Resolve anonymous activity by reading `profile.subjectIds` from `get` or `resolve`. Historical events retain their original subjects. When preparing a Segments candidate, load its complete tenant and brand history for these aliases, then map each event copy to the canonical subject. Segments checks the exact candidate subject on every event. Write only through the canonical subject.

`history` returns newest trait revisions first. `expireHistory` prunes historical copies while preserving current traits. `expireAnonymous` removes dormant anonymous records by profile update time. Drain both until done. `erase` removes identifiers, traits, history and alias links. Opaque retired subject IDs remain reserved. Reject stale upstream identifiers at the host before creating a different subject.

## Verification

Run `pnpm --filter @makerkit/events test:unit` for in-process PostgreSQL tests. Set `STACK_TEST_DATABASE_URL` to a disposable PostgreSQL database and run `pnpm --filter @makerkit/events test:postgres` for independent-session overlap, replay and erasure tests.
