import {
  isFieldId,
  isRecord,
  isScalarAnswer,
  parseCustomAnswer,
  parseRepeatItems,
  parseRepeatEdits,
} from "@makerkit/forms-core";
import { FormsError } from "@makerkit/forms/errors";
import type {
  Answers,
  MultiLookupField,
  DraftRef,
  ErasedReceipt,
  PublishedRef,
  Receipt,
} from "@makerkit/forms";
import type { DraftChanges, DraftRebaseConflict, DraftRebaseResolutions } from "./draft-merge.ts";
import { mergeDraft } from "./draft-merge.ts";
import type { FormSessionSnapshot, FormWriteReference } from "./index.ts";

export interface DraftRecovery {
  /** App-owned storage, scoped to a single verified tenant, collector and editing attempt. */
  readonly storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  readonly key: string;
  readonly ttlMs: number;
  /** Persist ordinary save payloads for explicit retry within the original request window. */
  readonly retainSave?: boolean;
  readonly onError: (error: unknown) => void;
}

export type DraftRestoreResult =
  | { readonly kind: "restored" | "empty" | "expired" | "erased" | "finalized" }
  | {
      readonly kind: "blocked";
      readonly reason: "busy" | "mismatch" | "invalid" | "recovery_unavailable";
    }
  | { readonly kind: "uncertain"; readonly reference: FormWriteReference }
  | DraftRebaseConflict;

interface SavePatch {
  readonly requestExpiresAt: number;
  readonly set: Answers;
  readonly clear: readonly string[];
}
interface Journal {
  readonly retry?: SavePatch;
  readonly form: PublishedRef;
  readonly submission: DraftRef | null;
  readonly predecessor?: string;
  readonly base: Answers;
  readonly set: Answers;
  readonly clear: readonly string[];
  readonly pending?: FormWriteReference;
  readonly expiresAt: number;
}

function validAnswers(value: unknown, editing = false): value is Answers {
  return (
    isRecord(value) &&
    Object.entries(value).every(([id, entry]) => {
      if (!isFieldId(id)) return false;
      // A text edit may exceed the submission limit. It stays local until corrected.
      if (editing && typeof entry === "string") return true;
      if (isScalarAnswer(entry) || parseCustomAnswer(entry)) return true;
      if (!Array.isArray(entry)) return false;
      if (entry.every((item: unknown) => typeof item === "string")) return true;
      const parse = editing ? parseRepeatEdits : parseRepeatItems;
      return parse(entry, [id]).ok;
    })
  );
}

function readJournal(input: string): Journal | null {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !isRecord(value.form) ||
    typeof value.form.id !== "string" ||
    typeof value.form.revisionId !== "string" ||
    (value.predecessor !== undefined && typeof value.predecessor !== "string") ||
    !Number.isSafeInteger(value.expiresAt)
  )
    return null;
  if (
    !validAnswers(value.base) ||
    !validAnswers(value.set, true) ||
    !Array.isArray(value.clear) ||
    !value.clear.every(isFieldId)
  )
    return null;
  const { submission, pending } = value;
  if (
    submission !== null &&
    (!isRecord(submission) ||
      typeof submission.id !== "string" ||
      !Number.isSafeInteger(submission.version))
  )
    return null;
  if (
    pending !== undefined &&
    (!isRecord(pending) ||
      !isRecord(pending.form) ||
      pending.form.id !== value.form.id ||
      pending.form.revisionId !== value.form.revisionId ||
      typeof pending.idempotencyKey !== "string" ||
      (pending.intent !== "save" && pending.intent !== "finalize") ||
      (pending.checkpointStepId !== undefined && typeof pending.checkpointStepId !== "string"))
  )
    return null;
  return value as unknown as Journal;
}

export function assertRecovery(options: DraftRecovery): void {
  if (
    !options.key ||
    !Number.isSafeInteger(options.ttlMs) ||
    options.ttlMs < 1 ||
    options.ttlMs > Number.MAX_SAFE_INTEGER - Date.now()
  ) {
    throw new FormsError(
      "INVALID_REQUEST",
      "Supply a recovery key and a positive lifetime in milliseconds.",
    );
  }
}

/** Only edits outside the in-flight command need replay after its receipt is recovered. */
export function persistDraft(
  recovery: DraftRecovery,
  form: PublishedRef,
  submission: DraftRef | null,
  predecessor: string | undefined,
  baseline: Answers,
  changes: DraftChanges,
  pending?: FormWriteReference,
  retry?: SavePatch,
): void {
  const { key, storage } = recovery;
  if (!pending && !changes.size) {
    storage.removeItem(key);
    return;
  }
  const base: Record<string, Answers[string]> = {};
  const set: Record<string, Answers[string]> = {};
  const clear: string[] = [];
  for (const [id, value] of changes) {
    if (Object.hasOwn(baseline, id)) base[id] = baseline[id]!;
    if (value === undefined) clear.push(id);
    else set[id] = value;
  }
  const journal: Journal = {
    form,
    submission,
    base,
    set,
    clear,
    expiresAt: Date.now() + recovery.ttlMs,
    ...(pending && { pending }),
    ...(recovery.retainSave && retry && { retry }),
    ...(predecessor && { predecessor }),
  };
  // Never overwrite a recoverable pending reference with edits the reader
  // cannot restore, or dispatch a new write without a usable journal.
  const serialized = JSON.stringify(journal);
  if (!readJournal(serialized)) {
    throw new FormsError("INVALID_REQUEST", "The local draft cannot be restored.");
  }
  storage.setItem(key, serialized);
}

