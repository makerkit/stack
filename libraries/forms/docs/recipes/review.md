# Review, export, and erase submissions

List and filter submissions for review, measure a revision's funnel, export responses, and erase submissions and receipts. Start with the [first 10 minutes](../../README.md#first-10-minutes) if Forms is not set up yet.

The examples use these values from your application. Each example that creates one of them, such as `store`, `forms` or `collector`, shows where it comes from.

<!-- snippet:preamble -->

```ts
import type * as Forms from "@makerkit/forms";
import type * as Core from "@makerkit/forms-core";
import type { FormSession } from "@makerkit/forms-client";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];
type Service = Forms.FormsService<Tx>;
type TenantForms = Forms.FormsClient<Tx>;

declare const db: NodePgDatabase;
declare const env: { FORMS_RECEIPT_SECRET: string };
declare const store: Forms.FormsStore<Tx>;
declare const service: Service;
declare const forms: TenantForms;
declare const collector: Forms.FormsCollectorClient;
declare const session: FormSession;
declare const receiptSecret: string, newSecret: string, oldSecret: string;
declare const tenantId: string, collectorId: string, verifiedCollectorId: string;
declare const formId: string, submissionId: string, originalSubmissionId: string;
declare const requestId: string, startRequestId: string, amendmentRequestId: string;
declare const guestId: string, firstGuestId: string, secondGuestId: string;
declare const travelerId: string, destinationId: string;
declare const definition: Forms.FlowDefinition, publishedDefinition: Forms.Definition;
declare const published: Forms.PublishedForm, latestPublication: Forms.PublishedForm;
declare const editable: Forms.EditableForm, edited: Forms.EditableRef;
declare const earlierRevision: Forms.RevisionSummary;
declare const draft: Forms.Receipt, draftRef: Forms.DraftRef;
declare const startRequest: Forms.SubmitRequest, correctedAnswers: Forms.Answers;
declare const account: { isBusiness: boolean }, verifiedContext: Forms.ContextValues;
declare const editorState: Forms.Definition;
declare const signal: AbortSignal, destination: { write(chunk: string): Promise<void> };
declare const draftCutoff: Date, cutoff: Date;
declare const vendorCatalog: {
  findSelectableForShare(
    tx: Tx,
    input: { tenantId: string; collectorId: string; source: Forms.LookupSource; id: string },
  ): Promise<{ id: string } | null>;
};
declare function claimReadyUploads(tx: Tx, input: object): Promise<void>;
declare function createExternalReview(input: object): Promise<string>;
declare function savePendingConfirmation(input: object): Promise<void>;
declare function loadConfirmedReview(
  externalId: string,
): Promise<{ draft: Forms.DraftRef; token: string; requestKey: string }>;
declare function handleInvalidLink(issues: readonly Core.Issue[]): Response;
declare function setEditorState(definition: Forms.Definition): void;
declare function highlightEditorControl(path: readonly string[], message: string): void;
declare function highlightReferences(dependencies: readonly Forms.DefinitionDependency[]): void;
declare function showEditorIssues(issues: readonly Core.Issue[]): void;
declare function showUpdatedControls(paths: readonly (readonly string[])[]): void;
declare function renderRevisionChange(change: Forms.DefinitionChange): void;
declare function selectStep(stepId: string): void;
declare function writeResponseChunk(chunk: string): Promise<void>;
declare function writeDefinitionChunk(chunk: string): Promise<void>;
declare function scheduleNextErasureBatch(collectorId: string): Promise<void>;
declare function scheduleNextRetentionBatch(): Promise<void>;
```

## List submissions for review

After authorizing a reviewer for the tenant and form, call `forms.listSubmissionsForReview({ formId, status, limit, cursor })`. The optional status is `draft` or `finalized`. Pages default to 25 items and allow up to 100. Pass `nextCursor` into the next request with the same form and status filters.

Filter by revision, outcome, or creation time with `revisionId`, `outcomeId`, `createdFrom` (inclusive), and `createdBefore` (exclusive). Pass up to five `answers` clauses to combine them with AND. Each uses `{ fieldId, op, value }`. Use `equals` for exact stored scalar values, `contains` for a case-insensitive literal substring of a text value, and `includes` for an option or lookup ID in a multi-choice or multi-lookup answer. Pass top-level field IDs in `answers`. Use `repeatAnswers` for fields inside repeat items. Use a revision filter when field IDs have different meanings across versions. Keep the same filters when paging. Substring and JSON conditions may need workload-specific indexes for large response sets.

