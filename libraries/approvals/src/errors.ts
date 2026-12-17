import { createErrorGuard, isStackError, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard } from "@makerkit/stack-kit";

/** Stable codes of {@link ApprovalsError}. */
export type ApprovalsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** A stored decision is missing from the configured workflow. */
  | "INCOMPATIBLE_DEFINITION"
  /** Joining requires the executor from the host transaction callback. */
  | "TRANSACTION_REQUIRED"
  /** The approval does not exist, or the host's `authorize` hook refused the operation. */
  | "NOT_FOUND"
  /** A policy the SDK enforces refused it: self-review, or a reviewer other than the assignee. */
  | "FORBIDDEN"
  /** An idempotency key was reused for a different request or mutation. */
  | "KEY_CONFLICT"
  /** The approval already has a decision, so it accepts no further assignment or decision. */
  | "ALREADY_DECIDED"
  /** A transition ran outside READ COMMITTED, where its lock-then-authorize check reads stale rows. */
  | "UNSUPPORTED_ISOLATION";

/** The error every Approvals entry point throws for an expected refusal. */
export class ApprovalsError extends StackError<ApprovalsErrorCode> {
  override readonly name = "ApprovalsError";
}

/** Recognizes an {@link ApprovalsError}, also from another loaded copy, and narrows `code`. */
export const isApprovalsError: ErrorGuard<ApprovalsError> =
  createErrorGuard<ApprovalsError>("ApprovalsError");

/** Internal: an `INVALID_INPUT` error with the conventional details. */
export function invalidInput(path: string, reason: string): ApprovalsError {
  return new ApprovalsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

export function transactionRequired(): ApprovalsError {
  return new ApprovalsError(
    "TRANSACTION_REQUIRED",
    "Pass the executor from the host transaction callback.",
  );
}

/** Internal: rethrows the kit's isolation refusal as this library's error. */
export function rethrowIsolation(error: unknown): never {
  if (isStackError(error, "UNSUPPORTED_ISOLATION")) {
    if (error.details.reason === "no_transaction") throw transactionRequired();
    throw new ApprovalsError("UNSUPPORTED_ISOLATION", error.message, {
      details: error.details,
      cause: error,
    });
  }
  throw error;
}
