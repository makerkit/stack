import { isPage } from "./lookup-search.ts";
import type { CollectorResult } from "./fetch-transport.ts";
import { createDraftPlanner } from "@makerkit/forms-core";
import type { AnswerFor, CustomFields, Definition, WritableFieldIdFor } from "@makerkit/forms-core";
import type {
  Answers,
  AnswerValue,
  DraftRef,
  ErasedReceipt,
  FormsErrorCode,
  Issue,
  LookupQuery,
  LookupPage,
  PreviewProgressRequest,
  ProgressPreview,
  PublishedRef,
  Receipt,
  Submission,
  SubmissionReceiptLookup,
  SubmitRequest,
} from "@makerkit/forms";
import type { SubmitHandlerRefusalCode } from "@makerkit/forms/http";
import { isAnswerFieldId } from "./answer-path.ts";
import type { FormAnswerPath } from "./answer-path.ts";
import { mergeDraft, sameValue } from "./draft-merge.ts";
import {
  assertRecovery,
  persistDraft,
  restoreDraftEdits,
  readSavedPatch,
} from "./draft-recovery.ts";
import type { DraftRecovery, DraftRestoreOptions, DraftRestoreResult } from "./draft-recovery.ts";
export type { DraftRecovery, DraftRestoreOptions, DraftRestoreResult } from "./draft-recovery.ts";
import type { DraftChanges, DraftRebaseConflict, DraftRebaseResolutions } from "./draft-merge.ts";
import { lookupSelectionFields } from "./lookup-merge.ts";
import { editRepeatAnswer } from "./repeat-edit.ts";
import type { RepeatEdit } from "./repeat-edit.ts";
import { FormsError } from "@makerkit/forms/errors";
import { isRecognizedResult, leavesRetryUncertain, matchesPreview } from "./response-validation.ts";
import { createSessionEvents } from "./session-events.ts";
import type { FormSessionEventListener } from "./session-events.ts";

export type { RepeatEdit } from "./repeat-edit.ts";
export type { FormSessionEvent, FormSessionEventListener } from "./session-events.ts";
export type {
  DraftConflict,
  DraftConflictResolution,
  DraftFieldConflict,
  DraftRebaseConflict,
  DraftRebaseResolutions,
  RebaseChoice,
} from "./draft-merge.ts";
export { createFetchFormTransport, createFetchCollectorClient } from "./fetch-transport.ts";
export type {
  FetchFormTransportOptions,
  FetchCollectorClient,
  FetchCollectorOptions,
  CollectorResult,
} from "./fetch-transport.ts";
export { createLookupSearch } from "./lookup-search.ts";
export type {
  LookupSearch,
  LookupSearchLoader,
  LookupSearchPage,
  LookupSearchRequest,
  LookupSearchResult,
} from "./lookup-search.ts";
import { supersededRefusals } from "./autosave.ts";
export { startFormAutosave } from "./autosave.ts";
export type { FormAutosave, FormAutosaveOptions } from "./autosave.ts";
export { projectFormStep } from "./project-step.ts";
export { inspectFormAnswers } from "./active-answers.ts";
export type { FormAnswerActivity, InspectFormAnswersOptions } from "./active-answers.ts";
export { resolveFormAnswerPath, resolveFormFieldName } from "./answer-path.ts";
export type { FormAnswerPath, FormArrayNotation } from "./answer-path.ts";
export { createFormProgress } from "./form-progress.ts";
export type {
  FormProgress,
  FormProgressOptions,
  FormProgressResult,
  FormProgressSnapshot,
} from "./form-progress.ts";
export { mapFormIssues } from "./form-issues.ts";
export type { MapFormIssuesOptions, MappedFormIssues } from "./form-issues.ts";
export { formatIssue } from "@makerkit/forms-core";
export type { IssueMessages } from "@makerkit/forms-core";
export type {
  FormRenderField,
  FormRenderNode,
  FormRenderRow,
  ProjectFormStepOptions,
} from "./project-step.ts";

/**
 * Why the server refused a command. Besides every `FormsErrorCode`, the submit handler's own
 * refusals (`UNAUTHENTICATED`, `METHOD_NOT_ALLOWED`, `PAYLOAD_TOO_LARGE`,
 * `UNSUPPORTED_MEDIA_TYPE`) and `REQUEST_REJECTED`, which the fetch transport reports for
 * any other 4xx response without a recognized Forms body.
 */
export type SubmitFailureCode = FormsErrorCode | SubmitHandlerRefusalCode | "REQUEST_REJECTED";

export interface SubmitFailure {
  readonly code: SubmitFailureCode;
  readonly issues?: readonly Issue[];
  readonly reason?: string;
}

export type SubmitResult =
  | { readonly kind: "committed"; readonly receipt: Receipt }
  | { readonly kind: "rejected"; readonly problem: SubmitFailure };

export type PreviewResult =
  | { readonly kind: "ready"; readonly progress: ProgressPreview }
  | { readonly kind: "rejected"; readonly problem: SubmitFailure };

export type FormSessionPreviewResult =
  | PreviewResult
  | { readonly kind: "obsolete" }
  | {
      readonly kind: "unavailable";
      readonly reason: "unsupported" | "busy" | "conflict" | "finalized" | "erased" | "transport";
    };

