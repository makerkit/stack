import type { DraftRef, PublishedRef, SubmitRequest } from "@makerkit/forms";
import type { SubmitFailureCode } from "./index.ts";

// "forms": Forms itself answered the command, after finding no commit under its key.
// "key_used": Forms found a commit under the key, which a retried command's earlier
// attempt made: the key now holds a different request (the server re-derived its context).
// SUBMISSION_ERASED settles the session as erased before this classification applies.
// "unverified": the refusal can occur before the receipt lookup, even for a
// Forms error code. It cannot rule out a commit from an earlier attempt.
const rejectionCodes = {
  TRANSACTION_BUSY: "unverified",
  INVALID_REQUEST: "unverified",
  INVALID_DEFINITION: "forms",
  INVALID_CONTEXT: "unverified",
  INVALID_ANSWERS: "forms",
  NOT_FOUND: "forms",
  FORM_KEY_TAKEN: "forms",
  STALE_REVISION: "forms",
  PREVIEW_MISMATCH: "forms",
  PUBLICATION_CONFLICT: "forms",
  SUBMISSION_FINALIZED: "forms",
  COLLECTION_CLOSED: "forms",
  CHECKPOINT_ALREADY_CAPTURED: "forms",
  SUBMISSION_ALREADY_AMENDED: "forms",
  IDEMPOTENCY_CONFLICT: "key_used",
  SUBMISSION_ERASED: "forms",
  SUBMISSION_WINDOW_EXPIRED: "forms",
  UNSUPPORTED_POLICY: "forms",
  UNSUPPORTED_STORE_FEATURE: "forms",
  UNSUPPORTED_TRANSACTION_ISOLATION: "forms",
  ATTACHMENT_VERIFIER_REQUIRED: "forms",
  LOOKUP_VERIFIER_REQUIRED: "forms",
  UNSUPPORTED_DEFINITION: "forms",
  EXTENSION_FAILED: "forms",
  ACCEPTANCE_REFUSED: "forms",
  SCHEMA_MISMATCH: "forms",
  FORBIDDEN: "unverified",
  UNAUTHENTICATED: "unverified",
  METHOD_NOT_ALLOWED: "unverified",
  PAYLOAD_TOO_LARGE: "unverified",
  UNSUPPORTED_MEDIA_TYPE: "unverified",
  REQUEST_REJECTED: "unverified",
} satisfies Record<SubmitFailureCode, "forms" | "key_used" | "unverified">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isIssueList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (issue: unknown) =>
        isRecord(issue) &&
        typeof issue.code === "string" &&
        isStringList(issue.path) &&
        optionalString(issue.checkId) &&
        optionalString(issue.reason),
    )
  );
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/** Whether `problem` is a well-formed refusal with a code this client knows. */
export function isRecognizedRejection(problem: unknown): boolean {
  return (
    isRecord(problem) &&
    typeof problem.code === "string" &&
    Object.hasOwn(rejectionCodes, problem.code) &&
    optionalString(problem.reason) &&
    (problem.issues === undefined || isIssueList(problem.issues))
  );
}

/**
 * A retry settles only when the refusal rules out an earlier commit under this key.
 */
export function leavesRetryUncertain(code: SubmitFailureCode): boolean {
  return rejectionCodes[code] !== "forms";
}

export function isRecognizedResult(result: unknown, request: SubmitRequest): boolean {
  if (!isRecord(result)) return false;
  if (result.kind === "rejected") return isRecognizedRejection(result.problem);
  if (result.kind !== "committed" || !isRecord(result.receipt)) return false;

  const receipt = result.receipt;
  if (!isRecord(receipt.submission) || typeof receipt.replayed !== "boolean") return false;

  const { id, version } = receipt.submission;
  const expectedStatus = request.intent === "save" ? "draft" : "finalized";
  const expectedVersion = (request.submission?.version ?? 0) + 1;
  return (
    receipt.status === expectedStatus &&
    receipt.checkpointStepId === request.checkpointStepId &&
    optionalString(receipt.outcomeId) &&
    typeof id === "string" &&
    id.length > 0 &&
    Number.isSafeInteger(version) &&
    version === expectedVersion &&
    (!request.submission || id === request.submission.id)
  );
}

function hasFieldLists(row: Record<string, unknown>): boolean {
  if (!isStringList(row.fieldIds) || !isStringList(row.requiredFieldIds)) return false;

  const options = row.availableOptionIds;
  return options === undefined || (isRecord(options) && Object.values(options).every(isStringList));
}

function isRepeatItem(value: unknown): boolean {
  return (
    isRecord(value) &&
    isStringList(value.path) &&
    hasFieldLists(value) &&
    isCalculationMap(value.calculations, "number") &&
    isCalculationMap(value.decimalCalculations, "string")
  );
}

function isStep(value: unknown): boolean {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.complete !== "boolean") {
    return false;
  }
  if (!hasFieldLists(value) || (value.issues !== undefined && !isIssueList(value.issues))) {
    return false;
  }
  const { repeatItems } = value;
  return (
    repeatItems === undefined || (Array.isArray(repeatItems) && repeatItems.every(isRepeatItem))
  );
}

function isCalculationMap(value: unknown, type: "number" | "string"): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => {
    if (type === "number") return typeof entry === "number" && Number.isFinite(entry);
    return typeof entry === "string";
  });
}

export function matchesPreview(
  result: unknown,
  form: PublishedRef,
  submission: DraftRef | null,
): boolean {
  if (!isRecord(result)) return false;
  if (result.kind === "rejected") return isRecognizedRejection(result.problem);
  if (result.kind !== "ready" || !isRecord(result.progress)) return false;

  const progress = result.progress;
  if (
    !isRecord(progress.form) ||
    progress.form.id !== form.id ||
    progress.form.revisionId !== form.revisionId
  ) {
    return false;
  }

  const validProgress =
    typeof progress.complete === "boolean" &&
    typeof progress.canSave === "boolean" &&
    isIssueList(progress.draftIssues) &&
    (progress.issues === undefined || isIssueList(progress.issues)) &&
    optionalString(progress.outcomeId) &&
    isCalculationMap(progress.calculations, "number") &&
    isCalculationMap(progress.decimalCalculations, "string") &&
    Array.isArray(progress.steps) &&
    progress.steps.every(isStep);
  if (!validProgress) return false;

  if (!submission) return progress.submission === undefined;
  return (
    isRecord(progress.submission) &&
    progress.submission.id === submission.id &&
    progress.submission.version === submission.version
  );
}
