/** A value that survives `JSON.stringify` and `JSON.parse` unchanged. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;

/** A JSON object whose values are all {@link JsonValue}s. */
export type JsonObject = { readonly [key: string]: JsonValue };

/** Options accepted by the {@link StackError} constructor. */
export interface StackErrorOptions {
  /**
   * Machine-readable context. It is deep-copied through JSON, so it must hold no raw input
   * values, secrets or personal data. Unserializable details become `{ unserializable: true }`.
   */
  details?: JsonObject;
  /** Marks a transient failure the caller may retry unchanged. Defaults to `false`. */
  retryable?: boolean;
  /** The underlying failure. Kept for local debugging and never serialized. */
  cause?: unknown;
}

/** The client transport shape of a {@link StackError}: no stack and no cause. */
export interface StackErrorJSON<Code extends string = string, Name extends string = string> {
  name: Name;
  code: Code;
  message: string;
  details: JsonObject;
  retryable: boolean;
}

/**
 * Brand shared by every loaded copy of this package. `Symbol.for` returns the same symbol
 * across bundles and realms, so guards keep working when an app loads two copies.
 */
const stackErrorBrand = Symbol.for("@makerkit/stack-kit/StackError");

const unserializable: JsonObject = Object.freeze({ unserializable: true });

function copyDetails(details: JsonObject): JsonObject {
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(details));
  } catch {
    return unserializable;
  }
  // A toJSON hook can turn an object into a scalar or an array.
  return typeof copy === "object" && copy !== null && !Array.isArray(copy)
    ? (copy as JsonObject)
    : unserializable;
}

/**
 * Base class of every Stack library error.
 *
 * Each library declares `class <Lib>Error extends StackError<<Lib>ErrorCode>` and overrides
 * `name` with its class name as a literal, so `name` survives minification and
 * {@link createErrorGuard} can tell libraries apart across loaded copies.
 *
 * @example
 * ```ts
 * type ApprovalsErrorCode = "NOT_FOUND" | "INVALID_INPUT";
 * class ApprovalsError extends StackError<ApprovalsErrorCode> {
 *   override readonly name = "ApprovalsError";
 * }
 * ```
 */
export class StackError<Code extends string = string> extends Error {
  /** The class name. Subclasses override it with a string literal. */
  override readonly name: string = "StackError";
  /** Stable `UPPER_SNAKE` code. Message wording is not part of the contract. */
  readonly code: Code;
  /** JSON-safe context, deep-copied at construction. */
  readonly details: JsonObject;
  /** Whether the failure is transient and the operation may be retried unchanged. */
  readonly retryable: boolean;

  /** Creates an error and deep-copies `details` through JSON. */
  constructor(code: Code, message: string, options: StackErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.details = copyDetails(options.details ?? {});
    this.retryable = options.retryable ?? false;
    Object.defineProperty(this, stackErrorBrand, { value: true });
  }

  /** Returns the transport fields with a fresh copy of `details`, without `stack` or `cause`. */
  toJSON(): StackErrorJSON<Code> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: copyDetails(this.details),
      retryable: this.retryable,
    };
  }
}

function hasBrand(error: unknown): error is StackError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { [stackErrorBrand]?: unknown })[stackErrorBrand] === true
  );
}

/** Recognizes any {@link StackError}, including subclasses and errors from other loaded copies. */
export function isStackError(error: unknown): error is StackError;
/** Recognizes a {@link StackError} with the given code and narrows `code`. */
export function isStackError<const Code extends string>(
  error: unknown,
  code: Code,
): error is StackError<Code>;
export function isStackError(error: unknown, code?: string): error is StackError {
  return hasBrand(error) && (code === undefined || error.code === code);
}

/** A type guard for one library's error class, returned by {@link createErrorGuard}. */
export interface ErrorGuard<E extends StackError> {
  /** Recognizes the library's error, across loaded copies. */
  (error: unknown): error is E;
  /** Recognizes the library's error with the given code and narrows `code`. */
  <const Code extends E["code"]>(error: unknown, code: Code): error is E & { readonly code: Code };
}

/**
 * Builds a library's `is<Lib>Error(error, code?)` guard. It checks the shared brand and the
 * error's `name` instead of `instanceof`, so it recognizes errors thrown by another loaded
 * copy of the library.
 *
 * @param name The class name the library's error sets as `name`.
 * @example
 * ```ts
 * export const isApprovalsError = createErrorGuard<ApprovalsError>("ApprovalsError");
 * ```
 */
export function createErrorGuard<E extends StackError>(name: E["name"]): ErrorGuard<E> {
  return ((error: unknown, code?: string) =>
    hasBrand(error) &&
    error.name === name &&
    (code === undefined || error.code === code)) as ErrorGuard<E>;
}

/**
 * Codes of the errors this package throws itself. Libraries map them to their own codes
 * where a caller should see the library's error class instead.
 */
export type StackKitErrorCode =
  /** A runtime argument failed validation; `details` holds `{ path, reason }`. */
  | "INVALID_INPUT"
  /** A PostgreSQL schema name is malformed or reserved. */
  | "INVALID_SCHEMA"
  /** An applied migration's stored checksum or name differs from the code's. */
  | "MIGRATION_CHECKSUM_MISMATCH"
  /** The ledger has gaps, unknown versions or malformed rows for the namespace. */
  | "MIGRATION_HISTORY_INVALID"
  /** A pending migration's SQL failed; the whole run rolled back. The driver error is the cause. */
  | "MIGRATION_FAILED"
  /** The schema already holds objects but no migration ledger, so migrate will not adopt it. */
  | "SCHEMA_UNMANAGED"
  /** `baseline` named a schema that is missing or holds no objects, so nothing was recorded. */
  | "BASELINE_SCHEMA_EMPTY"
  /** The installed schema lacks migrations this code requires. */
  | "SCHEMA_OUTDATED"
  /** The executor is not in a transaction, or its transaction does not run at READ COMMITTED. */
  | "UNSUPPORTED_ISOLATION"
  /** A transaction-bound executor was used after its transaction settled. */
  | "TRANSACTION_CLOSED"
  /** The database rolled back a transaction the caller asked to commit. */
  | "TRANSACTION_ROLLED_BACK"
  /** The driver failed while beginning, ending or cleaning up a transaction. */
  | "DATABASE_ERROR"
  /** A sender marked a delivery failure as permanent; see {@link PermanentFailure}. */
  | "PERMANENT_FAILURE";

/** Internal: creates an `INVALID_INPUT` error with the conventional `{ path, reason }` details. */
export function invalidInput(
  path: string,
  reason: string,
  message?: string,
): StackError<"INVALID_INPUT"> {
  return new StackError("INVALID_INPUT", message ?? `Invalid ${path}.`, {
    details: { path, reason },
  });
}
