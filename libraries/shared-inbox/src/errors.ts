import { isConversationsError } from "@makerkit/conversations";
import { createErrorGuard, isStackError, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard } from "@makerkit/stack-kit";

/** Unwind all staged writes before returning a normal command refusal. */
export class CommandConflict extends Error {
  readonly status: "stale" | "route_conflict" | "draft_decided";

  constructor(status: CommandConflict["status"]) {
    super("The inbox command lost its write condition.");
    this.status = status;
  }
}

/** Stable codes of {@link SharedInboxError}. */
export type SharedInboxErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** The executor supplied to inTransaction is not a host transaction. */
  | "TRANSACTION_REQUIRED"
  /** A host callback tried to start an inbox command on its own executor. */
  | "NESTED_COMMAND"
  /**
   * The ticket, conversation, draft or delivery does not exist, or `authorize` (or Conversations'
   * own hook) refused the command. Reads return `null` instead.
   */
  | "NOT_FOUND"
  /** The SDK's review policy refused: a draft's author may not approve or reject it. */
  | "FORBIDDEN"
  /** A provider reference is already bound or the reply already has a delivery. */
  | "CONFLICT"
  /** A write ran outside READ COMMITTED, so its lock-then-authorize check would read stale rows. */
  | "UNSUPPORTED_ISOLATION";

/** The error every Shared Inbox entry point throws for an expected refusal. */
export class SharedInboxError extends StackError<SharedInboxErrorCode> {
  override readonly name = "SharedInboxError";
}

/** Recognizes a {@link SharedInboxError}, also from another loaded copy, and narrows `code`. */
export const isSharedInboxError: ErrorGuard<SharedInboxError> =
  createErrorGuard<SharedInboxError>("SharedInboxError");

/** Internal: an `INVALID_INPUT` error with the conventional details. */
export function invalidInput(path: string, reason: string): SharedInboxError {
  return new SharedInboxError("INVALID_INPUT", `Invalid ${path}.`, {
    details: { path, reason },
  });
}

/** Internal: a `NOT_FOUND` error; it does not say whether the ticket exists. */
export function notFound(): SharedInboxError {
  return new SharedInboxError("NOT_FOUND", "Ticket not found.");
}

/**
 * Internal: rethrows any `ConversationsError` as this library's error with the same code and
 * details, so callers of the inbox only ever handle `SharedInboxError`.
 */
export function rethrowConversationsError(error: unknown): never {
  if (isConversationsError(error)) {
    throw new SharedInboxError(error.code, error.message, {
      details: error.details,
      cause: error,
    });
  }
  throw error;
}

export function transactionRequired(): SharedInboxError {
  return new SharedInboxError(
    "TRANSACTION_REQUIRED",
    "Pass the executor from the host transaction callback.",
  );
}

/** Internal: rethrows the kit's isolation refusal as this library's error. */
export function rethrowIsolation(error: unknown): never {
  if (isStackError(error, "UNSUPPORTED_ISOLATION")) {
    if (error.details.reason === "no_transaction") throw transactionRequired();
    throw new SharedInboxError("UNSUPPORTED_ISOLATION", error.message, {
      details: error.details,
      cause: error,
    });
  }
  throw error;
}

export function deliveryConflict(): SharedInboxError {
  return new SharedInboxError(
    "CONFLICT",
    "The reply or provider reference already has a delivery.",
  );
}