export type FormLookupResult =
  | CollectorResult<LookupPage>
  | { readonly kind: "obsolete" }
  | { readonly kind: "unavailable" };

export interface FormTransport {
  lookup?(request: LookupQuery): Promise<CollectorResult<LookupPage>>;
  /** Return rejections only when the server definitively declined the command. */
  submit(request: SubmitRequest): Promise<SubmitResult>;
  /** Evaluate current edits against the server's trusted context without saving them. */
  preview?(request: PreviewProgressRequest): Promise<PreviewResult>;
}

export type FormSessionInitial =
  | {
      readonly form: PublishedRef;
      readonly answers?: Answers;
      readonly amendsSubmissionId?: string;
    }
  | { readonly submission: Submission };

export interface FormWriteReference extends SubmissionReceiptLookup {
  readonly intent: SubmitRequest["intent"];
  readonly checkpointStepId?: string;
}

export interface FormSessionOptions<Form extends Definition = Definition> {
  /** Partial saves need the pinned publication. Omit to keep atomic saves. */
  readonly draftMode?: "atomic" | "partial";
  readonly customFields?: CustomFields;
  /** Opt in to persisting unsaved answers. Restore before editing a fresh session. */
  readonly recovery?: DraftRecovery;
  readonly initial: FormSessionInitial;
  readonly transport: FormTransport;
  /**
   * Supply the pinned publication to merge concurrent catalog selections by record ID. A
   * code-authored definition from `defineForm` also types `setAnswer` and `clearAnswer`.
   */
  readonly publication?: { readonly ref: PublishedRef; readonly definition: Form };
  readonly requestId?: () => string;
  /** Defaults to five minutes. Keep it shorter than the server's receipt retention. */
  readonly retryWindowMs?: number;
  /** Observes errors thrown or rejected by session snapshot subscribers. */
  readonly onSubscriberError?: (error: unknown) => void | Promise<void>;
  /** Persist a recovery reference before sending; repeated attempts use the same reference. */
  readonly persistWriteReference?: (reference: FormWriteReference) => void | Promise<void>;
}

export type FormSessionResult =
  | SubmitResult
  | { readonly kind: "uncertain"; readonly reason?: "retry_window_expired" }
  | {
      readonly kind: "blocked";
      readonly reason:
        | "busy"
        | "conflict"
        | "finalized"
        | "requires_retry"
        | "nothing_to_retry"
        | "draft_required"
        | "incomplete_edits"
        | "recovery_unavailable"
        | "offline"
        | "erased"
        | "reconciling";
    };

export type FormSessionReconcileResult =
  | { readonly kind: "reconciled" }
  /** Nothing was abandoned, or the receipt does not belong to the abandoned write. */
  | { readonly kind: "blocked"; readonly reason: "nothing_to_reconcile" | "mismatch" };

export type FormSessionRebaseResult =
  | { readonly kind: "rebased" }
  | DraftRebaseConflict
  | {
      readonly kind: "blocked";
      readonly reason:
        | "pending_write"
        | "finalized"
        | "erased"
        | "different_draft"
        | "superseded"
        | "not_newer";
    };

export interface FormSessionHydration {
  readonly source: "new" | "resume" | "amendment" | "rebase";
  readonly answers: Answers;
}

export interface FormSessionSnapshot {
  /** Local progress, independent of the current transport operation. */
  readonly draftState: "clean" | "unsaved" | "partially_saved" | "validation_blocked";
  readonly draftIssues: readonly Issue[];
  readonly online: boolean;
  readonly recoveryPending: boolean;
  readonly form: PublishedRef;
  readonly submission: DraftRef | null;
  readonly answers: Answers;
  /**
   * `reconciling`: `abandon()` handed out an uncertain write; writes wait for `reconcile()`.
   * `erased`: the server erased the submission this session writes to. The session dropped
   * its local answers and refuses every write, so nothing can store the erased data again.
   */
  readonly status:
    | "editing"
    | "saving"
    | "finalizing"
    | "uncertain"
    | "conflict"
    | "finalized"
    | "erased"
    | "reconciling";
  /** Stable until the session adopts a fresh draft baseline. Use as a widget reset key. */
  readonly hydration: FormSessionHydration;
  readonly dirty: boolean;
  readonly problem: SubmitFailure | null;
  readonly progress: ProgressPreview | null;
}

/**
 * One respondent's editing session. With a code-authored `Form`, `setAnswer` accepts only
 * the form's writable field IDs and each field's value type.
 */
