import { createErrorGuard, isStackError, StackError } from "@makerkit/stack-kit";
import type { InvalidIdIssue } from "@makerkit/stack-kit";

/**
 * Stable codes of {@link ImportsError}. Messages are not part of the contract.
 *
 * Problems with one row are not errors: the row is rejected with a `DiagnosticCode`
 * and the import goes on. These codes stop the whole operation.
 */
export type ImportsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** The import definition is malformed; `details` holds `{ path, reason }`. */
  | "DEFINITION_INVALID"
  /** The run was staged under another definition or revision. Stage a new run. */
  | "DEFINITION_CHANGED"
  /**
   * No run with this ID exists for the tenant, or `authorize` denied an operation on it; a
   * denial's cause is a `FORBIDDEN` error with `details: { operation, reason }`.
   */
  | "RUN_NOT_FOUND"
  /**
   * `authorize` denied `stage`, which creates the run; the cause is a `FORBIDDEN` error with
   * `details: { operation, reason }`, and is also how a denial is recorded on `RUN_NOT_FOUND`.
   */
  | "FORBIDDEN"
  /** The tenant already staged a run with this ID; run IDs are never reused. */
  | "RUN_EXISTS"
  /** Another Imports operation is still using this transaction's session. */
  | "TRANSACTION_BUSY"
  /** A joined executor did not provide a shared session identity. */
  | "UNIDENTIFIED_SESSION"
  /** `runBatch` was called before `preview` planned the run. */
  | "PREVIEW_REQUIRED"
  /** A CSV source is not well-formed; `details` holds `{ source, record, reason }`. */
  | "CSV_MALFORMED"
  /** A CSV header is missing, repeats a name or lacks a mapped column; `details` holds `{ source, reason }`. */
  | "CSV_HEADER_INVALID"
  /** A host callback returned a value the engine cannot accept; `details` holds `{ reason }`. */
  | "HOST_CONTRACT_VIOLATION"
  /** The migration ledger has no such run (`@makerkit/imports/migration`). */
  | "MIGRATION_RUN_NOT_FOUND"
  /** `runBatch` ran outside READ COMMITTED, where its tenant lock would not order writers. */
  | "UNSUPPORTED_ISOLATION";

/** The error class `@makerkit/imports` throws for expected refusals. */
export class ImportsError extends StackError<ImportsErrorCode> {
  override readonly name = "ImportsError";
}

/** Recognizes an {@link ImportsError}, also one from another loaded copy, and narrows `code`. */
export const isImportsError = createErrorGuard<ImportsError>("ImportsError");

/** `INVALID_INPUT` with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): ImportsError {
  return new ImportsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** The `fail` callback for `assertId`, so ID refusals are {@link ImportsError}s. */
export function invalidId(issue: InvalidIdIssue): ImportsError {
  return invalidInput(issue.path, issue.reason);
}

/** Rethrows the kit's isolation refusal as this library's error. */
export function rethrowIsolation(error: unknown): never {
  if (isStackError(error, "UNSUPPORTED_ISOLATION")) {
    throw new ImportsError("UNSUPPORTED_ISOLATION", error.message, {
      details: error.details,
      cause: error,
    });
  }
  throw error;
}