For the lead qualifier, show finalized responses for a single revision and outcome. Use the returned cursor if the first page has a successor.

```ts
import type { SubmissionFilters } from "@makerkit/forms";

const filters = {
  formId: published.ref.id,
  revisionId: published.ref.revisionId,
  status: "finalized",
  outcomeId: "qualified",
  answers: [{ fieldId: "workEmail", op: "contains", value: "@example.com" }],
} satisfies SubmissionFilters;

const page = await forms.listSubmissionsForReview({ ...filters, limit: 25 });
const nextPage = page.nextCursor
  ? await forms.listSubmissionsForReview({ ...filters, limit: 25, cursor: page.nextCursor })
  : null;
```

Each row contains its ID, pinned revision, status, creation timestamp, and outcome ID when present. Fetch answers and private scores separately through `getSubmissionForReview`. Lists are ordered by creation time and ID, newest first. They reflect live data, so changing a draft's status can move it into or out of a filtered list.

### Filter answers within a repeat group

Use `repeatAnswers` when several predicates must match the same item. This example finds finalized submissions where a traveler on the outbound trip needs assistance and is traveling to Tokyo.

```ts
import type { SubmissionFilters } from "@makerkit/forms";

const selection = {
  formId,
  status: "finalized",
  repeatAnswers: [
    {
      path: [{ groupId: "trips", itemId: "outbound" }, { groupId: "travelers" }],
      answers: [
        { fieldId: "assistance", op: "equals", value: true },
        { fieldId: "destination", op: "contains", value: "Tokyo" },
      ],
    },
  ],
} satisfies SubmissionFilters;

const matching = await forms.listSubmissionsForReview({ ...selection, limit: 25 });
```

Each path segment selects a repeat group and can constrain a stable item ID. Omit the item ID to search all items in that group. The predicates in a clause must all match one item at the end of its path. Separate clauses can match different items. The limit of five answer predicates applies across top-level and repeat filters together. Pass the same selection to the export API to download the matching submissions.

Filters operate on stored values. Drafts can still contain answers from inactive branches, while finalized submissions contain active answers. When a group is absent or was stored as a scalar in another revision, that path yields no match.

### Filter by amount, date, or local time

Use `lt`, `lte`, `gt`, or `gte` and specify the value type. The same predicates work for top-level answers and repeat items.

```ts
import type { SubmissionFilters } from "@makerkit/forms";

const selection = {
  formId,
  revisionId: published.ref.revisionId,
  status: "finalized",
  answers: [
    { fieldId: "notional", op: "gte", valueType: "decimal", value: "9007199254740993.10" },
    { fieldId: "settlement", op: "lt", valueType: "date", value: "2027-01-01" },
    { fieldId: "arrivalTime", op: "gte", valueType: "time", value: "09:00" },
  ],
} satisfies SubmissionFilters;

const matching = await forms.listSubmissionsForReview(selection);
```

Use a JSON number for `number`, an exact string for `decimal`, a Gregorian `YYYY-MM-DD` string for `date`, or a local `HH:mm` string for `time`. PostgreSQL compares decimal values exactly and validates the shape of stored values before comparing. Earlier text answers can match if they have a compatible format, so scope the query to a revision when a field has changed meaning.

### Measure a revision's submission funnel

Use the reviewer API to count submissions created against a published revision. This example measures the drafts, completions, captured checkpoints, and outcomes for a January cohort.

```ts
const funnel = await forms.getSubmissionFunnelForReview({
  form: published.ref,
  createdFrom: "2026-01-01T00:00:00.000Z",
  createdBefore: "2026-02-01T00:00:00.000Z",
});

const completionRate = funnel?.started ? funnel.finalized / funnel.started : null;
const contact = funnel?.checkpoints.find((checkpoint) => checkpoint.stepId === "contact");
```

The creation window includes `createdFrom` and excludes `createdBefore`. A submission created in the window can count as finalized even if it completed later. A direct finalization counts as one start and one completion. Retries leave the counts unchanged, and erasure removes the submission from the cohort. Checkpoint and outcome buckets with no records are omitted. A finalized submission without a named outcome appears in the `outcomeId: null` bucket.