export interface FormSession<Form extends Definition = Definition> {
  /** The host supplies connectivity. An interrupted request still requires reconciliation. */
  setOnline(online: boolean): void;
  /** Restore stored edits against freshly loaded answers before accepting new edits. */
  restoreDraftEdits(options?: DraftRestoreOptions): DraftRestoreResult;
  /** Explicitly retry a retained plain save after a missing receipt. */
  retryRecoveredSave(reference: FormWriteReference): Promise<FormSessionResult>;
  /** End a session after the server confirms discard or erasure. */
  markErased(): void;
  /** Keep unfinished text in the session until it validates or is cleared. */
  setEditingValue(path: FormAnswerPath, value: string): void;
  getSnapshot(): FormSessionSnapshot;
  subscribe(listener: () => void): () => void;
  /** Observe client activity without receiving respondent answers. */
  subscribeEvents(listener: FormSessionEventListener): () => void;
  /** Record that the form actually became visible. */
  recordImpression(): void;
  /** Record that the renderer displayed an authored step. */
  recordStepView(stepId: string): void;
  setAnswer<Id extends WritableFieldIdFor<Form>>(fieldId: Id, value: AnswerFor<Form, Id>): void;
  clearAnswer(fieldId: WritableFieldIdFor<Form>): void;
  /** Set or clear a top-level or nested field by stable IDs. */
  setAnswerAt(path: FormAnswerPath, value: AnswerValue | undefined): void;
  /** Edit a repeat list addressed by alternating group and row IDs, ending in a group ID. */
  editRepeat(groupPath: readonly [string, ...string[]], edit: RepeatEdit): void;
  searchLookup(request: Omit<LookupQuery, "target">): Promise<FormLookupResult>;
  preview(): Promise<FormSessionPreviewResult>;
  save(): Promise<FormSessionResult>;
  /** Capture the authored step and save the resumable draft in the same command. */
  captureCheckpoint(stepId: string): Promise<FormSessionResult>;
  finalize(options?: FinalizeFormOptions): Promise<FormSessionResult>;
  retry(): Promise<FormSessionResult>;
  /**
   * Give up retrying an uncertain write and return its reference, or `null` when no write is
   * uncertain (none is pending, or one is in flight). The write may have committed: look up
   * its receipt with the reference before writing again, or a new write can duplicate it.
   * The session keeps the write's edits as unsaved changes.
   */
  abandon(): FormWriteReference | null;
  /**
   * Settle the write `abandon()` handed out, once the receipt lookup answered. Pass the
   * receipt to adopt the committed write, `{ status: "erased" }` to settle the session as
   * erased and drop its answers, or `null` once you know it did not commit; its edits then
   * become unsaved changes again. Until then the session is `reconciling` and refuses writes,
   * so neither the app nor autosave can duplicate a committed write. While the abandoned
   * write is a finalize, edits stay closed as they are for one in flight.
   */
  reconcile(receipt: Receipt | ErasedReceipt | null): FormSessionReconcileResult;
  /** Adopt a newer server draft while preserving compatible local edits. */
  rebase(latest: Submission, resolutions?: DraftRebaseResolutions): FormSessionRebaseResult;
}

export interface FinalizeFormOptions {
  /** Bind the final write to a server preview of the saved draft. */
  readonly expectedPreviewToken?: string;
}

interface Operation {
  readonly localAnswers: Answers;
  readonly request: SubmitRequest;
  readonly changes: DraftChanges;
  readonly answers: Answers;
}

function copyFrozen<T>(value: T): T {
  const copied = structuredClone(value);

  function freeze(item: unknown): void {
    if (item === null || typeof item !== "object" || Object.isFrozen(item)) return;
    Object.freeze(item);
    for (const child of Object.values(item)) freeze(child);
  }

  freeze(copied);
  return copied;
}

function draftChanges(changes: DraftChanges) {
  const set: [string, AnswerValue][] = [];
  const clear: string[] = [];
  for (const [fieldId, value] of changes) {
    if (value === undefined) {
      clear.push(fieldId);
    } else {
      set.push([fieldId, value]);
    }
  }
  return { set: Object.fromEntries(set), clear };
}

function blocked(
  reason: Extract<FormSessionResult, { kind: "blocked" }>["reason"],
): FormSessionResult {
  return { kind: "blocked", reason };
}

function checkpointDetails(checkpointStepId?: string) {
  return checkpointStepId === undefined ? {} : { checkpointStepId };
}

