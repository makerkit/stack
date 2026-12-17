import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { InvalidIdIssue } from "@makerkit/stack-kit";

/** Stable codes of {@link EntitlementsError}. */
export type EntitlementsErrorCode =
  /**
   * A catalog, subscription, override or clock value is malformed, belongs to another tenant,
   * or conflicts with another record; `details` holds `{ path, reason }`.
   */
  "INVALID_INPUT";

/** The one error class Entitlements throws. */
export class EntitlementsError extends StackError<EntitlementsErrorCode> {
  override readonly name = "EntitlementsError";
}

/** Recognizes an {@link EntitlementsError}, also from another loaded copy, and narrows `code`. */
export const isEntitlementsError = createErrorGuard<EntitlementsError>("EntitlementsError");

/** Internal: an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): EntitlementsError {
  return new EntitlementsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** Internal: the `assertId` failure callback. */
export function invalidId(issue: InvalidIdIssue): EntitlementsError {
  return invalidInput(issue.path, issue.reason);
}
