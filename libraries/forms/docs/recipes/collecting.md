# Publish and collect submissions

Publish revisions, submit with idempotency, save and resume drafts, limit responses, capture checkpoints, and amend finalized submissions. Start with the [first 10 minutes](../../README.md#first-10-minutes) if Forms is not set up yet.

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

## Publish and collect

An authorized administrator creates and publishes a definition.

```ts
const forms = service.forTenant(tenantId);
const form = await forms.createForm({
  key: "contact",
  definition: {
    formatVersion: 1,
    fields: [{ id: "message", label: "Message", type: "text", required: true }],
  },
});
const published = await forms.publish({ form });
```

Publishing the same editable reference with the same options returns the existing revision and its current acceptance. Publish an updated editable version to create a new revision. By default, publishing moves the preceding open revision to `closing`, so it accepts work on existing drafts. Set `previousAcceptance: "closed"` to stop those writes too, or `previousAcceptance: "open"` to leave the preceding revision's acceptance as it is. An already closed revision stays closed. Configure other older revisions with `setAcceptance`.

For a policy change that must take effect immediately, use a cutover to close every earlier revision in the same transaction that opens the replacement.

```ts
const replacement = await forms.publish({
  form: edited,
  closeEarlierRevisions: true,
});
```

A cutover waits for submissions already writing under older revisions. Their committed receipts can still replay. Existing drafts can still be read, but new writes against their closed revisions fail with `COLLECTION_CLOSED`. The cutover and the ordinary `previousAcceptance: "closed"` option are different publication requests for retry purposes.

On each request, your application checks whether the actor can perform the operation. Pass a stable, server-verified collector ID, such as an authenticated respondent ID or an opaque ID bound to a verified anonymous session. Never use the same collector ID for unrelated respondents. Resolve the revision when rendering and submit against that exact reference.

```ts
const collector = service.forTenant(tenantId).forCollector(collectorId);
const receipt = await collector.submit({
  form: published.ref,
  intent: "finalize",
  answers: { message: "I'd like to learn more." },
  idempotencyKey: requestId,
});
```

Reuse the same opaque request ID when retrying the same command. An authorized replay returns the original receipt within the configured window, including after a newer write or closure. Use a new request ID for a changed operation. Applications should enforce request body limits before decoding JSON and rate-limit public endpoints.

For browser reload recovery, an authorized collection endpoint can call `collector.getSubmissionReceipt({ form, idempotencyKey })`. It looks up a committed receipt scoped to the tenant, collector, and pinned publication. Lookup returns `{ status: "erased" }` when the write committed and its submission was erased or discarded with `discardDraft()` since. Erasure keeps only the receipt's tenant, collector, key and expiry, so that answer is not scoped to the pinned publication and becomes `null` once the receipt expires. It returns `null` when the receipt is unavailable, for example because it expired. A null result does not establish that the operation failed.

For commands that can be retried after connection loss, pass a fixed `requestExpiresAt` in Unix milliseconds, such as `Date.now() + 5 * 60_000`, as part of the original `submit()` input. Retain the deadline with the command and its idempotency key. PostgreSQL checks the deadline against its receipt clock and requires it to fit within the configured receipt window. A retained receipt can still replay after the deadline. With no receipt after the deadline, Forms rejects the write with `SUBMISSION_WINDOW_EXPIRED` and the outcome remains unknown. Commands that omit the deadline have replay protection for the lifetime of the receipt.

To start a draft, submit with `intent: "save"`. Subsequent requests use `submission: receipt.submission` and optional `changes: { set, clear }`. Omitted answers are preserved. See the [transaction and outbox example](../../README.md#join-a-host-transaction) for rollback and outbox composition.

### Use the browser SDK

Use [`@makerkit/forms-client`](../../packages/client/README.md) to track local answers and draft versions in a custom renderer. It preserves edits made during a save and retries an uncertain write with the original body and idempotency key. Supply a transport that calls your authenticated collection endpoint. An optional preview endpoint computes the active steps and validation for unsaved answers using the server's pinned context.

### Allow one response per collector

Bind a single-response policy when creating a form. The collector ID must come from the identity your application verifies, such as an account or invitation ID.

```ts
import { createForms, createSingleResponsePolicy } from "@makerkit/forms";

const oneResponse = createSingleResponsePolicy({
  store,
  id: "one-response",
  version: 1,
});
const forms = createForms({ store, receiptSecret, policies: [oneResponse] }).forTenant(tenantId);
const form = await forms.createForm({
  key: "member-survey",
  definition,
  policy: { id: oneResponse.id, version: oneResponse.version },
});
await forms.publish({ form });
```

The policy allows one finalized response chain per collector and form across published revisions. An amendment continues the same chain. A separate finalization returns `ACCEPTANCE_REFUSED` with reason `RESPONSE_ALREADY_FINALIZED`. An idempotent retry of a successful request still returns the original receipt. If every response in the chain is erased, a later finalization can start a new chain.

Pass an optional `accept` callback to the policy factory to run application logic in the same transaction after the limit check. Finalize at `READ COMMITTED`: the policy serializes on a transaction-scoped advisory lock and throws `UNSUPPORTED_TRANSACTION_ISOLATION` under any other isolation level.

### Limit collection to a fixed number of people

For a registration form with 50 places, bind the capacity policy when creating the form.

```ts
import { createCollectorCapacityPolicy, createForms } from "@makerkit/forms";

const capacity = createCollectorCapacityPolicy({
  store,
  id: "registration-capacity",
  version: 1,
  maxCollectors: 50,
});
const forms = createForms({ store, receiptSecret, policies: [capacity] }).forTenant(tenantId);
const form = await forms.createForm({ key: "event", definition, policy: capacity });
await forms.publish({ form });
```

Only finalized responses use capacity. Each verified collector occupies one place across all published revisions, including when they submit multiple responses or amendments. Compose with the single-response policy through `accept` to allow only one response chain per person. Erasing all of a collector's finalized responses makes their place available again. The next collector at capacity receives `ACCEPTANCE_REFUSED` with reason `COLLECTION_CAPACITY_REACHED`.

Use the same capacity policy and limit on every revision that can finalize a new response. Earlier revisions with a different policy can keep accepting their own drafts until you close them. The PostgreSQL adapter keeps per-collector finalized response counts and up to 64 occupancy counters per form. Finalization and erasure update the relevant counters in the same transaction. Capacity checks sum the counters at `READ COMMITTED` while holding the per-form admission lock. Keep the optional acceptance callback short. Use a separate inventory system for item quantities or reservations that must survive data erasure.

### Save, resume, and finalize a draft

This example assumes the published definition declares `workEmail` and `teamSize`. On each request, resolve the collector from your authenticated account or verified respondent session. Give each command its own stable request ID.

```ts
const draft = await collector.submit({
  form: published.ref,
  intent: "save",
  answers: { workEmail: "sam@example.com" },
  idempotencyKey: startRequestId,
});
```

On resume, fetch one view containing the submission, its pinned publication, progress, and any client-exposed hidden fields. Render from that view and carry its submission reference into the next write.

```ts
const view = await collector.getSubmissionView(draft.submission.id);
if (!view || view.submission.status !== "draft") throw new Error("Draft unavailable");

const { submission, publication, progress, hiddenFields } = view;
const definition = publication.definition;
const nextStep = progress.steps.find((step) => !step.complete);
```

Answers and progress use the same submission version. The view uses pinned context to evaluate progress and exposes only the hidden values declared for the client. The collector must still handle concurrent writes through the usual version check.

Finalization can include the last edit. Carry the version shown to the respondent into this call so two tabs cannot silently overwrite each other.

```ts
import { FormsError } from "@makerkit/forms";
import type { DraftRef } from "@makerkit/forms";

async function finalizeDraft(submission: DraftRef, finishRequestId: string) {
  try {
    const receipt = await collector.submit({
      submission,
      intent: "finalize",
      changes: { set: { teamSize: 12 } },
      idempotencyKey: finishRequestId,
    });

    return { status: 200, outcomeId: receipt.outcomeId };
  } catch (error) {
    if (error instanceof FormsError && error.code === "INVALID_ANSWERS") {
      return { status: 422, issues: error.issues };
    }

    if (error instanceof FormsError && error.code === "STALE_REVISION") {
      return { status: 409, reload: true };
    }

    throw error;
  }
}
```

### Find a respondent's saved drafts and responses

If your app knows the verified collector identity but has lost the submission ID, list that collector's submissions for the form. The most recently saved draft appears first. After migration, collector lists omit the superseded source even when its successor has been finalized. A direct read by ID still returns the source with `superseded: true` until it is erased.

```ts
const collector = forms.forCollector(verifiedCollectorId);
const history = await collector.listSubmissions({ formId, status: "draft", limit: 1 });
const latest = history.items[0];
const view = latest ? await collector.getSubmissionView(latest.ref.id) : null;
```

Omit `status` for drafts and finalized responses. Each item contains the submission reference, publication revision, status, creation time, and last-save time. Pass `nextCursor` back with the same form and status to fetch another page. A cursor is signed for the tenant, collector, form, and status. This is a live list, so a new save can move an item to an earlier page.

### Discard a draft

Call `discardDraft()` with the reference from the respondent's current draft. Bind the collector to the identity verified by your application.

```ts
const { discarded } = await collector.discardDraft(draftRef);
```

Forms checks the version and status while holding the same row lock used by finalization. An outdated reference returns `STALE_REVISION`. A matching reference to a finalized response returns `SUBMISSION_FINALIZED`. A missing draft returns `discarded: false`, including on a retry after successful discard. Respondents can discard a draft after its publication closes.

Discard removes the saved answers and checkpoints. Existing submit keys retain their replay protection until they expire, so resending the original create request cannot restore the draft during that window. Use the transaction-bound collector when the application also needs to remove a resume token or enqueue cleanup.

### Preview unsaved answers before advancing

Use `previewProgress()` in an authorized collector endpoint to validate proposed edits against the pinned definition and server context. For an existing draft, send its current reference and the same `changes` you would pass to `submit()`.

```ts
const proposed = {
  submission: draftRef,
  changes: { set: { workEmail: "sam@example.com" } },
};
const preview = await collector.previewProgress(proposed);
const contact = preview.steps.find((step) => step.id === "contact");
const readyToAdvance = preview.canSave && contact?.complete === true;
const fieldIssues = contact?.issues ?? [];
```

Use `canSave` for autosave and `draftIssues` to display the errors that would block a regular draft save. An unanswered required question or a failed cross-field check can make a step incomplete while the draft remains saveable. Each active step reports its own issues, including nested row paths. Use `complete` and the top-level `issues` to check whether the answers are ready for finalization. Malformed commands and unavailable drafts still return Forms errors.

Before creating a draft, call `previewProgress({ form: publishedRef, answers }, { context })` with the authorized published reference and any server-supplied context. Code-authored forms can check either payload with `PreviewProgressRequestFor<typeof definition>`.

Preview only reads persisted state. It uses no idempotency key and creates no submission, receipt, or checkpoint. Acceptance policies and attachment verification run during submit. Other requests can still change the draft or close collection before the write. Submit with the original draft reference so the normal concurrency check can catch that change.

### Bind external confirmation to final answers

For a review screen, checkout, or document-signing flow, call `previewFinalization({ submission })` for the saved draft. It returns the normalized active answers, the publication and draft references, and a token. It includes calculated values and omits skipped answers, private scores, and outcomes. An incomplete or invalid candidate returns the same field issues as finalization.

```ts
const preview = await collector.previewFinalization({ submission: draftRef });
const externalId = await createExternalReview({
  revisionId: preview.form.revisionId,
  answers: preview.answers,
});
await savePendingConfirmation({ externalId, draft: preview.submission, token: preview.token });

// Run in the server handler after verifying the provider event.
const confirmation = await loadConfirmedReview(externalId);
const receipt = await collector.submit({
  intent: "finalize",
  submission: confirmation.draft,
  expectedPreviewToken: confirmation.token,
  idempotencyKey: confirmation.requestKey,
});
```

Store the token with the confirmation on the server and reuse it verbatim on retries. The token binds this tenant, collector, publication, draft version, and canonical active answers. If the draft version has changed, Forms reports `STALE_REVISION`. A change that produces different final answers at the same draft version reports `PREVIEW_MISMATCH`. You can pass proposed `changes` to the preview and finalization when the confirmation covers those edits.

The preview performs no writes and validates form rules. Finalization still verifies attachments, lookups, and acceptance policies. Authenticate the provider's confirmation separately. Keep the corresponding verification key available through your confirmation window when rotating receipt secrets. The [paid registration example](../reference-workflows.md#paid-registration) stores the token with the checkout and reuses it for completion.

### Capture a partial submission at a checkpoint

Set `checkpoint: true` on a version 2 step. In this example, reaching the contact step lets the sales team follow up while a respondent continues qualifying their request.

```ts
import type { FlowDefinition } from "@makerkit/forms";

const leadIntake = {
  formatVersion: 2,
  steps: [
    {
      id: "contact",
      checkpoint: true,
      fields: [{ id: "email", type: "email", label: "Work email", required: true }],
    },
    {
      id: "qualification",
      fields: [{ id: "budget", type: "number", label: "Budget", required: true }],
    },
  ],
} satisfies FlowDefinition;
```

Publish the definition, then save with `checkpointStepId`. Use the same option when saving an existing draft by passing its current submission reference and any answer changes.

A browser renderer can call `session.captureCheckpoint("contact")` to capture the step using the session's retry and event lifecycle. See the [browser SDK checkpoint example](../../packages/client/README.md#capture-a-lead-and-keep-collecting-answers).

```ts
const receipt = await collector.submit({
  form: published.ref,
  intent: "save",
  checkpointStepId: "contact",
  answers: { email: "alex@example.com" },
  idempotencyKey: requestId,
});

// In an authorized reviewer endpoint.
const capture = await forms.getCheckpointForReview(receipt.submission.id, "contact");
const inbox = await forms.listSubmissionsForReview({
  formId: published.ref.id,
  checkpointStepId: "contact",
  status: "draft",
});
```

The checkpoint captures normalized active answers through that step, its route prefix, the draft version, and the pinned revision. Earlier active steps and the target step must be complete. Later required answers can be collected afterward. Ordinary draft validation still applies to any answers supplied for later steps. Later edits and finalization leave the capture intact. A retry with the same key returns the original receipt. A different request cannot recapture that step on the same submission.

Filter by `checkpointStepId` in reviewer lists and exports to find submissions that reached the milestone. Those exports contain the current submission answers. Use the checkpoint read for the original capture. Erasing the submission removes its checkpoints. Keep resume credentials and follow-up delivery in the host app. To enqueue follow-up atomically, use the [transaction pattern](../../README.md#join-a-host-transaction) with a draft receipt that has a checkpoint ID.

### Amend a finalized submission

Use `amendsSubmissionId` when the application authorizes a respondent to replace a finalized set of answers. Send a complete set of answers for the new publication. The original stays readable against its own revision.

```ts
const amendment = await collector.submit({
  form: latestPublication.ref,
  intent: "finalize",
  amendsSubmissionId: originalSubmissionId,
  answers: correctedAnswers,
  idempotencyKey: amendmentRequestId,
});

// In an authorized reviewer endpoint.
const lineage = await forms.getSubmissionLineageForReview(amendment.submission.id);
const previous = lineage?.previousSubmissionId
  ? await forms.getSubmissionForReview(lineage.previousSubmissionId)
  : null;
```

Both submissions belong to the same tenant, form, and collector. Each finalized submission can have one direct successor. Amend the latest submission to extend the chain. The link, new submission, acceptance policy writes, and receipt commit together. For amendments, the acceptance policy also receives `previousSubmission`, which it can use to enforce application-specific changes. A competing successor fails with `SUBMISSION_ALREADY_AMENDED`. Erasing either endpoint removes the link and leaves surviving submissions intact.

To save a correction as a draft, use `intent: "save"` and include `amendsSubmissionId` on its first request. Subsequent saves and finalization use the draft reference. The predecessor and publication are pinned on the draft. Finalization verifies that the predecessor is still available and establishes the immutable link. A competing finalized correction is refused. An erased predecessor leaves the pending draft readable and prevents further writes.
