import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard, InvalidIdIssue, StackErrorOptions } from "@makerkit/stack-kit";

/** Stable codes of {@link FilesError}. */
export type FilesErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /**
   * The file does not exist, belongs to another tenant or actor, or the caller may not see it.
   * A denial by the `authorize` hook carries a `FORBIDDEN` error with the hook's reason as
   * `cause`.
   */
  | "NOT_FOUND"
  /** The `authorize` hook denied access. Only ever the `cause` of `NOT_FOUND`. */
  | "FORBIDDEN"
  /**
   * The request does not match the file's state or declaration, or another writer moved it on.
   * Retryable when a reservation lost a race.
   */
  | "CONFLICT"
  /** The upload session, the unclaimed lifetime or the file itself has ended. */
  | "EXPIRED"
  /** Storage does not hold every part of the declared size yet. Resume and send the rest. */
  | "INCOMPLETE"
  /**
   * The stored bytes did not match the declaration, or the upload policy rejected them;
   * `details.reason` says which. The file is scheduled for deletion.
   */
  | "VERIFICATION_FAILED"
  /** The stored object is not the one this file recorded, so it is never served. */
  | "SOURCE_CHANGED"
  /** `claim` and `release` must commit with the host's record: call them on `inTransaction(tx)`. */
  | "TRANSACTION_REQUIRED";

/** The error class `@makerkit/files` throws for refusals of its own rules. */
export class FilesError extends StackError<FilesErrorCode> {
  override readonly name = "FilesError";
}

/** Recognizes a {@link FilesError}, across loaded copies, and narrows `code`. */
export const isFilesError: ErrorGuard<FilesError> = createErrorGuard<FilesError>("FilesError");

/** Stable codes of {@link StorageError}. */
export type StorageErrorCode =
  /** The object store could not be reached or answered with a server error. Retryable. */
  | "STORAGE_UNAVAILABLE"
  /** The object store refused the request, for example a bad signature or a missing upload. */
  | "STORAGE_REJECTED"
  /** The object store answered with a response the adapter cannot trust. */
  | "STORAGE_INVALID_RESPONSE";

/**
 * Failures of the object store, thrown by the R2 adapter and the browser transfer.
 * `details.status` holds the HTTP status when there is one.
 */
export class StorageError extends StackError<StorageErrorCode> {
  override readonly name = "StorageError";
}

/** Recognizes a {@link StorageError}, across loaded copies, and narrows `code`. */
export const isStorageError: ErrorGuard<StorageError> =
  createErrorGuard<StorageError>("StorageError");

/** Internal: the storage error for an unsuccessful HTTP status. */
export function storageStatusError(status: number, action: string): StorageError {
  const unavailable = status >= 500 || status === 429 || status === 408;
  return new StorageError(
    unavailable ? "STORAGE_UNAVAILABLE" : "STORAGE_REJECTED",
    `Object storage refused ${action} (${status}).`,
    { details: { status, action }, retryable: unavailable },
  );
}

/** Internal: the object store could not be reached for `action`. */
export function storageUnreachable(action: string, cause: unknown): StorageError {
  return new StorageError("STORAGE_UNAVAILABLE", "Object storage is unreachable.", {
    details: { action },
    retryable: true,
    cause,
  });
}

/** Internal: a storage response the adapter cannot trust. */
export function invalidStorageResponse(reason: string): StorageError {
  return new StorageError("STORAGE_INVALID_RESPONSE", "Object storage sent an invalid response.", {
    details: { reason },
  });
}

/** Internal: a {@link FilesError} with the code as its message. */
export function filesError(code: FilesErrorCode, options?: StackErrorOptions): FilesError {
  return new FilesError(code, messages[code], options);
}

const messages: Record<FilesErrorCode, string> = {
  INVALID_INPUT: "Invalid input.",
  NOT_FOUND: "The file was not found.",
  FORBIDDEN: "The authorize hook denied access.",
  CONFLICT: "The file is in another state.",
  EXPIRED: "The file has expired.",
  INCOMPLETE: "The upload is missing parts.",
  VERIFICATION_FAILED: "The uploaded bytes failed verification.",
  SOURCE_CHANGED: "The stored object changed.",
  TRANSACTION_REQUIRED: "Bind a host transaction with inTransaction(tx).",
};

/** Internal: an `INVALID_INPUT` error with `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): FilesError {
  return new FilesError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** Internal: the `fail` callback for `assertId`. */
export function invalidId(issue: InvalidIdIssue): FilesError {
  return invalidInput(issue.path, issue.reason);
}
