# MakerKit Segments

![MakerKit Segments · @makerkit/segments](../../docs/artwork/segments/segments-wide.svg)

Use the same audience definition to preview members, queue work when a person
enters or leaves, and freeze the IDs a reviewer approves. Start with existing
records, a static list or typed [Events](../events/README.md). Your application
owns identities, row access, consent and the user interface.

## Run the newsletter example

This is a source preview. From a Stack checkout with Node 24.11 or later in
the 24.x line and the repository's pnpm version, run the following.

```sh
pnpm install --frozen-lockfile
pnpm build
node libraries/segments/examples/audience/server.ts
```

Open [Paper Studio](http://127.0.0.1:4318). The [example](examples/audience)
uses PGlite and a controlled provider. Twelve synthetic issues supply the
activity. Engaged readers opened at least eight and clicked at least two.
Win-back readers opened fewer than three. Record two interactions for Ari,
review the next issue, unsubscribe a selected reader and confirm. Compare
acceptance with delivery before and after receipts. A holdout receives
nothing. The demo shares one local session and resets on restart. Keep it
on loopback. It uses no mail credentials.

Run `node libraries/segments/examples/channels.ts` to follow a trial reminder
across email and push. The second channel requires a confirmed unavailable
address and independent permission. An uncertain submission stops fallback.

## Start without storage

```ts
import { compileSegment, preview } from "@makerkit/segments";

const trial = compileSegment<{ active: boolean }>({
  tenantId: "studio",
  id: "trial",
  revision: 1,
  dynamic: {
    where: { match: "all", rules: [{ field: "active", operator: "eq", values: ["true"] }] },
    fields: { active: { type: "boolean", read: (row) => row.active } },
  },
  exclude: ["internal"],
});
const snapshot = preview(
  trial,
  [{ tenantId: "studio", subjectId: "p1", record: { active: true }, events: [] }],
  new Date("2026-11-01T12:00:00Z"),
);
console.log(snapshot.recipients);
```

Exclusions override static inclusions, which override dynamic conditions.
Omit `dynamic` for a static list. Combine a Views group, an authorized
`related` predicate and activity rules with `all` or `any`. Supply synchronous
readers. Use `distinct` for unique issue IDs, `accept` to omit machine
activity and `sequence` for ordered steps. Counts, sums, averages and extrema
use decimal thresholds. Rolling windows exclude the lower bound and include
the evaluation instant. Calendar filters wake at the next local boundary.
Schedule other time-dependent facts with `nextChange`.

Supply enough authorized history for all windows and corrections. Evaluation
selects the latest known revision by source and event ID, then sorts by event
time and a stable source key. Mark incomplete input `truncated`. Dynamic
evaluation refuses it. Each subject defaults to 10,000 events, configurable
up to 100,000, and a definition supports up to 32 activity conditions.
`preview` expects distinct subjects and caps the input at a million.

## Keep a PostgreSQL projection

Apply the exported `migrations` with Stack Kit. Bind `postgresSegments` to a
server-selected tenant, immutable segment revision, transactional executor,
`load` and `enqueue`. Derive the tenant from authenticated context. Load
the record and activity under a consistent, monotonically increasing source
version. Include relationship, consent and profile changes in that version
if they affect membership. Refresh affected subjects inside the transaction
or enqueue their IDs there. Keep network I/O outside the transaction.

- Use `inTransaction(tx).refresh(id, now, "live")` with the scoped executor
  provided by Stack Kit. Save the transition and its durable work together.
  Use the transaction passed to each callback for nested operations.
- Feed `workflowTrigger` a durable key unique to the transition. Entry fires
  once by default. Choose `reentry: "repeat"` for each new generation.
  Recheck `mayRun` against the current generation, fresh facts and current
  permission inside a delayed action. Check [Consent](../consent/README.md)
  again at dispatch. A frozen recipient ID conveys no permission to send.
- Drain `due(now)` in bounded pages even when no records change. Refresh
  due members in order. Retain event history through the oldest outstanding
  boundary. A late refresh checks up to 32 missed boundaries and a
  million event visits for an intervening exit before re-entry. On
  `INCOMPLETE`, supply complete history and refresh at the stored
  `nextCheck` times in order before retrying. Replaying every intermediate transition requires the original
  time-ordered history and record versions.
- For corrections or backfill use `"rebuild"` to avoid live triggers.
  Build a fresh revision in pages of up to 250 with `rebuild`. Verify
  individual rows with `check`, reconcile source IDs and revisions, catch
  up concurrent writes and switch the active revision atomically.
- `freeze(now, expectedSubjects)` refuses overdue projections, mismatched
  counts or more than 100,000 recipients. A count cannot detect a swapped
  ID or an unprocessed source change. Verify the source watermark and exact
  cohort in the same transaction before passing recipients to a
  [Campaigns review](../campaigns/README.md). Preserve the reviewed content
  and audience together.
- On erasure, prevent further refreshes for the subject, remove all its
  tenant-scoped membership rows across revisions and clean up dependent
  snapshots, jobs and retained events under the host's retention policy.

## Repeat the scale fixture

From the built repository root, point `STACK_TEST_DATABASE_URL` to a disposable
PostgreSQL database named `views` on 127.0.0.1. Run
`node libraries/segments/examples/scoped.mjs` for 50,000 contacts and 200,000
events. Set `STACK_LARGE_FIXTURES=1` and pass `--full` for one million contacts
and ten million events. The fixture rolls back temporary tables and checks
authorized cursor pages, segment evaluation on a sample, and a grouped SQL
membership count. Measure ingestion, projection writes and provider speed
separately on your own workload.
