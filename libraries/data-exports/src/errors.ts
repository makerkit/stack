import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard, InvalidIdIssue } from "@makerkit/stack-kit";

/** Stable codes of {@link DataExportsError}. */
export type DataExportsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** Joining requires the executor from the host transaction callback. */
  | "TRANSACTION_REQUIRED"
  /**
   * The export does not exist, expired, was cancelled, or the caller may not see it. A denial
   * by the `authorize` hook carries a `FORBIDDEN` error with the hook's reason as `cause`.
   */
  | "NOT_FOUND"
  /** The `authorize` hook denied access. Only ever the `cause` of `NOT_FOUND`. */
  | "FORBIDDEN"
  /** The request ID is taken by a different export. */
  | "KEY_CONFLICT"
  /** The export has not finished, or failed; `details.status` says which. */
  | "NOT_READY"
  /**
   * `readPage` returned a page the SDK cannot store; `details.reason` says why. `advance`
   * reports it as the `code` of a `failed` result rather than throwing it.
   */
  | "INVALID_PAGE"
  /**
   * One page renders to more than 1 MiB of CSV. `advance` reports it as the `code` of a
   * `retry` or `failed` result rather than throwing it.
   */
  | "PAGE_TOO_LARGE";

/** The one error class `@makerkit/data-exports` throws. */
export class DataExportsError extends StackError<DataExportsErrorCode> {
  override readonly name = "DataExportsError";
}

/** Recognizes a {@link DataExportsError}, across loaded copies, and narrows `code`. */
export const isDataExportsError: ErrorGuard<DataExportsError> =
  createErrorGuard<DataExportsError>("DataExportsError");

/** Internal: an `INVALID_INPUT` error with `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): DataExportsError {
  return new DataExportsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** Internal: the `fail` callback for `assertId`. */
export function invalidId(issue: InvalidIdIssue): DataExportsError {
  return invalidInput(issue.path, issue.reason);
}
