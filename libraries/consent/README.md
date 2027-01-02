# MakerKit Consent

![MakerKit Consent · @makerkit/consent](../../docs/artwork/consent/consent-wide.svg)

A customer joins the summer list and unsubscribes from a brand while a send is queued.
Check the current preferences again just before submission. The brand opt-out
blocks that list and leaves the customer's other brands alone.

## Run locally

From a Stack checkout on Node 24.11+ in the 24.x line with the repository's pnpm version,
run the [in-memory PostgreSQL example](examples/preferences.ts). It never contacts a provider.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/consent...' build
node libraries/consent/examples/preferences.ts
```

Use `@makerkit/stack-kit` for the SQL executor, migrations and errors.
The host chooses the database driver. Apply `consent.migrate()` once during installation
or use the exported `consentMigrations` with Stack Kit's migration tooling. Pass
`schema` to select a dedicated schema other than the default `consent`.

```ts
import { createPostgresConsent, type ConsentTarget } from "@makerkit/consent";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

async function confirm(executor: TransactionalSqlExecutor, recipient: ConsentTarget) {
  const consent = createPostgresConsent({ executor });
  return executor.transaction(async (tx) => {
    const current = await consent.inTransaction(tx).check(recipient);
    if (!current.allowed) return current.reason;
    // Atomically mark this attempt ready for submission using tx.
    return "ready";
  });
}
```

## Preference controls

Derive `tenantId` and all applicable axes from authorized server data. Use an
opaque, non-reusable `subjectId` for the address or account you intend to protect.
A target always includes `channel` and `purpose`. Optional axes are
`workspaceId`, `brandId`, `senderId`, and `listId`. Include every applicable
axis at claim and submission. Omitting a real workspace would bypass its opt-out.

- Record `subscribe` for one exact target. Missing grants deny by default.
  Supply the last reviewed subject revision, or zero for a new subject.
- Record `unsubscribe` at an exact or broader scope. Omitted axes on a denial
  match every value. A fresh `subscribe` cannot reverse an unsubscribe.
  Record a new, confirmed `resubscribe` at that same scope to restore the
  preference. Lifting a broad opt-out also restores previously granted narrower
  preferences. All other applicable denials still win.
- Record verified complaints and hard bounces as `suppress`. A separately
  authorized `release` removes only the matching suppression. A delivery
  receipt never grants consent. Validate provider origin and resolve its
  reference to the original tenant and identity in the application.
- For a single-company suppression list, map all sends to one trusted tenant,
  record suppressions with only that tenant and subject, and choose
  `mode: "suppression-only"` when the application already checks grants.
  Never use this option as a substitute for required grants.

Every change carries `eventId`, an opaque `evidenceId` pointing to host-managed proof,
and a trusted `occurredAt` date. Event IDs are unique per subject and tenant.
Matching replay returns `duplicate` and conflicting evidence raises `EVENT_CONFLICT`.
Subscriptions, resubscriptions and releases require `expectedRevision`.
Refresh after `stale` and ask for fresh confirmation. A `refused` action cannot
undo the current preference. Negative updates omit the revision. Later event time
wins within each scope and preference type, with denials winning ties.
Older accepted changes return `historical` and advance the evidence revision without
changing the decision.

Use `history({tenantId, subjectId, currentOnly: true})` to populate a preference
editor. Omit `currentOnly` to include superseded and historical evidence.
Page by the last `revision` as `afterRevision`, with a `limit` of 1–200.
`erase({tenantId, subjectId})` removes the history and leaves a deny-only
tombstone containing the opaque identity and revision. Remove proof and identity
mappings in the host as well. Later events for the erased identity return `erased`.

## Transaction boundary

Use `inTransaction(tx)` inside a READ COMMITTED transaction for host writes.
Recheck permission there. The subject lock also covers first use, survives
successful savepoints until commit, and serializes all axes for that subject.
Acquire multiple subjects in a stable order. Check at queue claim and again
at the final durable submission transition. Commit before network I/O.
Unsubscribes committed after that transition cannot recall an in-flight message.
The sender owns retries and reconciliation. Never turn an uncertain submission
into a fresh send by rechecking consent.