export interface DraftRestoreOptions {
  readonly receipt?: {
    readonly reference: FormWriteReference;
    readonly result: Receipt | ErasedReceipt;
  };
  readonly resolutions?: DraftRebaseResolutions;
}

export function restoreDraftEdits(
  current: FormSessionSnapshot,
  recovery: DraftRecovery,
  predecessor: string | undefined,
  options: DraftRestoreOptions,
  apply: (answers: Answers, changes: DraftChanges) => void,
  lookupFields?: ReadonlyMap<string, MultiLookupField>,
): DraftRestoreResult {
  assertRecovery(recovery);
  const { storage, key } = recovery;
  const input = storage.getItem(key);
  if (input === null) return { kind: "empty" };
  const journal = readJournal(input);
  if (!journal) return { kind: "blocked", reason: "invalid" };

  const { form, submission, pending } = journal;
  const mismatch = { kind: "blocked", reason: "mismatch" } as const;
  if (
    form.id !== current.form.id ||
    form.revisionId !== current.form.revisionId ||
    // A finalized amendment no longer carries the draft predecessor.
    // Its submission identity (or the receipt for a new write) must still match.
    (current.status !== "finalized" && journal.predecessor !== predecessor)
  )
    return mismatch;
  if (
    current.status === "finalized" &&
    submission &&
    (submission.id !== current.submission?.id || submission.version >= current.submission.version)
  )
    return mismatch;
  let expected = submission;
  if (journal.expiresAt <= Date.now()) {
    // A timeout cannot settle an outstanding write. Expire the answer data independently.
    if (pending)
      storage.setItem(
        key,
        JSON.stringify({ ...journal, retry: undefined, base: {}, set: {}, clear: [] }),
      );
    else {
      storage.removeItem(key);
      return { kind: "expired" };
    }
  }
  if (pending) {
    const receipt = options.receipt;
    if (!receipt) return { kind: "uncertain", reference: pending };
    const { reference, result } = receipt;
    if (
      reference.idempotencyKey !== pending.idempotencyKey ||
      reference.intent !== pending.intent ||
      reference.checkpointStepId !== pending.checkpointStepId ||
      reference.form.id !== form.id ||
      reference.form.revisionId !== form.revisionId
    )
      return mismatch;
    if (result.status === "erased") {
      storage.removeItem(key);
      return { kind: "erased" };
    }
    if (
      (submission && result.submission.id !== submission.id) ||
      result.submission.version !== (submission?.version ?? 0) + 1 ||
      result.checkpointStepId !== pending.checkpointStepId ||
      result.status !== (pending.intent === "save" ? "draft" : "finalized")
    )
      return mismatch;
    expected = result.submission;
  }
  if (
    expected?.id !== current.submission?.id ||
    (expected && current.submission && expected.version > current.submission.version)
  )
    return mismatch;
  if (current.status === "erased" || current.status === "finalized") {
    storage.removeItem(key);
    return { kind: current.status };
  }
  if (journal.expiresAt <= Date.now()) {
    storage.removeItem(key);
    return { kind: "expired" };
  }

  const edits = patchChanges(journal);
  // Before the first save the journal contains every answer, including prefills.
  // Reapplying today's prefills would resurrect values the respondent cleared.
  if (!expected) {
    apply(journal.set, edits);
    return { kind: "restored" };
  }

  const merged = mergeDraft(
    journal.base,
    edits,
    current.answers,
    options.resolutions ?? {},
    lookupFields,
  );
  if (merged.kind === "conflict") return merged;
  apply(merged.answers, merged.changes);
  if (!merged.changes.size) storage.removeItem(key);
  return { kind: "restored" };
}

function patchChanges(patch: Pick<SavePatch, "set" | "clear">): DraftChanges {
  const result: DraftChanges = new Map(Object.entries(patch.set));
  for (const id of patch.clear) result.set(id, undefined);
  return result;
}

/** Reconstruct only a plain save against the same server baseline. */
export function readSavedPatch(
  recovery: DraftRecovery,
  current: FormSessionSnapshot,
  predecessor: string | undefined,
  reference: FormWriteReference,
) {
  if (!recovery.retainSave) return null;
  const journal = readJournal(recovery.storage.getItem(recovery.key) ?? "");
  if (!journal?.pending || !journal.retry) return null;
  const { pending, retry, form, submission } = journal;
  if (
    pending.intent !== "save" ||
    pending.checkpointStepId !== undefined ||
    reference.intent !== "save" ||
    reference.checkpointStepId !== undefined ||
    pending.idempotencyKey !== reference.idempotencyKey ||
    form.id !== reference.form.id ||
    form.revisionId !== reference.form.revisionId ||
    form.id !== current.form.id ||
    form.revisionId !== current.form.revisionId ||
    journal.predecessor !== predecessor ||
    submission?.id !== current.submission?.id ||
    submission?.version !== current.submission?.version
  )
    return null;
  if (
    !Number.isSafeInteger(retry.requestExpiresAt) ||
    !validAnswers(retry.set) ||
    !Array.isArray(retry.clear) ||
    !retry.clear.every(isFieldId)
  )
    return null;
  const now = Date.now();
  if (journal.expiresAt <= now || retry.requestExpiresAt <= now) return null;
  return {
    requestExpiresAt: retry.requestExpiresAt,
    sent: patchChanges(retry),
    remaining: patchChanges(journal),
  };
}
