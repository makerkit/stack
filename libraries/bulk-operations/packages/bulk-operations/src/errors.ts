import { createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { ErrorGuard, InvalidIdIssue } from "@makerkit/stack-kit";

/** Stable codes of {@link BulkOperationsError}. */
export type BulkOperationsErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** The run does not exist in this tenant. */
  | "NOT_FOUND"
  /** Only the actor who started a preview run may confirm it. */
  | "FORBIDDEN"
  /** The selection matched more records than `maxItems`. Nothing was created. */
  | "TOO_MANY_ITEMS"
  /** The operation must run in a transaction, but the executor cannot open one. */
  | "TRANSACTION_REQUIRED"
  /**
   * An action or enqueue callback tried to start a bulk write with its own executor.
   * It would wait forever for the calling operation. Only the unwrapped `tx` is recognized.
   */
  | "NESTED_BATCH"
  /**
   * A joined write needs an object identity at `tx[sqlSession]` to serialize savepoints on
   * its connection. Copy the identity onto wrappers or set one on a hand-written executor.
   */
  | "UNIDENTIFIED_SESSION"
  /**
   * Stored state disagrees with the operation: a checkpoint names items that are not pending,
   * or an action returned an unknown outcome. The transaction must roll back.
   */
  | "STATE_MISMATCH";

/** The one error class `@makerkit/bulk-operations` throws. */
export class BulkOperationsError extends StackError<BulkOperationsErrorCode> {
  override readonly name = "BulkOperationsError";
}

/** Recognizes a {@link BulkOperationsError}, across loaded copies, and narrows `code`. */
export const isBulkOperationsError: ErrorGuard<BulkOperationsError> =
  createErrorGuard<BulkOperationsError>("BulkOperationsError");

/** Internal: an `INVALID_INPUT` error with `{ path, reason }` details. */
export function invalidInput(path: string, reason: string): BulkOperationsError {
  return new BulkOperationsError("INVALID_INPUT", `Invalid ${path}.`, {
    details: { path, reason },
  });
}

/** Internal: the `fail` callback for `assertId`. */
export function invalidId(issue: InvalidIdIssue): BulkOperationsError {
  return invalidInput(issue.path, issue.reason);
}

// Recognizes refusals thrown by another loaded copy of this package.
const refusalBrand = Symbol.for("@makerkit/bulk-operations/RefuseItem");

/**
 * Throw inside a mutation to roll back that item's savepoint and settle it as `refused` with
 * a stable `code`. The `refuse(code)` helper passed to `mutate` throws one with the
 * vocabulary's type. It is a control signal, not a failure: the batch continues.
 */
export class RefuseItem<const Code extends string = string> extends Error {
  override readonly name = "RefuseItem";
  readonly code: Code;

  constructor(code: Code) {
    super(`Item refused: ${code}`);
    this.code = code;
    Object.defineProperty(this, refusalBrand, { value: true });
  }
}

/** Recognizes a {@link RefuseItem}, including one from another loaded copy. */
export function isRefuseItem(error: unknown): error is RefuseItem {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { [refusalBrand]?: unknown })[refusalBrand] === true &&
    typeof (error as { code?: unknown }).code === "string"
  );
}