/** Manage one respondent's local editing session against a pinned publication. */
export function createFormSession<const Form extends Definition = Definition>(
  options: FormSessionOptions<Form>,
): FormSession<Form> {
  const {
    initial,
    transport,
    publication,
    persistWriteReference,
    requestId = () => crypto.randomUUID(),
    retryWindowMs = 5 * 60_000,
    onSubscriberError,
  } = options;
  if (
    !Number.isSafeInteger(retryWindowMs) ||
    retryWindowMs < 1 ||
    retryWindowMs > 2_147_483_647_000
  ) {
    throw new RangeError("Expected a retry window in positive whole milliseconds.");
  }
  const existing = "submission" in initial ? initial.submission : null;
  if (existing?.superseded) {
    throw new FormsError("STALE_REVISION", "Resume the successor of this migrated draft.");
  }
  const newDraft = "form" in initial ? initial : null;
  const amendsSubmissionId = newDraft?.amendsSubmissionId;
  const form = copyFrozen("form" in initial ? initial.form : initial.submission.form);
  if (
    publication &&
    (publication.ref.id !== form.id || publication.ref.revisionId !== form.revisionId)
  ) {
    throw new TypeError("The publication must match the form session's pinned revision.");
  }
  const lookupFields = publication && lookupSelectionFields(publication.definition);
  if (options.recovery) {
    assertRecovery(options.recovery);
    if (options.draftMode !== "partial") {
      throw new FormsError("INVALID_REQUEST", "Draft recovery requires partial draft mode.");
    }
  }
  if (options.draftMode === "partial" && !publication) {
    throw new FormsError("INVALID_REQUEST", "Partial saves require a pinned publication.");
  }
  const planner =
    options.draftMode === "partial" && publication
      ? createDraftPlanner(publication.definition, options.customFields)
      : undefined;
  const recovery = options.recovery;
  const predecessor = amendsSubmissionId ?? existing?.amendsSubmissionId;
  // A failed read may conceal an unresolved write. Block editing until it can be read.
  let recoveryPending = recovery
    ? accessRecovery(recovery, () => recovery.storage.getItem(recovery.key)) !== null
    : false;
  let online = true;
  const initialAnswers = newDraft?.answers ?? existing?.answers ?? {};
  const hasInitialAnswers = newDraft !== null && Object.keys(initialAnswers).length > 0;
  const listeners = new Set<() => void>();
  const events = createSessionEvents(form);
  let answers = copyFrozen(initialAnswers);
  let baseline: Answers = newDraft && planner ? Object.freeze({}) : answers;
  let source: FormSessionHydration["source"] = "new";
  if (existing) source = "resume";
  else if (amendsSubmissionId !== undefined) source = "amendment";
  let hydration: FormSessionHydration = Object.freeze({ source, answers });
  let submission = existing ? copyFrozen(existing.ref) : null;
  let finalized = existing?.status === "finalized";
  let erased = false;
  /** The write `abandon()` handed out, until `reconcile()` settles it. */
  let abandoned: Operation | null = null;
  let problem: SubmitFailure | null = null;
  let progress: ProgressPreview | null = null;
  const searches = new Map<string, symbol>();
  let previewGeneration = 0;
  let changes: DraftChanges = new Map(planner && newDraft ? Object.entries(answers) : []);
  let deferred = new Set<string>();
  let outstanding: Operation | null = null;
  let flight: Promise<FormSessionResult> | null = null;
  let notificationPending = false;
  let snapshot = readSnapshot();

  function status(): FormSessionSnapshot["status"] {
    if (erased) return "erased";
    if (finalized) return "finalized";
    if (abandoned) return "reconciling";
    if (outstanding) {
      if (!flight) return "uncertain";
      return outstanding.request.intent === "save" ? "saving" : "finalizing";
    }
    if (problem?.code === "STALE_REVISION") return "conflict";
    return "editing";
  }

  function readSnapshot(): FormSessionSnapshot {
    const unsavedInitialAnswers = submission === null && hasInitialAnswers;
    const pendingChanges =
      changes.size > 0 || outstanding !== null || abandoned !== null || unsavedInitialAnswers;
    const dirty = !finalized && !erased && pendingChanges;
    const plan = planner?.(Object.fromEntries(changes));
    deferred = new Set(plan?.deferred);
    let draftState: FormSessionSnapshot["draftState"] = dirty ? "unsaved" : "clean";
    if (deferred.size && deferred.size === changes.size) {
      draftState = submission ? "partially_saved" : "validation_blocked";
    }

    return Object.freeze({
      form,
      submission,
      answers,
      status: status(),
      hydration,
      dirty,
      draftState,
      draftIssues: plan ? copyFrozen(plan.issues) : Object.freeze([]),
      online,
      recoveryPending,
      problem,
      progress,
    });
  }

  function accessRecovery<T>(journal: DraftRecovery, work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      // A storage observer must never reverse an acknowledged server write.
      queueMicrotask(() => {
        try {
          journal.onError(error);
        } catch (observerError) {
          reportSubscriberError(observerError);
        }
      });
      return undefined;
    }
  }

  function storeEdits(operation: Operation | null, edits: DraftChanges): boolean {
    if (!recovery || recoveryPending) return true;
    return (
      accessRecovery(recovery, () => {
        const request = operation?.request;
        persistDraft(
          recovery,
          form,
          submission,
          predecessor,
          operation?.answers ?? baseline,
          edits,
          operation ? writeReference(operation) : undefined,
          recovery.retainSave &&
            operation &&
            request?.intent === "save" &&
            request.checkpointStepId === undefined &&
            request.requestExpiresAt !== undefined
            ? {
                requestExpiresAt: request.requestExpiresAt,
                ...(request.form
                  ? { set: request.answers, clear: draftChanges(operation.changes).clear }
                  : draftChanges(operation.changes)),
              }
            : undefined,
        );
        return true;
      }) === true
    );
  }

  function refresh(): void {
    const previous = snapshot;
    snapshot = readSnapshot();
    if (previous.answers !== answers || (previous.status !== snapshot.status && !outstanding)) {
      storeEdits(outstanding ?? abandoned, changes);
    }
    if (notificationPending) return;

    notificationPending = true;
    queueMicrotask(() => {
      notificationPending = false;
      const pendingListeners = [...listeners];
      for (const listener of pendingListeners) {
        if (!listeners.has(listener)) continue;
        try {
          const delivery: unknown = listener();
          if (delivery !== undefined) void Promise.resolve(delivery).catch(reportSubscriberError);
        } catch (error) {
          reportSubscriberError(error);
        }
      }
    });
  }

  function reportSubscriberError(error: unknown): void {
    if (!onSubscriberError) return;
    try {
      const reported = onSubscriberError(error);
      if (reported) void Promise.resolve(reported).catch(() => {});
    } catch {
      // A reporting failure must not interrupt the other subscribers.
    }
  }

  function invalidatePreview(): void {
    searches.clear();
    previewGeneration += 1;
    progress = null;
  }

  function collectionTarget() {
    return submission ? { submission, changes: draftChanges(changes) } : { form, answers };
  }

  async function requestPreview(): Promise<FormSessionPreviewResult> {
    if (!transport.preview) return { kind: "unavailable", reason: "unsupported" };
    if (outstanding || abandoned || recoveryPending) return { kind: "unavailable", reason: "busy" };
    if (!online) return { kind: "unavailable", reason: "transport" };
    if (erased) return { kind: "unavailable", reason: "erased" };
    if (finalized) return { kind: "unavailable", reason: "finalized" };
    if (status() === "conflict") return { kind: "unavailable", reason: "conflict" };

    const generation = ++previewGeneration;
    const request = copyFrozen(collectionTarget());
    const expectedSubmission = submission;

    let result: FormSessionPreviewResult;
    try {
      const response = await transport.preview(request);
      result = matchesPreview(response, form, expectedSubmission)
        ? copyFrozen(response)
        : { kind: "unavailable", reason: "transport" };
    } catch {
      result = { kind: "unavailable", reason: "transport" };
    }

    if (generation !== previewGeneration) return { kind: "obsolete" };

    progress = result.kind === "ready" ? result.progress : null;
    refresh();
    return result;
  }

  function updateAnswer(fieldId: string, value: AnswerValue | undefined): void {
    const safeValue = copyFrozen(value);
    if (safeValue === undefined) {
      const next = { ...answers };
      delete next[fieldId];
      answers = Object.freeze(next);
    } else {
      answers = Object.freeze({ ...answers, [fieldId]: safeValue });
    }
    changes.set(fieldId, safeValue);
    invalidatePreview();
    refresh();
  }

  function editsClosed(): boolean {
    // An abandoned finalize may have committed, so an edit made now could never be stored.
    const finalizing = (outstanding ?? abandoned)?.request.intent === "finalize";
    return erased || finalized || finalizing || recoveryPending;
  }

  function editRefusal(): FormsError {
    if (recoveryPending)
      throw new FormsError("INVALID_REQUEST", "Resolve stored draft edits before editing.");
    return erased
      ? new FormsError("SUBMISSION_ERASED", "The submission was erased; answers cannot change.")
      : new FormsError(
          "SUBMISSION_FINALIZED",
          "Answers cannot be edited after finalization has started.",
        );
  }

  function edit(fieldId: string, value: AnswerValue | undefined): void {
    const action = value === undefined ? "clear" : "set";
    if (editsClosed()) {
      events.emit({ type: "answer_edit_blocked", fieldId, action });
      throw editRefusal();
    }
    updateAnswer(fieldId, value);
    events.emit({ type: "answer_edited", fieldId, action });
  }

  function editRepeat(groupPath: readonly [string, ...string[]], change: RepeatEdit): void {
    const groupIds = Object.freeze(groupPath.filter((_id, index) => index % 2 === 0));
    const detail = { groupIds, action: change.op };
    if (editsClosed()) {
      const reason = erased ? "erased" : "finalization";
      events.emit({ type: "repeat_edit_blocked", reason, ...detail });
      throw editRefusal();
    }

    try {
      const rows = editRepeatAnswer(answers, groupPath, change);
      updateAnswer(groupPath[0], rows);
    } catch (error) {
      events.emit({ type: "repeat_edit_blocked", reason: "invalid_edit", ...detail });
      throw error;
    }
    events.emit({ type: "repeat_edited", ...detail });
  }

  function setAnswerAt(path: FormAnswerPath, value: AnswerValue | undefined): void {
    const [root] = path;
    const invalidId = path.some((id, index) => {
      if (index % 2 === 0) return !isAnswerFieldId(id);
      return typeof id !== "string" || id.length === 0;
    });
    if (path.length % 2 !== 1 || invalidId) {
      throw new RangeError("Expected a field path with alternating field and row IDs.");
    }
    if (path.length === 1) {
      edit(root, value);
      return;
    }

    const itemId = path[path.length - 2]!;
    const fieldId = path[path.length - 1]!;
    const groupPath: FormAnswerPath = [root, ...path.slice(1, -2)];
    if (value === undefined) {
      editRepeat(groupPath, { op: "update", itemId, clear: [fieldId] });
    } else {
      editRepeat(groupPath, { op: "update", itemId, set: { [fieldId]: value } });
    }
  }

  function rebase(
    latest: Submission,
    resolutions: DraftRebaseResolutions = {},
  ): FormSessionRebaseResult {
    if (erased) return { kind: "blocked", reason: "erased" };
    if (outstanding || abandoned || recoveryPending)
      return { kind: "blocked", reason: "pending_write" };
    if (
      !submission ||
      latest.ref.id !== submission.id ||
      latest.form.id !== form.id ||
      latest.form.revisionId !== form.revisionId
    ) {
      return { kind: "blocked", reason: "different_draft" };
    }
    if (finalized || latest.status !== "draft") return { kind: "blocked", reason: "finalized" };
    if (!Number.isSafeInteger(latest.ref.version) || latest.ref.version <= submission.version) {
      return { kind: "blocked", reason: "not_newer" };
    }

    if (latest.superseded) {
      problem = { code: "STALE_REVISION" };
      invalidatePreview();
      refresh();
      return { kind: "blocked", reason: "superseded" };
    }

    const serverAnswers = copyFrozen(latest.answers);
    const merged = mergeDraft(baseline, changes, serverAnswers, resolutions, lookupFields);
    if (merged.kind === "conflict") return merged;

    baseline = serverAnswers;
    answers = merged.answers;
    hydration = Object.freeze({ source: "rebase", answers });
    changes = merged.changes;
    submission = copyFrozen(latest.ref);
    problem = null;
    invalidatePreview();
    refresh();
    return { kind: "rebased" };
  }

  function uncertain(operation: Operation, reason?: "retry_window_expired"): FormSessionResult {
    flight = null;
    refresh();
    events.emit({
      type: "write_finished",
      intent: operation.request.intent,
      ...checkpointDetails(operation.request.checkpointStepId),
      outcome: "uncertain",
    });
    return reason ? { kind: "uncertain", reason } : { kind: "uncertain" };
  }

  function writeReference(operation: Operation): FormWriteReference {
    return Object.freeze({
      form: Object.freeze({ id: form.id, revisionId: form.revisionId }),
      idempotencyKey: operation.request.idempotencyKey,
      intent: operation.request.intent,
      ...checkpointDetails(operation.request.checkpointStepId),
    });
  }

  function restoreChanges(operation: Operation): void {
    // Edits made during the request take precedence over the unsent or refused patch.
    for (const [fieldId, value] of operation.changes) {
      if (!changes.has(fieldId)) changes.set(fieldId, value);
    }
  }

  /**
   * The submission, or the receipt this write's key recorded, was erased. Settle for good
   * and drop the local answers: a write with a new key would store the erased data again.
   */
  function dropErased(failure: SubmitFailure): void {
    outstanding = null;
    abandoned = null;
    flight = null;
    erased = true;
    problem = failure;
    changes = new Map();
    answers = Object.freeze({});
    baseline = answers;
    hydration = Object.freeze({ source: hydration.source, answers });
    invalidatePreview();
    refresh();
  }

  function settleErased(
    operation: Operation,
    result: SubmitResult & { kind: "rejected" },
  ): FormSessionResult {
    dropErased(result.problem);
    events.emit({
      type: "write_finished",
      intent: operation.request.intent,
      outcome: "rejected",
      ...checkpointDetails(operation.request.checkpointStepId),
    });
    return result;
  }

  function adoptReceipt(operation: Operation, receipt: Receipt): void {
    // A refusal kept from an earlier attempt of this write no longer applies.
    problem = null;
    submission = receipt.submission;
    baseline = operation.answers;
    finalized = receipt.status === "finalized";
    if (finalized) {
      // Show exactly what was finalized, whatever the session held since.
      answers = operation.answers;
      changes.clear();
    }
  }

  async function send(operation: Operation, retry: boolean): Promise<FormSessionResult> {
    let result: SubmitResult;
    try {
      if (persistWriteReference) await persistWriteReference(writeReference(operation));
      const response = await transport.submit(operation.request);
      if (!isRecognizedResult(response, operation.request)) {
        throw new Error("Unrecognized form submission response.");
      }
      result = copyFrozen(response);
    } catch {
      return uncertain(operation);
    }

    if (result.kind === "rejected" && result.problem.code === "SUBMISSION_ERASED") {
      return settleErased(operation, result);
    }
    if (result.kind === "rejected" && result.problem.code === "SUBMISSION_WINDOW_EXPIRED") {
      return uncertain(operation, "retry_window_expired");
    }
    // A refusal before receipt lookup leaves the original outcome unknown.
    // A key conflict confirms a commit but supplies no draft version. Either
    // way, a fresh key could duplicate that write.
    if (retry && result.kind === "rejected" && leavesRetryUncertain(result.problem.code)) {
      problem = result.problem;
      return uncertain(operation);
    }

    outstanding = null;
    flight = null;
    if (result.kind === "committed") {
      adoptReceipt(operation, result.receipt);
    } else {
      problem = result.problem;
      if (answers !== operation.localAnswers) supersededRefusals.add(problem);
      restoreChanges(operation);
    }
    refresh();
    const intent = operation.request.intent;
    const checkpoint = checkpointDetails(operation.request.checkpointStepId);
    if (result.kind === "committed") {
      events.emit({
        type: "write_finished",
        intent,
        outcome: "committed",
        replayed: result.receipt.replayed,
        ...checkpoint,
      });
    } else {
      events.emit({ type: "write_finished", intent, outcome: "rejected", ...checkpoint });
    }
    return result;
  }

  function dispatch(operation: Operation, retry: boolean): Promise<FormSessionResult> {
    flight = Promise.resolve().then(() => send(operation, retry));
    refresh();
    events.emit({
      type: "write_started",
      intent: operation.request.intent,
      retry,
      ...checkpointDetails(operation.request.checkpointStepId),
    });
    return flight;
  }

  function submissionRequest(
    intent: SubmitRequest["intent"],
    idempotencyKey: string,
    savedAnswers: Answers,
    savedChanges: DraftChanges,
    checkpointStepId?: string,
    expectedPreviewToken?: string,
  ): SubmitRequest {
    const requestExpiresAt = Date.now() + retryWindowMs;
    const target = submission
      ? { submission, changes: draftChanges(savedChanges) }
      : {
          form,
          answers: savedAnswers,
          ...(amendsSubmissionId !== undefined && { amendsSubmissionId }),
        };
    const base = { idempotencyKey, requestExpiresAt };

    if (intent === "save") {
      return { ...target, ...base, intent, ...checkpointDetails(checkpointStepId) };
    }
    if (expectedPreviewToken !== undefined && submission) {
      return {
        submission,
        changes: draftChanges(savedChanges),
        ...base,
        intent,
        expectedPreviewToken,
      };
    }
    return { ...target, ...base, intent };
  }

  function blockWrite(
    action: SubmitRequest["intent"] | "retry" | "checkpoint",
    reason: Extract<FormSessionResult, { kind: "blocked" }>["reason"],
    checkpointStepId?: string,
  ): Promise<FormSessionResult> {
    events.emit({ type: "write_blocked", action, reason, ...checkpointDetails(checkpointStepId) });
    return Promise.resolve(blocked(reason));
  }

  function write(
    intent: "save" | "finalize",
    checkpointStepId?: string,
    expectedPreviewToken?: string,
  ): Promise<FormSessionResult> {
    const action = checkpointStepId === undefined ? intent : "checkpoint";
    if (outstanding) {
      if (!flight) return blockWrite(action, "requires_retry", checkpointStepId);
      if (
        outstanding.request.intent === intent &&
        outstanding.request.checkpointStepId === checkpointStepId &&
        outstanding.request.expectedPreviewToken === expectedPreviewToken
      ) {
        return flight;
      }
      if (
        intent === "save" ||
        expectedPreviewToken !== undefined ||
        outstanding.request.intent === "finalize"
      ) {
        return blockWrite(action, "busy", checkpointStepId);
      }

      return flight.then((result) => {
        if (result.kind !== "committed") return result;
        return write("finalize");
      });
    }
    if (erased) return blockWrite(action, "erased", checkpointStepId);
    if (abandoned || recoveryPending) return blockWrite(action, "reconciling", checkpointStepId);
    if (finalized) return blockWrite(action, "finalized", checkpointStepId);
    if (status() === "conflict") return blockWrite(action, "conflict", checkpointStepId);
    if (expectedPreviewToken !== undefined && !submission) {
      return blockWrite(action, "draft_required");
    }

    if (!online) return blockWrite(action, "offline", checkpointStepId);
    if (deferred.size && (action !== "save" || changes.size === deferred.size)) {
      return blockWrite(action, "incomplete_edits", checkpointStepId);
    }
    const savedChanges = deferred.size ? new Map(changes) : changes;
    const pending: DraftChanges = new Map();
    const savedAnswers = { ...answers };
    for (const id of deferred) {
      pending.set(id, changes.get(id));
      savedChanges.delete(id);
      // A deferred edit must not advance its three-way merge baseline.
      if (submission && Object.hasOwn(baseline, id)) savedAnswers[id] = baseline[id]!;
      else delete savedAnswers[id];
    }
    const request = submissionRequest(
      intent,
      requestId(),
      savedAnswers,
      savedChanges,
      checkpointStepId,
      expectedPreviewToken,
    );
    const operation = {
      localAnswers: answers,
      request: copyFrozen(request),
      changes: savedChanges,
      answers: Object.freeze(savedAnswers),
    };
    if (!storeEdits(operation, pending)) {
      return blockWrite(action, "recovery_unavailable", checkpointStepId);
    }
    outstanding = operation;
    changes = pending;
    problem = null;
    invalidatePreview();
    return dispatch(outstanding, false);
  }

  function applyPatch(base: Answers, patch: DraftChanges): Answers {
    const result = { ...base };
    for (const [id, value] of patch) {
      if (value === undefined) delete result[id];
      else result[id] = value;
    }
    return copyFrozen(result);
  }

  const session: FormSession = {
    async retryRecoveredSave(reference) {
      if (!recovery || !recoveryPending || erased || finalized || outstanding || abandoned)
        return blockWrite("retry", "nothing_to_retry");
      if (!online) return blockWrite("retry", "offline");
      const patch = accessRecovery(recovery, () =>
        readSavedPatch(recovery, snapshot, predecessor, reference),
      );
      if (!patch) return blockWrite("retry", "recovery_unavailable");
      const savedAnswers = applyPatch(baseline, patch.sent);
      const request = submissionRequest("save", reference.idempotencyKey, savedAnswers, patch.sent);
      answers = applyPatch(savedAnswers, patch.remaining);
      // Only a changed, dispatchable edit should restart autosave on refusal.
      // Deferred text may already have been present when the request was sent.
      const remaining = planner?.(Object.fromEntries(patch.remaining));
      const corrected = [...patch.remaining.keys()].some(
        (id) => !remaining?.deferred.includes(id) && !sameValue(savedAnswers[id], answers[id]),
      );
      outstanding = {
        localAnswers: corrected ? savedAnswers : answers,
        request: copyFrozen({ ...request, requestExpiresAt: patch.requestExpiresAt }),
        answers: savedAnswers,
        changes: patch.sent,
      };
      changes = patch.remaining;
      hydration = Object.freeze({ source: hydration.source, answers });
      recoveryPending = false;
      return dispatch(outstanding, true);
    },
    restoreDraftEdits(restoreOptions = {}) {
      if (!recovery || !recoveryPending) return { kind: "empty" };
      const result = accessRecovery(recovery, () =>
        restoreDraftEdits(
          snapshot,
          recovery,
          predecessor,
          restoreOptions,
          (merged, edits) => {
            answers = copyFrozen(merged);
            changes = new Map();
            for (const id of edits.keys()) {
              changes.set(id, Object.hasOwn(answers, id) ? answers[id] : undefined);
            }
            hydration = Object.freeze({ source: hydration.source, answers });
          },
          lookupFields,
        ),
      );
      if (!result) return { kind: "blocked", reason: "recovery_unavailable" };
      if (result.kind === "conflict" || result.kind === "uncertain" || result.kind === "blocked")
        return result;
      recoveryPending = false;
      if (result.kind === "erased") dropErased({ code: "SUBMISSION_ERASED" });
      else refresh();
      return result;
    },
    markErased() {
      if (flight) throw new FormsError("INVALID_REQUEST", "Wait for the active request to settle.");
      recoveryPending = false;
      dropErased({ code: "SUBMISSION_ERASED" });
    },
    setOnline(value) {
      if (online === value) return;
      online = value;
      refresh();
    },
    setEditingValue(path, value) {
      if (!planner)
        throw new FormsError("INVALID_REQUEST", "Editing values require partial draft mode.");
      setAnswerAt(path, value);
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeEvents: events.subscribe,
    recordImpression() {
      events.emit({ type: "impression" });
    },
    recordStepView(stepId) {
      events.emit({ type: "step_viewed", stepId });
    },
    setAnswer: edit,
    clearAnswer: (fieldId) => edit(fieldId, undefined),
    setAnswerAt,
    editRepeat,
    async searchLookup(request) {
      if (
        !transport.lookup ||
        !online ||
        outstanding ||
        abandoned ||
        recoveryPending ||
        erased ||
        finalized ||
        status() === "conflict"
      ) {
        return { kind: "unavailable" };
      }
      const key = JSON.stringify(request.path);
      const current = Symbol();
      searches.set(key, current);
      try {
        const result = await transport.lookup(
          copyFrozen({ ...request, target: collectionTarget() }),
        );
        if (searches.get(key) !== current) return { kind: "obsolete" };
        if (result.kind === "ok" && !isPage(result.value)) return { kind: "unavailable" };
        return copyFrozen(result);
      } catch {
        return searches.get(key) === current ? { kind: "unavailable" } : { kind: "obsolete" };
      } finally {
        if (searches.get(key) === current) searches.delete(key);
      }
    },
    async preview() {
      events.emit({ type: "preview_requested" });
      const result = await requestPreview();
      events.emit({ type: "preview_finished", outcome: result.kind });
      return result;
    },
    rebase(latest, resolutions) {
      const result = rebase(latest, resolutions);
      events.emit({ type: "rebase_finished", outcome: result.kind });
      return result;
    },
    save() {
      events.emit({ type: "write_requested", action: "save" });
      return write("save");
    },
    captureCheckpoint(stepId) {
      events.emit({ type: "write_requested", action: "checkpoint", checkpointStepId: stepId });
      return write("save", stepId);
    },
    finalize(options) {
      events.emit({ type: "write_requested", action: "finalize" });
      return write("finalize", undefined, options?.expectedPreviewToken);
    },
    retry() {
      events.emit({
        type: "write_requested",
        action: "retry",
        ...checkpointDetails(outstanding?.request.checkpointStepId),
      });
      if (flight) return flight;
      if (!outstanding) return blockWrite("retry", "nothing_to_retry");
      if (!online) return blockWrite("retry", "offline");
      return dispatch(outstanding, true);
    },
    abandon() {
      if (!outstanding || flight) return null;
      const operation = outstanding;
      outstanding = null;
      abandoned = operation;
      problem = null;
      refresh();
      return writeReference(operation);
    },
    reconcile(receipt) {
      const operation = abandoned;
      if (!operation) return { kind: "blocked", reason: "nothing_to_reconcile" };
      if (receipt?.status === "erased") {
        dropErased({ code: "SUBMISSION_ERASED" });
        return { kind: "reconciled" };
      }
      if (receipt !== null) {
        const result = { kind: "committed", receipt };
        if (!isRecognizedResult(result, operation.request)) {
          return { kind: "blocked", reason: "mismatch" };
        }
        adoptReceipt(operation, copyFrozen(receipt));
      } else {
        restoreChanges(operation);
      }
      abandoned = null;
      refresh();
      return { kind: "reconciled" };
    },
  };
  // The runtime accepts any answer; the generic only narrows what callers may pass.
  return session as unknown as FormSession<Form>;
}
export { createFormJourney } from "./journey.ts";
export type {
  FormJourney,
  FormJourneyOptions,
  FormJourneySnapshot,
  FormJourneyResult,
} from "./journey.ts";
export type { FormScreen, FormScreenOptions } from "./journey-screens.ts";
export type { FormJourneyEvent } from "./journey-events.ts";
