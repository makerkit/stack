import { createErrorGuard, isStackError, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard } from "@makerkit/stack-kit";

/** Stable codes of {@link ChangeHistoryError}. */
export type ChangeHistoryErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** Joining requires the executor from the host transaction callback. */
  | "TRANSACTION_REQUIRED"
  /** An idempotency key was reused for a different request. */
  | "IDEMPOTENCY_CONFLICT"
  /** A write ran outside READ COMMITTED, where its key claim and locks read stale rows. */
  | "UNSUPPORTED_ISOLATION";

/** The error every Change History entry point throws for an expected refusal. */
export class ChangeHistoryError extends StackError<ChangeHistoryErrorCode> {
  override readonly name = "ChangeHistoryError";
}

/** Recognizes a {@link ChangeHistoryError}, also from another loaded copy, and narrows `code`. */
export const isChangeHistoryError: ErrorGuard<ChangeHistoryError> =
  createErrorGuard<ChangeHistoryError>("ChangeHistoryError");

/** Internal: an `INVALID_INPUT` error with the conventional details. */
export function invalidInput(path: string, reason: string): ChangeHistoryError {
  return new ChangeHistoryError("INVALID_INPUT", `Invalid ${path}.`, {
    details: { path, reason },
  });
}

export function transactionRequired(): ChangeHistoryError {
  return new ChangeHistoryError(
    "TRANSACTION_REQUIRED",
    "Pass the executor from the host transaction callback.",
  );
}

export function idempotencyConflict(): ChangeHistoryError {
  return new ChangeHistoryError(
    "IDEMPOTENCY_CONFLICT",
    "The key was used for a different request.",
  );
}

/** Internal: rethrows the kit's isolation refusal as this library's error. */
export function rethrowIsolation(error: unknown): never {
  if (isStackError(error, "UNSUPPORTED_ISOLATION")) {
    if (error.details.reason === "no_transaction") throw transactionRequired();
    throw new ChangeHistoryError("UNSUPPORTED_ISOLATION", error.message, {
      details: error.details,
      cause: error,
    });
  }
  throw error;
}
