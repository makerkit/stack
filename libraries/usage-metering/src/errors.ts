import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { InvalidIdIssue } from "@makerkit/stack-kit";

/** Stable codes of {@link UsageMeteringError}. */
export type UsageMeteringErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** Joining requires the executor passed to the transaction callback. */
  | "TRANSACTION_REQUIRED"
  /** The key was already recorded with another quantity, time or adjustment target. */
  | "KEY_CONFLICT";

/** The one error class Usage Metering throws. */
export class UsageMeteringError extends StackError<UsageMeteringErrorCode> {
  override readonly name = "UsageMeteringError";
}

/** Recognizes a {@link UsageMeteringError}, also from another loaded copy, and narrows `code`. */
export const isUsageMeteringError = createErrorGuard<UsageMeteringError>("UsageMeteringError");

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): UsageMeteringError {
  return new UsageMeteringError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** Internal: the `assertId` failure callback. */
export function invalidId(issue: InvalidIdIssue): UsageMeteringError {
  return invalidInput(issue.path, issue.reason);
}
