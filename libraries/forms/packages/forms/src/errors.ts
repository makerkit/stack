import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { StackErrorOptions } from "@makerkit/stack-kit";
import type { Issue } from "@makerkit/forms-core";

export type FormsErrorCode =
  | "TRANSACTION_BUSY"
  | "INVALID_REQUEST"
  | "INVALID_DEFINITION"
  | "INVALID_CONTEXT"
  | "INVALID_ANSWERS"
  | "NOT_FOUND"
  | "FORM_KEY_TAKEN"
  | "STALE_REVISION"
  | "PREVIEW_MISMATCH"
  | "PUBLICATION_CONFLICT"
  | "SUBMISSION_FINALIZED"
  | "COLLECTION_CLOSED"
  | "CHECKPOINT_ALREADY_CAPTURED"
  | "SUBMISSION_ALREADY_AMENDED"
  | "IDEMPOTENCY_CONFLICT"
  | "SUBMISSION_ERASED"
  | "SUBMISSION_WINDOW_EXPIRED"
  | "UNSUPPORTED_POLICY"
  | "UNSUPPORTED_STORE_FEATURE"
  | "UNSUPPORTED_TRANSACTION_ISOLATION"
  | "ATTACHMENT_VERIFIER_REQUIRED"
  | "LOOKUP_VERIFIER_REQUIRED"
  | "UNSUPPORTED_DEFINITION"
  | "EXTENSION_FAILED"
  | "ACCEPTANCE_REFUSED"
  /** The installed PostgreSQL schema does not match this release; see `details.reason`. */
  | "SCHEMA_MISMATCH";

/**
 * The error every Forms package throws for expected refusals. `code` is stable; `issues`
 * lists answer or definition problems by path and code, never by value.
 */
export class FormsError extends StackError<FormsErrorCode> {
  override readonly name = "FormsError";
  readonly issues: readonly Issue[];

  constructor(
    code: FormsErrorCode,
    message: string,
    issues: readonly Issue[] = [],
    options: StackErrorOptions = {},
  ) {
    super(code, message, options);
    this.issues = issues;
  }
}

/** Recognizes a {@link FormsError} (optionally with `code`), across loaded package copies. */
export const isFormsError = createErrorGuard<FormsError>("FormsError");

/** Thrown by an acceptance policy to refuse a finalization with an application reason. */
export class AcceptanceRefused extends FormsError {
  readonly reason: string;

  constructor(reason: string) {
    super("ACCEPTANCE_REFUSED", "The application declined the submission.");
    this.reason = reason;
  }
}
