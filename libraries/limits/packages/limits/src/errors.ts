import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { InvalidIdIssue } from "@makerkit/stack-kit";

/** Stable codes of {@link LimitsError}. */
export type LimitsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** Admission would exceed the allowance; `details` holds `{ scope, cap, left }`. */
  | "LIMIT_REACHED"
  /** A request key was reused for a different request, or settled with a different quantity. */
  | "KEY_CONFLICT"
  /** No reservation exists for the request key. */
  | "NOT_FOUND"
  /** A joined mutation needs the shared session identity of the host transaction. */
  | "UNIDENTIFIED_SESSION"
  /** A ledger mutation ran outside READ COMMITTED; `details` holds `{ isolation }`. */
  | "UNSUPPORTED_ISOLATION";

/** The one error class Limits throws. */
export class LimitsError extends StackError<LimitsErrorCode> {
  override readonly name = "LimitsError";
}

/** Recognizes a {@link LimitsError}, also from another loaded copy, and narrows `code`. */
export const isLimitsError = createErrorGuard<LimitsError>("LimitsError");

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): LimitsError {
  return new LimitsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** Internal: the `assertId` failure callback that throws a {@link LimitsError}. */
export function invalidId(issue: InvalidIdIssue): LimitsError {
  return invalidInput(issue.path, issue.reason);
}
