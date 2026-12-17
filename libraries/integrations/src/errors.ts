import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard, InvalidIdIssue, StackErrorOptions } from "@makerkit/stack-kit";

/** Stable codes of {@link IntegrationError}. */
export type IntegrationErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** Joining requires the executor passed to the transaction callback. */
  | "TRANSACTION_REQUIRED"
  /** Delivery workers must run outside the publishing transaction. */
  | "ROOT_STORE_REQUIRED"
  /** No subscription or delivery with that ID exists for the tenant. */
  | "NOT_FOUND"
  /** An event ID was reused for a different type or payload. */
  | "EVENT_CONFLICT"
  /** A subscription with that ID already exists for the tenant. */
  | "SUBSCRIPTION_CONFLICT"
  /** A webhook ID was received before with different signed bytes. */
  | "RECEIPT_CONFLICT"
  /** An inbound webhook's signature or timestamp failed verification; `details.reason` says which. */
  | "INVALID_SIGNATURE";

/** The error class every expected Integrations refusal uses. */
export class IntegrationError extends StackError<IntegrationErrorCode> {
  override readonly name = "IntegrationError";

  /** Creates an error with a stable code; `details` must hold no raw input or secrets. */
  constructor(code: IntegrationErrorCode, message: string, options?: StackErrorOptions) {
    super(code, message, options);
  }
}

/** Recognizes an {@link IntegrationError}, including one from another loaded copy. */
export const isIntegrationError: ErrorGuard<IntegrationError> =
  createErrorGuard<IntegrationError>("IntegrationError");

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): IntegrationError {
  return new IntegrationError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** Internal: adapts {@link invalidInput} to `assertId`'s failure callback. */
export function invalidId(issue: InvalidIdIssue): IntegrationError {
  return invalidInput(issue.path, issue.reason);
}

/** Internal: a `NOT_FOUND` error naming the kind of resource. */
export function notFound(resource: "subscription" | "delivery"): IntegrationError {
  return new IntegrationError("NOT_FOUND", `The ${resource} was not found.`, {
    details: { resource },
  });
}
