import { createErrorGuard, isStackError, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard } from "@makerkit/stack-kit";

/** Stable codes of {@link ConversationsError}. */
export type ConversationsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** The executor supplied to inTransaction is not a host transaction. */
  | "TRANSACTION_REQUIRED"
  /** The conversation does not exist, or the host's `authorize` hook refused the command. */
  | "NOT_FOUND"
  /** A write ran outside READ COMMITTED, so its lock-then-authorize check would read stale rows. */
  | "UNSUPPORTED_ISOLATION";

/** The error every Conversations entry point throws for an expected refusal. */
export class ConversationsError extends StackError<ConversationsErrorCode> {
  override readonly name = "ConversationsError";
}

/** Recognizes a {@link ConversationsError}, also from another loaded copy, and narrows `code`. */
export const isConversationsError: ErrorGuard<ConversationsError> =
  createErrorGuard<ConversationsError>("ConversationsError");

/** Internal: an `INVALID_INPUT` error with the conventional details. */
export function invalidInput(path: string, reason: string): ConversationsError {
  return new ConversationsError("INVALID_INPUT", `Invalid ${path}.`, {
    details: { path, reason },
  });
}

/** Internal: a `NOT_FOUND` error; it does not say whether the conversation exists. */
export function notFound(): ConversationsError {
  return new ConversationsError("NOT_FOUND", "Conversation not found.");
}

export function transactionRequired(): ConversationsError {
  return new ConversationsError(
    "TRANSACTION_REQUIRED",
    "Pass the executor from the host transaction callback.",
  );
}

/** Internal: rethrows the kit's isolation refusal as this library's error. */
export function rethrowIsolation(error: unknown): never {
  if (isStackError(error, "UNSUPPORTED_ISOLATION")) {
    if (error.details.reason === "no_transaction") throw transactionRequired();
    throw new ConversationsError("UNSUPPORTED_ISOLATION", error.message, {
      details: error.details,
      cause: error,
    });
  }
  throw error;
}