The funnel uses persisted submissions. Log browser views and visits in your application if you need view-to-submit conversion or abandonment by page.

## Export responses

Call `forms.exportSubmissionsForReview(filters, target)` from an authorized endpoint or background job. It accepts the reviewer filters and streams a CSV or newline-delimited JSON export in pages from a single read-only PostgreSQL snapshot. Omit the status filter to export both drafts and finalized responses.

```ts
const result = await forms.exportSubmissionsForReview(
  { formId, status: "finalized" },
  { format: "ndjson", signal, write: (chunk) => destination.write(chunk) },
);
```

The exporter awaits `write` for each row. PostgreSQL fetches up to `batchSize` rows (25 by default) within an estimated two-MiB budget for projected data. Set `maxBatchBytes` to tune that budget. A single larger row gets its own page. Each row carries its own revision ID. CSV stores the answer map in a JSON cell, preserving IDs, nested answers, and exact decimal strings when fields change across revisions. Only enable `includeContext` or `includePrivateScores` after authorizing those data separately.

Pass `writeRevision` to stream a definition manifest alongside the response file. This is useful when a form changed field labels or choice options during collection.

```ts
await forms.exportSubmissionsForReview(
  { formId, status: "finalized" },
  {
    format: "ndjson",
    write: writeResponseChunk,
    writeRevision: (entry) => writeDefinitionChunk(JSON.stringify(entry) + "\n"),
  },
);
```

Each manifest entry contains `form` and its pinned respondent `definition`. Join on `form.revisionId` to interpret a response. Forms awaits the callback once per matching revision before writing the first row that references it. Both streams use the same snapshot. The manifest includes labels, choice options, and outcome definitions. Private scoring rules and server-only defaults are omitted. The response file format stays the same for both CSV and NDJSON.

### Export selected answers

Pass an `answerPaths` allowlist from the application's reviewer policy. A string selects a top-level answer. An array lists the group IDs followed by the field ID.

```ts
await forms.exportSubmissionsForReview(
  {
    formId,
    status: "finalized",
    answerPaths: ["amount", ["orders", "deliveries", "city"]],
  },
  { format: "csv", write: writeResponseChunk },
);
```

Select leaf answers explicitly. Nested output keeps the stable row IDs and order for rows with selected values. A terminal path to a repeat group never expands that group's rows. Use `answerPaths: []` to export metadata with empty answer objects. A selected custom field exports its entire tagged value. Across revisions, the same path selects the same IDs. Apply a revision filter if that path has changed meaning.

The allowlist controls response answers. Filters still match against the stored answers, and the optional definition manifest still describes each matching revision. Context and private scores have their own export flags.

Use a server-side job for large exports and publish the result only after the method succeeds. The snapshot holds a database connection until the export finishes and may include responses erased after the snapshot began. Apply your retention policy to the exported artifact.

## Erase submissions

Use `eraseAbandonedDrafts({ lastSavedBefore, formId?, limit? })` for draft inactivity retention. It erases only drafts saved strictly before the cutoff. A committed save refreshes activity. Reads, previews, and idempotent replays leave it unchanged.

```ts
const abandoned = await forms.eraseAbandonedDrafts({
  lastSavedBefore: draftCutoff.toISOString(),
  limit: 100,
});
```

The job skips locked drafts so it can run alongside saves and finalization. Schedule another run even if the current batch returns zero. The application controls the cutoff and authorizes tenant access. Custom stores must implement the draft retention operation before enabling it.

Use `forms.eraseSubmission(id)` after authorizing erasure for the current tenant. Use `eraseSubmissionBatch({ formId, createdBefore, limit })` for retention jobs, or `eraseSubmissionBatch({ all: true, limit })` for explicit tenant offboarding. A batch erases up to 100 unlocked submissions and returns `{ erased, hasMore }`. Schedule a later batch when `hasMore` is true, including when `erased` is zero because the matching rows are locked. For tenant offboarding, disable new requests in the host and wait for active writes to finish before starting cleanup.

For a respondent erasure request, use `eraseCollectorSubmissions({ collectorId, limit })` to erase that collector's drafts and finalized submissions across the tenant's forms. Pass `formId` when the request covers one form. Resolve the collector from your authorized identity mapping and stop new writes for that identity before draining. Include every collector ID associated with the person.

