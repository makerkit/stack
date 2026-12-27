import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard, InvalidIdIssue } from "@makerkit/stack-kit";

/** Stable codes for expected messaging refusals. */
export type MessagingErrorCode =
  | "INVALID_INPUT"
  | "CONFLICT"
  | "ELIGIBILITY_FAILED"
  | "PROVIDER_UNKNOWN"
  | "TRANSACTION_REQUIRED"
  | "UNSUPPORTED_ISOLATION"
  | "ROOT_STORE_REQUIRED";

export class MessagingError extends StackError<MessagingErrorCode> {
  override readonly name = "MessagingError";
}

export const isMessagingError: ErrorGuard<MessagingError> =
  createErrorGuard<MessagingError>("MessagingError");

/**
 * The sender guarantees the provider never received the request.
 * Throw only before submission, never on timeout or ambiguous acknowledgement.
 */
export class MessageNotSentError extends StackError<"MESSAGE_NOT_SENT"> {
  override readonly name = "MessageNotSentError";

  constructor(message = "The message was not submitted.") {
    super("MESSAGE_NOT_SENT", message, { retryable: true });
  }
}

export const isMessageNotSentError: ErrorGuard<MessageNotSentError> =
  createErrorGuard<MessageNotSentError>("MessageNotSentError");

/** Only throw when this channel definitively cannot accept the message. */
export class ChannelUnavailableError extends StackError<"CHANNEL_UNAVAILABLE"> {
  override readonly name = "ChannelUnavailableError";

  constructor() {
    super("CHANNEL_UNAVAILABLE", "The channel cannot accept this message.");
  }
}

export const isChannelUnavailableError: ErrorGuard<ChannelUnavailableError> =
  createErrorGuard<ChannelUnavailableError>("ChannelUnavailableError");

/** Definite provider refusal. Never use this for timeouts or missing acknowledgements. */
export class MessageRejectedError extends StackError<"MESSAGE_REJECTED"> {
  override readonly name = "MessageRejectedError";
  readonly providerCode: string;
  constructor(providerCode: string) {
    super("MESSAGE_REJECTED", "The provider refused the message.");
    this.providerCode = safeProviderCode(providerCode);
  }
}

// Bad diagnostics must not lose a definite refusal.
export function safeProviderCode(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,54}$/u.test(value)
    ? value
    : "REJECTED";
}
export const isMessageRejectedError: ErrorGuard<MessageRejectedError> =
  createErrorGuard<MessageRejectedError>("MessageRejectedError");

export function invalidInput(path: string, reason: string): MessagingError {
  return new MessagingError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

export function invalidId({ path, reason }: InvalidIdIssue): MessagingError {
  return invalidInput(path, reason);
}

export function rootRequired(): MessagingError {
  return new MessagingError(
    "ROOT_STORE_REQUIRED",
    "Run the worker on a root store outside any transaction.",
  );
}
