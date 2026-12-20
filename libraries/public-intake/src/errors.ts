import { createErrorGuard, StackError } from "@makerkit/stack-kit";

/** Stable codes of {@link PublicIntakeError}. */
export type PublicIntakeErrorCode =
  /**
   * The guard was configured or called wrongly: a short secret, a bad TTL or rate-limit rule, an
   * empty limiter key, invalid token claims, or a body read before `ingress`. `details` holds
   * `{ path, reason }` and never the value. Respondent input never throws: it is refused.
   */
  "INVALID_INPUT";

/** The one error class Public Intake throws. */
export class PublicIntakeError extends StackError<PublicIntakeErrorCode> {
  override readonly name = "PublicIntakeError";
}

/** Recognizes a {@link PublicIntakeError}, also from another loaded copy, and narrows `code`. */
export const isPublicIntakeError = createErrorGuard<PublicIntakeError>("PublicIntakeError");

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): PublicIntakeError {
  return new PublicIntakeError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}
