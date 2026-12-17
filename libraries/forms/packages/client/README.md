# Makerkit Forms client

`@makerkit/forms-client` is the headless browser SDK for [Makerkit Forms](../../README.md). A form session holds one respondent's answers in memory, previews, saves and finalizes them through your own endpoints, and keeps an interrupted write retryable under its original idempotency key. Helpers add autosave, step projection, lookup search, repeat-row edits, conflict resolution for stale drafts, and field-name mapping for React Hook Form or TanStack Form. The package renders nothing and depends on no framework.

[Collect one question at a time](../../docs/recipes/conversational.md) covers survey questions, navigation, answer recall, translation, prefill and question events.

Use it to build a custom renderer for a published form. Publishing, authorization and the endpoints the session calls belong to your server: see the [first 10 minutes](../../README.md#first-10-minutes) and [Publish and collect submissions](../../docs/recipes/collecting.md).

## Install

```sh
pnpm add @makerkit/forms-client
```

The client imports `@makerkit/forms` for types only, plus `FormsError` from `@makerkit/forms/errors`, which carries no service code. The examples also import types from `@makerkit/forms`. Add it as a dependency of the package that holds your renderer if it is not one already.

## Start a session

<!-- snippet:lib dom -->

The examples use the publication and views your server routes return, your renderer's callbacks, and the `session` and `transport` that the first example creates.

<!-- snippet:preamble -->

```ts
import type {
  Answers,
  EditableForm,
  EditableRef,
  ErasedReceipt,
  FinalizationPreview,
  FlowDefinition,
  FormsCollectorClient,
  Issue,
  LookupField,
  PublishedForm,
  Receipt,
  Submission,
  SubmissionReceiptLookup,
  SubmissionView,
} from "@makerkit/forms";
import type {
  DraftConflict,
  DraftFieldConflict,
  DraftRebaseResolutions,
  FormSession,
  FormTransport,
  RebaseChoice,
} from "@makerkit/forms-client";
import type { AuthoringCandidate } from "@makerkit/forms-client/authoring";

declare const session: FormSession, transport: FormTransport;
declare const publication: PublishedForm, latestPublication: PublishedForm;
declare const resumedView: SubmissionView;
declare const form: EditableForm;
declare const definition: FlowDefinition;
declare const field: LookupField, input: HTMLInputElement;
declare const activeStepId: string, teamRowId: string, otherMemberRowIds: readonly string[];
declare const recoveryKey: string, csrfToken: string;
declare const prefilledAnswers: Answers, currentAnswers: Answers;
declare const originalSubmission: Submission;
declare const problem: { issues?: readonly Issue[] };
declare const analytics: { track(name: string, properties: object): void };
declare function render(view: unknown): void;
declare function showRetryButton(retry: () => void): void;
declare function showConfirmation(submissionId: string): void;
declare function showProblems(code: string, messages: readonly string[]): void;
declare function showReadOnlyNotice(): void;
declare function showUnresolvedWrite(reference: SubmissionReceiptLookup): void;
declare function reportReconcileFailure(reason: string): void;
declare function rememberDraft(submissionId: string): void;
declare function advanceToQualification(): void;
declare function showSuggestions(options: readonly { id: string; label: string }[]): void;
declare function showSearchError(): void;
declare function showEditorIssues(issues: readonly Issue[]): void;
declare function confirmReview(answers: Answers): Promise<boolean>;
// Calls to your own authorized server routes.
declare function authorizeCollector(request: Request): Promise<FormsCollectorClient | null>;
declare function loadAuthorizedDraft(submissionId: string): Promise<SubmissionView>;
declare function loadFinalizationPreview(submissionId: string): Promise<FinalizationPreview>;
declare function lookUpReceipt(
  reference: SubmissionReceiptLookup,
): Promise<Receipt | ErasedReceipt | null>;
declare function saveDefinition(candidate: AuthoringCandidate): Promise<EditableRef>;
declare function chooseFieldResolutions(
  fields: readonly DraftFieldConflict[],
): Promise<DraftRebaseResolutions>;
declare function chooseConflictResolutions(
  conflicts: readonly DraftConflict[],
): Promise<{ conflict: DraftConflict; choice: RebaseChoice }[]>;
declare function isRegisteredName(name: string): name is "email" | "contacts" | "root.server";
declare function setError(name: string, error: { type: string; message: string }): void;
```

Create a transport and a session for a published form, subscribe your renderer, and write through the session.

```ts
import { createFetchFormTransport, createFormSession, formatIssue } from "@makerkit/forms-client";

const transport = createFetchFormTransport({
  submitUrl: "/api/intake/submit",
  previewUrl: "/api/intake/preview",
});

const session = createFormSession({ initial: { form: publication.ref }, transport });
const unsubscribe = session.subscribe(() => render(session.getSnapshot()));

session.setAnswer("email", "alex@example.test");
await session.preview();
await session.save();

const outcome = await session.finalize();
if (outcome.kind === "committed") showConfirmation(outcome.receipt.submission.id);
if (outcome.kind === "rejected") {
  const issues = outcome.problem.issues ?? [];
  showProblems(
    outcome.problem.code,
    issues.map((issue) => formatIssue(issue)),
  );
}
if (outcome.kind === "uncertain") showRetryButton(() => session.retry());

// Call when the renderer is disposed.
unsubscribe();
```

`setAnswer(fieldId, value)` and `clearAnswer(fieldId)` edit top-level answers. Rows of a repeat group are edited with [`editRepeat()`](#edit-repeat-rows) and [`setAnswerAt()`](#resolve-indexed-field-names). `formatIssue(issue)` words an issue for people, in English unless you pass your own messages as the second argument.

`createFormSession()` takes these options:

| Option                  | Default               | Purpose                                                                                                                                                                                                              |
| ----------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initial`               | required              | `{ form, answers?, amendsSubmissionId? }` starts a response against a published reference. `{ submission }` resumes a draft.                                                                                         |
| `transport`             | required              | Sends the commands. See [Serve the endpoints](#serve-the-endpoints).                                                                                                                                                 |
| `publication`           | none                  | The pinned publication, `{ ref, definition }`. It types `setAnswer` for a form defined in code and merges `multi_lookup` selections on rebase. It must match the session's form and revision, or the factory throws. |
| `retryWindowMs`         | `300_000`             | How far ahead each command's `requestExpiresAt` is set. See [Timeouts and the retry window](#timeouts-and-the-retry-window).                                                                                         |
| `requestId`             | `crypto.randomUUID()` | Returns the idempotency key of each new command.                                                                                                                                                                     |
| `persistWriteReference` | none                  | Stores a reference to each write before it is sent. See [Recover a committed write after reloading](#recover-a-committed-write-after-reloading).                                                                     |
| `onSubscriberError`     | none                  | Receives exceptions and rejected promises from `subscribe()` listeners.                                                                                                                                              |

### Resume a draft

Pass the `submission` from your server's authorized `collector.getSubmissionView()` call. The view also holds the pinned publication.

```ts
import { createFormSession } from "@makerkit/forms-client";

const resumed = createFormSession({
  initial: { submission: resumedView.submission },
  transport,
  publication: resumedView.publication,
});
```

A session started from a finalized submission has status `finalized` and accepts no edits or writes.

### Type answers from a form defined in code

When the form is defined in code with `defineForm`, pass it as `publication.definition`. `setAnswer` and `clearAnswer` then accept only that form's field IDs and each field's value type.

```ts
import { createFormSession } from "@makerkit/forms-client";
import { defineForm } from "@makerkit/forms-core";

// Keep the definition in a module the server and the renderer both import.
const contact = defineForm({
  formatVersion: 1,
  fields: [
    { id: "email", label: "Work email", type: "email", required: true },
    { id: "seats", label: "Seats", type: "number" },
  ],
});

const typed = createFormSession({
  initial: { form: publication.ref },
  transport,
  publication: { ref: publication.ref, definition: contact },
});

typed.setAnswer("email", "alex@example.test");
typed.setAnswer("seats", 12);
typed.clearAnswer("seats");
// typed.setAnswer("seat", 12) and typed.setAnswer("seats", "12") fail to compile.
```

The types only narrow what compiles. The session does not validate answers at runtime; the server does on preview and on each write.

## Serve the endpoints

`createFetchFormTransport()` sends each command as JSON using POST. Let the endpoint resolve tenant, collector, and trusted context.

| Option       | Default            | Purpose                                                                                                                                         |
| ------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `submitUrl`  | required           | Receives save, checkpoint and finalize commands (`SubmitRequest`).                                                                              |
| `previewUrl` | none               | Receives preview commands (`PreviewProgressRequest`). Without it, `session.preview()` returns `{ kind: "unavailable", reason: "unsupported" }`. |
| `timeoutMs`  | `30_000`           | Deadline of each attempt, including reading the response body.                                                                                  |
| `fetch`      | `globalThis.fetch` | Your own `fetch`, for example to add your application's CSRF token.                                                                             |

The transport reads each response by its status:

| Response                                                                                            | Result                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2xx with `{ kind: "committed", receipt }` for a submit, `{ kind: "ready", progress }` for a preview | Success.                                                                                                                                                                              |
| 4xx with `{ kind: "rejected", problem: { code, issues } }`                                          | A refusal with that problem.                                                                                                                                                          |
| 4xx with no recognized problem                                                                      | A refusal whose code comes from the status: 401 `UNAUTHENTICATED`, 405 `METHOD_NOT_ALLOWED`, 413 `PAYLOAD_TOO_LARGE`, 415 `UNSUPPORTED_MEDIA_TYPE`, any other 4xx `REQUEST_REJECTED`. |
| Network failure, redirect, timeout, 5xx, or a malformed 2xx                                         | An [uncertain write](#recover-an-uncertain-write), or `{ kind: "unavailable", reason: "transport" }` for a preview.                                                                   |

`createSubmitHandler` from `@makerkit/forms/http` serves the submit endpoint in this shape. The [first 10 minutes](../../README.md#first-10-minutes) mount it. The preview endpoint is yours to write, as [Preview the current steps](#preview-the-current-steps) shows.

```ts
import { createFetchFormTransport } from "@makerkit/forms-client";

const transport = createFetchFormTransport({
  submitUrl: "/api/intake/submit",
  previewUrl: "/api/intake/preview",
  timeoutMs: 15_000,
  fetch(input, init) {
    const headers = new Headers(init?.headers);
    headers.set("X-CSRF-Token", csrfToken);
    return fetch(input, { ...init, headers });
  },
});
```

Implement `FormTransport` directly for a different wire protocol. Return `rejected` only when the server definitively declined the command, and throw when the outcome is unknown. [Testing](#testing) shows a transport written by hand.

## Read session state

Use `getSnapshot()` to render local answers, write status, and structured server issues. It returns the same frozen object until the session changes. `subscribe()` listeners run in a microtask after a change, so several edits in a row notify once.

| Field        | Holds                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| `form`       | The pinned published reference.                                                                       |
| `submission` | The draft reference (`id` and `version`), or `null` before the first committed save.                  |
| `answers`    | The local answers, including edits that are not saved yet.                                            |
| `status`     | One of the values below.                                                                              |
| `dirty`      | `true` while local changes still need saving.                                                         |
| `problem`    | The refusal of the last write (`code`, `issues`, `reason`), or `null`.                                |
| `progress`   | The latest [server preview](#preview-the-current-steps), or `null`.                                   |
| `hydration`  | The answers to reset widgets from. See [Reset widgets from hydration](#reset-widgets-from-hydration). |

| `status`      | Meaning                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `editing`     | No write is pending.                                                                                     |
| `saving`      | A save or checkpoint is in flight.                                                                       |
| `finalizing`  | A finalize is in flight.                                                                                 |
| `uncertain`   | A write's outcome is unknown. Call `retry()`.                                                            |
| `conflict`    | The last write was refused with `STALE_REVISION`. [Reconcile the stale draft](#reconcile-a-stale-draft). |
| `reconciling` | `abandon()` handed out an uncertain write and `reconcile()` has not settled it.                          |
| `finalized`   | The submission is finalized.                                                                             |
| `erased`      | The server erased the submission. The session dropped its answers.                                       |

Saves coalesce while a write is in flight, and `dirty` stays true if additional changes still need saving. `finalize()` waits for an active save to succeed before sending the remaining edits. Repeat lists can be edited as answer values with stable row IDs.

The client snapshot holds optimistic local values. Load a server view for canonical saved answers. The session lives in memory for the lifetime of the page.

## Handle a write result

`save()`, `captureCheckpoint()`, `finalize()` and `retry()` resolve to a result with a `kind`:

| `kind`      | Meaning                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `committed` | The server stored the write. `receipt.submission` is the new draft reference and `receipt.status` is `draft` or `finalized`.                  |
| `rejected`  | The server refused the write and stored nothing. `problem` holds the `code` and any `issues`. The refused edits become unsaved changes again. |
| `uncertain` | The outcome is unknown and the write may have committed. See [Recover an uncertain write](#recover-an-uncertain-write).                       |
| `blocked`   | The session sent nothing. `reason` says why.                                                                                                  |

| `blocked` reason   | When                                                                             |
| ------------------ | -------------------------------------------------------------------------------- |
| `busy`             | Another write is in flight and this call can neither share it nor wait for it.   |
| `requires_retry`   | An uncertain write is pending. Call `retry()` or `abandon()`.                    |
| `nothing_to_retry` | `retry()` was called with no pending write.                                      |
| `conflict`         | The session has status `conflict`.                                               |
| `draft_required`   | `finalize({ expectedPreviewToken })` was called before the first save committed. |
| `reconciling`      | An abandoned write awaits `reconcile()`.                                         |
| `finalized`        | The submission is finalized.                                                     |
| `erased`           | The submission was erased.                                                       |

Edits throw instead of returning a result. While a finalize is pending or after it committed, `setAnswer`, `clearAnswer`, `setAnswerAt` and `editRepeat` throw `FormsError` with code `SUBMISSION_FINALIZED`. After erasure they throw `SUBMISSION_ERASED`. Test for either with `isFormsError` from `@makerkit/forms/errors`.

```ts
import { isFormsError } from "@makerkit/forms/errors";

try {
  session.setAnswer("email", input.value);
} catch (error) {
  if (!isFormsError(error, "SUBMISSION_FINALIZED")) throw error;
  showReadOnlyNotice();
}
```

## Recover an uncertain write

A write is uncertain when the session cannot tell whether the server committed it. Network failures, redirects, malformed 2xx responses, 5xx failures and timeouts leave a write uncertain. The session keeps the command, its status becomes `uncertain`, and new writes are blocked with `requires_retry`.

### Retry with the same key

Keep the same session and call `retry()` to send the original command and key. A retry settles when Forms answers after looking up the receipt: with the receipt, or with a refusal such as `INVALID_ANSWERS` that rules out an earlier commit. A retry can also fail before the server looks up the receipt, including during authentication, request parsing or context validation. The session keeps the key for these refusals and the write stays uncertain:

| Refusal of a retry                                                                                                                                                   | Why the write stays uncertain                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `UNAUTHENTICATED`, `METHOD_NOT_ALLOWED`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `REQUEST_REJECTED`, `TRANSACTION_BUSY`, `INVALID_REQUEST`, `INVALID_CONTEXT` | The refusal can come before the receipt lookup.                  |
| `IDEMPOTENCY_CONFLICT`                                                                                                                                               | A different request committed under that key.                    |
| `SUBMISSION_WINDOW_EXPIRED`                                                                                                                                          | The deadline passed and the server holds no receipt for the key. |

The submit handler reports malformed answer shapes as `400 INVALID_REQUEST`. A parsed command that fails answer validation after receipt lookup returns `422 INVALID_ANSWERS` and settles the retry. Inspect `snapshot.problem` and either retry after fixing the cause or reconcile the receipt.

### Abandon and reconcile

When a write cannot be resolved by retrying, call `session.abandon()`. It returns the write's reference (`form`, `idempotencyKey`, `intent` and any `checkpointStepId`), or `null` while a write is in flight or none is pending, and moves the session to status `reconciling`. Every write, autosave included, is blocked with reason `reconciling` until you reconcile: a write with a new key could duplicate one that committed. Previews return `busy` while the draft patch awaits reconciliation.

The respondent can keep editing an abandoned save. An abandoned finalize keeps edits closed, as one in flight does, because it may have committed and an edit could never be stored.

Send the reference to your receipt lookup endpoint, which calls `collector.getSubmissionReceipt(reference)` and returns its result as is:

- A receipt means the write committed: pass it to `session.reconcile(receipt)` to adopt it. A finalized receipt shows the answers the write finalized.
- `{ status: "erased" }` means the write committed and its submission was erased since, by erasure or by `discardDraft()`. Erasure keeps only the receipt's tenant, collector, key and expiry, so this answer is not checked against the pinned publication and reads `null` once the receipt expires. `session.reconcile({ status: "erased" })` settles the session as `erased` and drops its answers, so nothing stores them again.
- No receipt (`null`) means the outcome is still unknown, not that nothing committed: the write may not have committed, or its receipt expired. Reconcile the submission first, and call `session.reconcile(null)` only once you know the write did not commit. Its edits then become unsaved changes again.

```ts
const reference = session.abandon();
if (reference) {
  const receipt = await lookUpReceipt(reference);
  if (receipt === null) {
    // Still unknown. Call session.reconcile(null) only once you know the write did not commit.
    showUnresolvedWrite(reference);
  } else {
    const settled = session.reconcile(receipt);
    if (settled.kind === "blocked") reportReconcileFailure(settled.reason);
  }
}
```

`reconcile()` returns `{ kind: "reconciled" }` when it settles the write. It returns `{ kind: "blocked", reason: "mismatch" }` for a receipt that does not fit the abandoned write, and `{ kind: "blocked", reason: "nothing_to_reconcile" }` when no abandoned write waits, for example after the session already reconciled it.

### Recover a committed write after reloading

Opt in with `persistWriteReference` to save an answer-free reference before the transport sends a write. Use storage scoped to the current collection attempt and verified respondent. Clear the reference once the application has handled the result or ended the attempt.

```ts
import { createFormSession } from "@makerkit/forms-client";

const recoverable = createFormSession({
  initial: { form: publication.ref },
  transport,
  persistWriteReference(reference) {
    sessionStorage.setItem(recoveryKey, JSON.stringify(reference));
  },
});
```

After a reload, read the reference and send it to your receipt lookup endpoint. The endpoint resolves the verified tenant and collector and calls `collector.getSubmissionReceipt(reference)`.

```ts
import { createFormSession, type FormWriteReference } from "@makerkit/forms-client";

const stored = sessionStorage.getItem(recoveryKey);
if (stored !== null) {
  const reference = JSON.parse(stored) as FormWriteReference;
  const receipt = await lookUpReceipt(reference);

  if (receipt?.status === "draft") {
    const view = await loadAuthorizedDraft(receipt.submission.id);
    const resumed = createFormSession({ initial: { submission: view.submission }, transport });
    render(resumed.getSnapshot());
  }
  if (receipt?.status === "finalized") showConfirmation(receipt.submission.id);
  if (receipt === null) showUnresolvedWrite(reference);
  else sessionStorage.removeItem(recoveryKey);
}
```

For a saved draft, load its latest authorized submission view and use it to start a new session. For a finalized receipt, show confirmation. `{ status: "erased" }` means the write committed and its submission was erased or discarded since: do not resend its answers. A missing receipt means the outcome is unknown. It may be uncommitted or expired. Keep the attempt unresolved until you can reconcile it. Receipt lookup never resends the command.

If persisting the reference fails, the session reports an uncertain write and skips the transport attempt. Calling `retry()` in the same session attempts to persist the same reference again. The hook receives the form and revision IDs, operation intent, idempotency key, and the authored step ID for a checkpoint. Use a unique opaque key for each command.

### Erased submissions

`SUBMISSION_ERASED` ends the session with status `erased`. The session clears its answers and replaces the widget hydration snapshot with an empty one. Edits throw `SUBMISSION_ERASED` and writes and previews are blocked with reason `erased`.

### Timeouts and the retry window

Each fetch attempt has a 30-second deadline that includes reading the response body. Pass `timeoutMs` to `createFetchFormTransport()` to change it for both submits and previews. A timed-out write is uncertain because the server may have committed it. `retry()` sends the original command and idempotency key. A timed-out preview returns `{ kind: "unavailable", reason: "transport" }` and can be requested again.

Every command carries `requestExpiresAt`, which the browser sets five minutes ahead by default. `createSubmitHandler` passes it to `submit()`, and a submit endpoint you write yourself must do the same. Set `retryWindowMs` shorter than the server's receipt retention (`receiptSeconds`, 24 hours by default) to leave room for clock differences. The server refuses a deadline beyond that window with `INVALID_REQUEST`.

PostgreSQL can replay a retained receipt after the deadline. When the deadline has passed and no receipt is available, return a 4xx rejection with `SUBMISSION_WINDOW_EXPIRED`. The session reports `{ kind: "uncertain", reason: "retry_window_expired" }` and keeps the original command pending. Use the receipt lookup or reconcile the submission before opening a new session for that write.

## Autosave a draft

```ts
import { startFormAutosave } from "@makerkit/forms-client";

const autosave = startFormAutosave(session, {
  delayMs: 800,
  onResult(result) {
    if (result.kind === "committed") rememberDraft(result.receipt.submission.id);
    if (result.kind === "uncertain") showRetryButton(() => session.retry());
  },
});

// Save immediately when an action needs a draft write.
const flushed = await autosave.flush();
if (flushed?.kind === "committed") rememberDraft(flushed.receipt.submission.id);

// Call when the renderer is disposed.
autosave.stop();
```

Autosave schedules a draft write when answers are dirty and edits have settled. `delayMs` sets how long edits must settle and defaults to 800 milliseconds. Edits made during a write are saved by a follow-up attempt. A definitive rejection or a `recovery_unavailable` storage failure pauses scheduled attempts for those answers until they change. After freeing storage, call `flush()` to retry immediately. The app recovers an uncertain write with `session.retry()` and resolves a conflict with an authorized `session.rebase()`. Autosave resumes when the session returns to editing with unsaved changes.

`flush()` starts one eligible save immediately or shares this helper's in-flight attempt. It returns `null` when there is nothing to save or the session is busy, awaiting recovery, finalized, or stopped. The `onResult` callback receives scheduled results. Handle explicit flush results at the call site. Pass `onError` to receive unexpected errors from scheduled attempts. Stopping removes the subscription and timer while allowing an existing write to finish.

### Save independent edits while another field is incomplete

By default, one invalid answer rejects the draft write. To hold incomplete edits locally, pass the pinned publication and opt into partial saves. Register the same custom field extensions through `customFields` when validating custom answers.

```ts
import { createFormSession } from "@makerkit/forms-client";

const editing = createFormSession({
  initial: { form: publication.ref },
  publication,
  transport,
  draftMode: "partial",
});
editing.setEditingValue(["email"], "alex@");
editing.setAnswer("company", "Acme");
await editing.save();
const { draftState, draftIssues } = editing.getSnapshot();
```

For a form with independent company and email fields, only the company reaches the server. A committed save can leave `dirty` true. Read `draftState` for `unsaved`, `validation_blocked`, `partially_saved` or `clean`. The transport status still distinguishes saving, conflict and uncertain writes. A repeat group stays together, as do edits linked by field rules, calculations or a shared step check or branch condition. The server validates the entire resulting draft. Incomplete edits block checkpoints and finalization with `incomplete_edits`.

`setEditingValue` accepts unfinished text. Supply the final typed value through `setAnswer` or `setAnswerAt` when parsing numeric inputs. Use `setOnline(false)` to pause autosave and block new requests. Call `setOnline(true)` when the connection returns. An outstanding uncertain write still requires reconciliation.

### Recover unfinished edits

Storage is opt-in. Set `recovery` to an object with `storage` (synchronous `getItem`, `setItem` and `removeItem`), `key`, `ttlMs` and `onError`. Use a separate opaque key per tenant, collector, revision and editing attempt, including separate tabs. The record contains answers and prior values for changed fields. Choose storage appropriate for that data and clear it on sign-out. Expiration is evaluated on restore. Arrange independent cleanup for unattended storage.

1. Start a fresh partial session with the latest authorized draft or the original publication for a new attempt. If `recoveryPending` is true, call `session.restoreDraftEdits()` before accepting edits. Before the first save, restoring replaces any new prefills with the original local answers, including explicit clears. A conflict leaves the session unchanged. Call again with `{ resolutions }` to resolve it.
2. For `uncertain`, look up the returned `reference`. A missing receipt leaves the outcome unknown. For a committed draft, reload its latest submission, then pass `{ receipt: { reference, result } }` to restoration on that session. A matching erased receipt clears the journal. The journal retains a write reference and remaining local edits during a request. By default, retrying the exact command requires the original live session.
3. For ordinary draft saves, opt into `recovery.retainSave: true` to store the first save’s exact answers or an existing draft’s sent patch. If a receipt lookup succeeds but returns null, call `session.retryRecoveredSave(reference)` on the same draft version. This reuses the key and request expiry and retains subsequent edits. It never dispatches a checkpoint, finalization or expired journal. If the server is unavailable or the retry window has elapsed, keep the reference for reconciliation. Never start a replacement submission to settle a missing receipt.
4. A storage failure before dispatch blocks the new write with `recovery_unavailable`. If the initial storage read fails, `recoveryPending` stays true. Retry `restoreDraftEdits()` when storage is accessible. It returns `{ kind: "blocked", reason: "recovery_unavailable" }` while the read fails. Observe `onError` for any local persistence failure. After confirmed discard or erasure, call `markErased()` to end the session and clear storage. Successful finalization clears it automatically.

## Capture a lead and keep collecting answers

Set `checkpoint: true` on an authored step and call `captureCheckpoint(stepId)` when the respondent advances. It sends a save with the checkpoint ID to the same submit endpoint.

```ts
const captured = await session.captureCheckpoint("contact");
if (captured.kind === "committed") advanceToQualification();
if (captured.kind === "uncertain") showRetryButton(() => session.retry());
```

A committed checkpoint keeps the session editable. Requests for the same checkpoint share an in-flight write. A concurrent autosave or capture for another step returns `busy`. Finalization waits for the active capture and proceeds after it commits. The application can enqueue lead follow-up in the transaction that captures the checkpoint.

## Project a step for rendering

Use `projectFormStep()` to combine the respondent definition, a progress step, and local answers into a list of renderable nodes. It preserves authored display order and gives each active field its stable path, required status, current value, and available choices. Repeat groups expose projected rows and fields recursively.

```ts
import { projectFormStep } from "@makerkit/forms-client";

const result = await session.preview();
if (result.kind === "ready") {
  const step = result.progress.steps.find(({ id }) => id === activeStepId);
  if (step) {
    render(
      projectFormStep({
        definition: publication.definition,
        step,
        answers: session.getSnapshot().answers,
        calculations: result.progress.calculations,
        decimalCalculations: result.progress.decimalCalculations,
      }),
    );
  }
}
```

Use the definition and progress for the same publication. For a new repeat row without resolved progress, show unconditional child fields and choices while a fresh preview is pending. Top-level visibility and scoped repeat rules come from the supplied progress. Calculated fields use the supplied calculation maps.

## Search a lookup field

Create one `createLookupSearch()` per picker and pass it a loader for the application's catalog endpoint. It forwards the field's pinned source, query, optional cursor, and an abort signal. A new search cancels the older one. Render only `ready` results and call `cancel()` when the picker closes.

```ts
import { createLookupSearch, type LookupSearchPage } from "@makerkit/forms-client";

const picker = createLookupSearch(async ({ source, query, cursor, signal }) => {
  const params = new URLSearchParams({
    source: source.id,
    version: String(source.version),
    q: query,
  });
  if (cursor !== undefined) params.set("cursor", cursor);

  const response = await fetch(`/api/catalog?${params}`, { signal });
  if (!response.ok) throw new Error("Catalog search failed");
  return response.json() as Promise<LookupSearchPage>;
});

const result = await picker.search({ source: field.source, query: input.value });
if (result.kind === "ready") showSuggestions(result.page.options);
if (result.kind === "unavailable") showSearchError();
```

Search results contain option IDs and labels. Set the answer to the selected ID. The server verifies it when a checkpoint or final submission commits.

## Edit repeat rows

Use `editRepeat()` to append, update, remove, or reorder rows by stable ID. Start with the top-level group ID and add a row ID and child group ID for each nested level.

```ts
const rowId = crypto.randomUUID();
const members = ["teams", teamRowId, "members"] as const;

session.editRepeat(members, {
  op: "append",
  item: { id: rowId, values: { name: "Alex" } },
});
session.editRepeat(members, {
  op: "update",
  itemId: rowId,
  set: { role: "lead" },
  clear: ["temporaryNote"],
});
session.editRepeat(members, { op: "reorder", itemIds: [rowId, ...otherMemberRowIds] });
session.editRepeat(members, { op: "remove", itemId: rowId });
```

Reordering takes every current row ID exactly once. Invalid operations such as editing a missing row throw without changing the session. The server still checks the fields and authored limits against the pinned definition on preview or save. Row operations use the same pending-write and rebase behavior as other edits.

## Observe respondent activity

The client is framework-free. Use `subscribe()` and `getSnapshot()` to connect your renderer to session state. Subscribe separately to interaction events to send them to your own analytics destination.

Each state subscriber runs independently. Pass `onSubscriberError` to `createFormSession()` to receive exceptions and rejected promises from state subscribers. Treat those errors as application data when reporting them.

```ts
const unsubscribeAnalytics = session.subscribeEvents((event) => {
  analytics.track(event.type, event);
});

// Call from the renderer when the form or a step actually becomes visible.
session.recordImpression();
session.recordStepView("contact");

// Call unsubscribeAnalytics() when the renderer is disposed.
```

Each event carries the published form and revision IDs in `form`, a timestamp in Unix milliseconds in `occurredAt`, and a `type`:

| `type`                                  | Emitted when                                                          | Other fields                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `impression`                            | The renderer calls `recordImpression()`.                              | None.                                                                                                |
| `step_viewed`                           | The renderer calls `recordStepView(stepId)`.                          | `stepId`.                                                                                            |
| `answer_edited`, `answer_edit_blocked`  | A top-level answer is set or cleared, or the edit is refused.         | `fieldId` and `action` (`set` or `clear`).                                                           |
| `repeat_edited`, `repeat_edit_blocked`  | A repeat edit, or an edit inside a row, is applied or refused.        | `action` (the edit's `op`) and `groupIds`. A refusal adds `reason`.                                  |
| `preview_requested`, `preview_finished` | `preview()` is called and resolves.                                   | `outcome` on `preview_finished`.                                                                     |
| `write_requested`                       | `save()`, `captureCheckpoint()`, `finalize()` or `retry()` is called. | `action` (`save`, `checkpoint`, `finalize` or `retry`).                                              |
| `write_blocked`                         | That call returns `blocked`.                                          | `action` and `reason`.                                                                               |
| `write_started`                         | The session starts sending a command.                                 | `intent` (`save` or `finalize`) and `retry`.                                                         |
| `write_finished`                        | The attempt resolves.                                                 | `intent` and `outcome` (`committed`, `rejected` or `uncertain`). A committed result adds `replayed`. |
| `rebase_finished`                       | `rebase()` returns.                                                   | `outcome` (`rebased`, `conflict` or `blocked`).                                                      |

Events never include answer values, submission IDs, idempotency keys, or validation payloads. Checkpoint write events include the authored `checkpointStepId`. Pass authored step and field IDs in renderer calls.

Repeat operations emit `repeat_edited` or `repeat_edit_blocked` with the action and authored group IDs. The example above produces `groupIds: ["teams", "members"]` without including any row ID or answer value.

Use `write_started` to count write attempts and `write_requested` to count client calls. Coalesced calls share a write attempt. A write attempt includes any configured persistence hook. A committed result includes `replayed`, which lets you distinguish a recovered receipt from a fresh commit. Use server-side committed events for authoritative submission counts. Browser events are asynchronous and best effort. They do not require a framework, open a network connection, or install an analytics provider.

## Preview the current steps

Implement the optional preview transport by calling the server's authorized `collector.previewProgress(command)`. For new responses, supply trusted context on the server just as you do when starting a draft. For existing drafts, the service uses their pinned context. The response's `progress` includes active steps and fields, resolved choices, and separate draft and completion validation.

On the server, the endpoint behind `previewUrl` wraps the result in the shape the transport expects. `previewProgress()` checks the command at runtime and throws `FormsError` for a malformed one.

```ts
import { isFormsError } from "@makerkit/forms";
import type { PreviewProgressRequest } from "@makerkit/forms";

export async function handlePreview(request: Request): Promise<Response> {
  const collector = await authorizeCollector(request);
  if (!collector) {
    const problem = { code: "UNAUTHENTICATED" };
    return Response.json({ kind: "rejected", problem }, { status: 401 });
  }

  try {
    const command = (await request.json()) as PreviewProgressRequest;
    const progress = await collector.previewProgress(command);
    return Response.json({ kind: "ready", progress });
  } catch (error) {
    if (!isFormsError(error)) throw error;

    const problem = { code: error.code, issues: error.issues };
    return Response.json({ kind: "rejected", problem }, { status: 400 });
  }
}
```

Call `session.preview()` when advancing a step or after debouncing edits. Render the latest preview via `session.getSnapshot().progress`. An edit or a write clears that preview, and a delayed result for an older request returns `obsolete`. The session skips previews while a write is unresolved. Request a fresh preview after the write completes. A preview uses the server's normal authorization and validation without saving answers or running acceptance policies.

`preview()` resolves to `ready` with the `progress`, `rejected` with the server's `problem`, `obsolete`, or `unavailable`. An `unavailable` result carries a `reason`: `unsupported` (the transport has no preview), `busy` (a write is unresolved or awaits reconciliation), `conflict`, `finalized`, `erased`, or `transport`.

A malformed preview returns `{ kind: "unavailable", reason: "transport" }` and clears the saved preview in the session. The renderer can retry previewing the same answers.

## Reconcile a stale draft

A write refused with `STALE_REVISION` moves the session to status `conflict` and blocks further writes with reason `conflict`. Fetch the latest authorized view. The session can adopt it while keeping local changes to fields that the server has not changed.

```ts
const draft = session.getSnapshot().submission;
if (draft) {
  const latest = await loadAuthorizedDraft(draft.id);
  const rebased = session.rebase(latest.submission);

  if (rebased.kind === "conflict") {
    // Show the base, local, and server values and collect a choice for each field.
    const resolutions = await chooseFieldResolutions(rebased.fields);
    session.rebase(latest.submission, resolutions);
  }
}
```

`rebase()` returns `{ kind: "rebased" }`, a `conflict` with the overlapping `fields` and `conflicts`, or `{ kind: "blocked", reason }` with reason `pending_write`, `finalized`, `erased`, `different_draft`, `superseded` or `not_newer`.

After migration, creating a session from the superseded draft throws `STALE_REVISION`. Rebasing onto that draft returns `superseded` and keeps local edits available for reconciliation. Load the successor from the collector’s history and start a new session on its pinned revision.

Use `"keep-local"` or `"take-server"` per conflicting field. A partially resolved conflict leaves the session unchanged. A submitted or different draft is refused. Resolve any uncertain write through `retry()` before rebasing.

Repeat lists reconcile by stable row ID, including nested rows. If one tab changes a contact's email and another changes that contact's name or adds a contact, both edits survive. Changes to the same answer, a deletion against an edit, or incompatible row ordering require a choice. Independent edits within that list survive the choice. Where both sides insert rows at the same position, saved rows appear first. If the combined answer exceeds the SDK's shared repeat limits, the choice selects the entire list from that side.

Pass the pinned `publication` to `createFormSession()` to merge concurrent changes to a `multi_lookup` field by record ID. Independent additions and removals survive, including inside repeat rows. An explicit whole-answer clear can conflict with a concurrent edit. A combined selection that exceeds `maxSelections` reports `selection_limit` at that field's path. Resolve it with `keep-local` or `take-server` while keeping independent edits elsewhere in the row.

The server still checks the rebased answers on the next preview or save. For example, two independently added rows may together exceed the form's configured maximum.

For a repeat-group editor, use `rebased.conflicts` to resolve individual answers, row deletions, or incompatible ordering. Each conflict has a `kind` and a path alternating field IDs and stable row IDs. For example, `["contacts", "primary", "email"]` identifies the email answer in row `primary`.

```ts
const draft = session.getSnapshot().submission;
if (draft) {
  const latest = await loadAuthorizedDraft(draft.id);
  const rebased = session.rebase(latest.submission);

  if (rebased.kind === "conflict") {
    const choices = await chooseConflictResolutions(rebased.conflicts);
    const resolved = session.rebase(
      latest.submission,
      choices.map(({ conflict, choice }) => ({
        kind: conflict.kind,
        path: conflict.path,
        choice,
      })),
    );
    if (resolved.kind === "rebased") render(session.getSnapshot());
  }
}
```

Use a field-level resolution map or a list of individual choices. If a choice about row membership reveals another order or limit conflict, keep the previous choices and retry against the same latest draft. The session applies the merge once all choices are available. Conflict details can contain answers. Keep them in the editor and use the answer-free session event stream for analytics.

When a server normalizes a saved value, its representation can differ from the client's last optimistic baseline. An overlapping edit to such a field may surface a conflict and require an explicit choice.

## Correct a finalized response

Load the predecessor through an authorized application endpoint. Select the published revision that will accept the correction and use any compatible answers as a starting point.

```ts
import { createFormSession } from "@makerkit/forms-client";

const correction = createFormSession({
  initial: {
    form: latestPublication.ref,
    answers: prefilledAnswers,
    amendsSubmissionId: originalSubmission.ref.id,
  },
  transport,
});

correction.setAnswer("reference", "Updated reference");
await correction.finalize();
```

Call `save()` to persist a correction draft before finalization. Resume it from the authorized submission view just like any other draft. The original stays immutable, and the first finalized correction establishes the link. Transport retries reuse the same command. Validate the right to correct the response on the server as part of the transaction.

## Use React Hook Form or TanStack Form for controls

Keep field registration, touched state, and input widgets in your form library. Use Forms for published rules, progress, and writes. Normalize the form values into the Forms answer shape at the preview and submit boundary. In repeat arrays, keep each persisted row ID alongside its `values` and generate it once when adding the row. React Hook Form's generated list key is separate from the persisted Forms ID.

Use `mapFormIssues()` to resolve stable row IDs against the current array order. The `isField` predicate keeps issues for removed rows, form checks, and unrendered fields in the form-level summary. Build it from the controls on the active route. The predicate also receives the original issue, which lets renderers locate a control by its stable path for focus.

With React Hook Form, pass the resulting names to `setError`. Use a registered-name type guard to keep names typed.

```ts
import { formatIssue, mapFormIssues } from "@makerkit/forms-client";

const mapped = mapFormIssues(currentAnswers, problem.issues ?? [], {
  arrayNotation: "dot",
  isField: isRegisteredName,
});
for (const [name, issues] of Object.entries(mapped.fields)) {
  if (!isRegisteredName(name)) continue;
  const issue = issues[0];
  if (issue) setError(name, { type: "server", message: formatIssue(issue) });
}
if (mapped.form.length > 0) {
  const summary = mapped.form.map((issue) => formatIssue(issue)).join(" ");
  setError("root.server", { type: "server", message: summary });
}
```

With TanStack Form, use the same adapter in a form-level `onSubmitAsync` validator for server preview issues. Return the resulting field messages and form summary in its validation result. Call the Forms write in `onSubmit`, and display its structured rejection or retry state as an operation result.

```ts
import { formatIssue, mapFormIssues } from "@makerkit/forms-client";

function summarize(issues: readonly Issue[]): string {
  return issues.map((issue) => formatIssue(issue)).join(" ");
}

function toValidationResult(issues: readonly Issue[]) {
  const mapped = mapFormIssues(currentAnswers, issues, {
    arrayNotation: "bracket",
    isField: isRegisteredName,
  });
  return {
    fields: Object.fromEntries(
      Object.entries(mapped.fields).map(([name, issues]) => [name, summarize(issues)]),
    ),
    ...(mapped.form.length > 0 && { form: summarize(mapped.form) }),
  };
}
```

The [Fieldwork example](../../examples/vendor-intake#what-each-binding-owns) runs the same flow with both bindings. It shows how each displays server errors for nested repeat arrays and reapplies them after a reorder.

Both examples assume repeat row inputs are stored under `values`. For example, a server issue at `["contacts", "row-2", "email"]` can resolve to `contacts.0.values.email` or `contacts[0].values.email` after a reorder. Keep uncertain-write recovery in the Forms session and call `session.retry()` to resend the original command.

[React Hook Form server errors](https://react-hook-form.com/advanced-usage/server-errors) · [TanStack Form validation](https://tanstack.com/form/latest/docs/framework/react/guides/validation)

## Resolve indexed field names

Resolve field names against the answers that produced the current controls, especially immediately after reordering rows. A missing leaf answer still resolves. A removed row yields `undefined`.

```ts
import { resolveFormAnswerPath, resolveFormFieldName } from "@makerkit/forms-client";

const { answers } = session.getSnapshot();
const path = resolveFormAnswerPath(answers, "contacts[0].values.email", "bracket");
if (path) session.setAnswerAt(path, "billing@example.com");
const name = resolveFormFieldName(answers, ["contacts", "row-22", "email"], "dot");
```

Use `setAnswerAt(path, undefined)` to clear a field. Row-level paths can be resolved for validation, while `editRepeat()` handles adding, removing, and reordering rows.

## Track the active step

`createFormProgress()` keeps the active, previous and next step in step with the server's previews.

```ts
import { createFormProgress } from "@makerkit/forms-client";

const route = createFormProgress(session, { initial: resumedView.progress });
const result = await route.schedule();
if (result.kind === "ready" && result.change !== "none") {
  render(route.getSnapshot());
}
```

Call `schedule()` after an edit for debounced live updates. Call `refresh()` to check the current step immediately before continuing. Use `selectStep(id)` for a reachable step and `cancel()` to discard pending controller updates during a write or when unmounting. The controller preserves the selected step when possible. If a branch removes it, the controller selects the first incomplete step or the last reachable step. A ready result reports a step change, a change to the visible controls or navigation, or neither. Read the latest validation issues from the updated snapshot even when the view is unchanged.

The controller starts at the first incomplete step. Pass `startAt: "first"` to start at the first step, and `debounceMs` to change the 180-millisecond delay of `schedule()`. Call `replace(progress)` to load progress from outside the session, such as a newly loaded draft view.

## Reset widgets from hydration

Initialize widgets from `session.getSnapshot().answers`. Watch `snapshot.hydration` by object identity and reset the widgets from `hydration.answers` only when that object changes. The hydration snapshot identifies a new, resumed, amendment, or rebased session. A successful rebase includes the local edits it preserved. Erasure replaces the hydration object with an empty answer set. Edits, previews, and saves keep its identity. Keep this value in the UI because it contains answers.

## Confirm reviewed answers

Display the normalized answer summary from your server's `previewFinalization()` route. Pass its token to `session.finalize({ expectedPreviewToken: preview.token })` after confirmation. The server checks it against the exact final answers. A mismatched review must be refreshed before finalization. An uncertain write retains its original token and request for retry.

```ts
const saved = await session.save();
const draft = session.getSnapshot().submission;
if (saved.kind === "committed" && draft) {
  const review = await loadFinalizationPreview(draft.id);
  if (await confirmReview(review.answers)) {
    const outcome = await session.finalize({ expectedPreviewToken: review.token });
    if (outcome.kind === "committed") showConfirmation(outcome.receipt.submission.id);
    if (outcome.kind === "rejected") showProblems(outcome.problem.code, []);
  }
}
```

The review needs a saved draft: before the first save commits, `finalize()` with a token returns `{ kind: "blocked", reason: "draft_required" }`. The server refuses a token that no longer matches the final answers with `PREVIEW_MISMATCH`, and a draft that moved to another version with `STALE_REVISION`. [Bind external confirmation to final answers](../../docs/recipes/collecting.md#bind-external-confirmation-to-final-answers) covers the server route.

## Inspect active answers

Use a ready preview together with the same definition and draft answers that produced it. The helper reads the evaluator's route and repeat-row visibility. It works in a browser or on the server.

```ts
import { inspectFormAnswers } from "@makerkit/forms-client";

const preview = await session.preview();
if (preview.kind === "ready") {
  const activity = inspectFormAnswers({
    definition: publication.definition,
    answers: session.getSnapshot().answers,
    progress: preview.progress,
  });

  // Optional host policy. Keep this out of the preview loop if drafts should retain hidden values.
  for (const path of activity.inactivePaths) {
    session.setAnswerAt(path, undefined);
  }
}
```

`activeAnswers` is a projection of draft values for active input fields. It can contain an invalid active value and leaves calculated values to the preview. Pass `previousProgress` from the same revision to get `newlyInactivePaths`. Paths alternate field IDs and repeat-row IDs, so a reorder keeps the same identity. A hidden repeat group appears once at the group path. Missing or malformed repeat progress appears in `unresolvedPaths`, which is separate from the paths an app may clear. Use server validation and finalization for the canonical submitted answers.

## Build an authoring UI

Use the framework-free `@makerkit/forms-client/authoring` entry point for a version 2 definition. Subscribe to the working copy, use its working version to guard edits, and send its captured candidate through your authorized application routes.

```ts
import {
  createAuthoringDraft,
  createStudioScenarios,
  inspectStudioDefinition,
  previewStudioDefinition,
} from "@makerkit/forms-client/authoring";

const draft = createAuthoringDraft({
  definition,
  editable: form.ref,
  published: form.publishedRef,
});
const scenarios = createStudioScenarios({ definition });
const stop = draft.subscribe(() => {
  const snapshot = draft.getSnapshot();
  scenarios.updateDefinition(snapshot.definition, snapshot.identityChanges);
  render(snapshot);
});
const snapshot = draft.getSnapshot();
const outline = inspectStudioDefinition(snapshot.definition);
const [sample] = scenarios.getSnapshot().scenarios;
const preview = sample && previewStudioDefinition(snapshot.definition, sample);

// One validated edit and one undo entry, guarded by the working version it was made against.
const edited = draft.apply(
  [
    {
      type: "field.insert",
      into: { stepId: "contact" },
      field: { id: "phone", type: "text", label: "Phone" },
    },
  ],
  snapshot.workingVersion,
);
if (edited.kind === "invalid") showEditorIssues(edited.issues);

// Capture the exact definition to save, then acknowledge the version the server returned.
const candidate = draft.capture();
const savedRef = await saveDefinition(candidate);
if (!draft.acknowledge(candidate, savedRef)) render(draft.getSnapshot());

// Call when the editor is disposed.
stop();
```

`draft.apply(commands, workingVersion)` returns `{ kind: "applied" }`, `"unchanged"`, `"stale"` when the working version has moved on, or `"invalid"` with `issues`. Call `draft.capture()` before a save or publish, then acknowledge the returned editable version against that captured object. `acknowledge()` returns `false` when the candidate or version does not follow the draft's saved baseline. Later local edits stay in the working copy. `undo()` and `redo()` step through the applied edits.

Simulation runs the evaluator in memory using sample answers and optional sample context. Keep the scenario workspace mounted across Studio views and synchronize it on every working-definition transition. Explicit renames and their inverses migrate sample keys; removed fields stay out of simulation and can regain their samples after undo.

The entry point also exports these helpers:

| Helper                              | Use                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- |
| `previewStudioFinalization()`       | Simulate final validation on an authorized surface and inspect private scores and outcomes.     |
| `prepareStudioPublication()`        | Prepare the exact reviewed request and cutover settings, so a retry sends the same publication. |
| `inspectStudioFieldDecisions()`     | Show the evaluator's visibility and requiredness decisions per repeat row.                      |
| `inspectStudioRoutes()`             | List the authored branches and fallback of each step before simulation.                         |
| `inspectStudioFallthroughChanges()` | Compare default destinations across revisions for publish review.                               |
| `listStudioRuleOperands()`          | Supply scoped candidates for a guided condition editor.                                         |
| `planStudioPlacement()`             | Turn a pointer or keyboard move into commands to submit against the same working version.       |
| `inspectStudioFieldRemoval()`       | Return the settings that still refer to a field before it is removed.                           |

[Studio architecture](../../docs/studio-architecture.md) · [Fieldwork example](../../examples/vendor-intake)

## Testing

The session needs no server in a unit test. Pass a transport object in place of the fetch transport. The session accepts a receipt only when it fits the command: `status` is `draft` for a save and `finalized` for a finalize, the submission keeps its ID, its `version` is one above the command's draft version (1 for a new submission), and a checkpoint's `checkpointStepId` is echoed. Any other receipt leaves the write uncertain.

```ts
import type { SubmitRequest } from "@makerkit/forms";
import { createFormSession, type SubmitResult } from "@makerkit/forms-client";

const transport = {
  async submit(request: SubmitRequest): Promise<SubmitResult> {
    const draft = request.submission;
    const checkpointStepId = request.checkpointStepId;
    return {
      kind: "committed",
      receipt: {
        submission: { id: draft?.id ?? "submission_1", version: (draft?.version ?? 0) + 1 },
        status: request.intent === "save" ? "draft" : "finalized",
        replayed: false,
        ...(checkpointStepId !== undefined && { checkpointStepId }),
      },
    };
  },
};

const session = createFormSession({ initial: { form: publication.ref }, transport });
session.setAnswer("email", "alex@example.test");

const saved = await session.save();
console.assert(saved.kind === "committed" && session.getSnapshot().dirty === false);
```

### Request sizes

Set `maxBodyBytes` on both `createFetchFormTransport` and `createSubmitHandler` to apply the same UTF-8 JSON byte budget. The handler defaults to 256 KiB. Client checks are opt-in so existing deployments with larger limits keep working. Oversized submissions and previews return `PAYLOAD_TOO_LARGE` before the client sends the request. A proxy may impose a smaller limit.

### Collector HTTP protocol

Mount only the operations you need from `createCollectorHandlers` in
`@makerkit/forms/http`. Each is a POST handler. Resolve the tenant and collector
from the application session in `resolveContext(request, operation)`. Enforce
application access to the specific publication or resource in `authorize`.
The command passed to that hook is untrusted. Returning false refuses the
operation before any write. Apply the application's origin policy at the route.

Pass `{ url: operation => new URL(operation, baseUrl) }` to
`createFetchCollectorClient` and use it directly as a session transport.
`submit` and `preview` retain the session result types. `publication`, `view`,
`history`, `receipt`, `previewFinalization` and `discard` return either
`{ kind: "ok", value }` or `{ kind: "rejected", problem }`. Publication reads
return the respondent definition. Publishing and review remain server operations.
A network error or 5xx leaves a write uncertain. Use its original receipt key for
reconciliation. A missing receipt and a receipt with status `erased` have distinct
meanings. Never resend erased answers.
