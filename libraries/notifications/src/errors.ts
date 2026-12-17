import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard, InvalidIdIssue, StackErrorOptions } from "@makerkit/stack-kit";

/** Stable codes of {@link NotificationsError}. */
export type NotificationsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** A publication reused an event key for different content. */
  | "CONFLICT"
  /** A root executor was passed to `inTransaction` instead of the transaction callback's executor. */
  | "TRANSACTION_REQUIRED"
  /** Delivery was requested on a transaction-bound store. */
  | "ROOT_STORE_REQUIRED"
  /** No notification with that ID exists for the recipient. */
  | "NOT_FOUND";

/** The error class every expected Notifications refusal uses. */
export class NotificationsError extends StackError<NotificationsErrorCode> {
  override readonly name = "NotificationsError";

  /** Creates an error with a stable code; `details` must hold no raw input or personal data. */
  constructor(code: NotificationsErrorCode, message: string, options?: StackErrorOptions) {
    super(code, message, options);
  }
}

/** Recognizes a {@link NotificationsError}, including one from another loaded copy. */
export const isNotificationsError: ErrorGuard<NotificationsError> =
  createErrorGuard<NotificationsError>("NotificationsError");

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): NotificationsError {
  return new NotificationsError("INVALID_INPUT", `Invalid ${path}.`, {
    details: { path, reason },
  });
}

/** Internal: adapts {@link invalidInput} to `assertId`'s failure callback. */
export function invalidId(issue: InvalidIdIssue): NotificationsError {
  return invalidInput(issue.path, issue.reason);
}