```ts
const batch = await forms.eraseCollectorSubmissions({ collectorId, limit: 100 });
if (batch.hasMore) await scheduleNextErasureBatch(collectorId);
```

The PostgreSQL adapter skips rows locked by another transaction. It reports whether committed rows still match, so a batch with `erased: 0, hasMore: true` should be retried. Remove application files and downstream copies through your own retention workflow.

Erasure removes answers and scores. An unexpired idempotency record retains the tenant ID, collector ID, opaque request key, and expiry only. A retry that would recreate the erased submission fails with `SUBMISSION_ERASED` within that window. Requests against an erased draft ID return `NOT_FOUND`. Run `forms.deleteExpiredReceipts({ limit })` from your retention job. It removes expired keys and tombstones for that tenant, with a default batch size of 100 and a maximum of 1,000. Concurrent workers skip locked rows, so an empty batch can leave work for a later run. Delete downstream copies separately.

An authorized retention job can run bounded batches per tenant. Compute `cutoff` from the applicable retention policy and pass it as an ISO UTC timestamp with milliseconds.

```ts
const result = await forms.eraseSubmissionBatch({
  formId,
  createdBefore: cutoff.toISOString(),
  limit: 100,
});

const expired = await forms.deleteExpiredReceipts({ limit: 500 });
if (result.hasMore) await scheduleNextRetentionBatch();
console.log({ submissionsErased: result.erased, receiptsDeleted: expired.deleted });
```

The version 1 installation includes erasure and receipt tombstones. Existing pre-release databases require a separate data migration or a fresh database before enabling erasure.

See the [reference workflow acceptance tests](../reference-workflows.md) for a branching lead qualifier, vendor onboarding with approvals, and a structured-product term sheet.

## Project and order reviewer rows

Authorize the caller for the selected answers and the sort and filter fields. `tenant.querySubmissionsForReview` accepts the existing reviewer filters plus up to 25 `answerPaths`, a limit and an order. The default answer selection is empty. For example, use `order: { by: { fieldId: "amount", valueType: "decimal" }, direction: "desc" }`. Supported types are number, decimal, text, date and time. You can also order by `"createdAt"` or `"finalizedAt"`. Filter by revision when a field's meaning changes. The database orders by the stored value type and puts missing and incompatible values last. Text ordering uses PostgreSQL's C collation.

Continue with the same filters, paths and order and the returned cursor. It identifies a versioned anchor without including the answer. If the anchor changed or was erased, restart on `STALE_REVISION`. Review pages are live. Use the export API for a consistent snapshot.

`answers` applies every specified predicate. Combine this with `anyAnswers` to require at least one alternative. Up to five answer predicates in total are supported across both groups and repeat filters. `finalizedFrom` is inclusive and `finalizedBefore` is exclusive.

`tenant.aggregateSubmissionsForReview({ formId, measure: { fieldId: "amount", valueType: "decimal" } })` returns counts and a numeric summary for the same filters. Use `status: "finalized"` to exclude drafts. Numeric summaries use PostgreSQL numeric arithmetic and return strings. The timing denominator is `timed`. Historical rows with no recorded finalization time count toward finalized totals and stay out of completion-time averages.

## Flat CSV

Use `format: "flat_csv"` with explicit `answerPaths`. The main writer gets submission metadata and one column per selected top-level field. For nested paths supply `writeRepeat(groupPath, chunk)`. Maintain one separate stream per group path. Each child row carries submission and revision IDs, followed by stable item IDs and one-based positions for its ancestors and itself. Every stream has a header. All share the same snapshot, cancellation signal and backpressure.

Flat CSV quotes cells, prefixes formula-like respondent strings with an apostrophe and emits lists and structured custom values as JSON. It excludes trusted context and private scores. Use NDJSON for a lossless machine-readable export.

For normalized scalar custom answers, specify `customValue: true` on a filter,
answer sort or measure to read the stored envelope's value. This explicitly
targets scalar values across revisions, including older custom fields. Scope
the query to a revision when semantics vary. Selecting a column preserves its
envelope in JSON. Flat CSV writes the normalized scalar and protects
formula-like text. Object values remain JSON.
