import { createErrorGuard, StackError } from "@makerkit/stack-kit";

/** The stable code of every {@link PostgresStorageError}. */
export type PostgresStorageErrorCode = "STORAGE_FAILURE";

// Serialization failures and deadlocks roll the transaction back and succeed when retried.
const RETRYABLE_SQL_STATES = new Set(["40001", "40P01"]);

/**
 * A database failure safe to include in application diagnostics. `details` holds the
 * `operation` and the PostgreSQL SQLSTATE when the driver reported one, never SQL text,
 * bind parameters or the driver's message. The driver's error stays available as `cause`
 * for server logs; `toJSON()` omits it.
 */
export class PostgresStorageError extends StackError<PostgresStorageErrorCode> {
  readonly operation: "statement" | "transaction";
  readonly sqlState: string | undefined;
  override readonly name = "PostgresStorageError";

  constructor(
    operation: "statement" | "transaction",
    sqlState: string | undefined,
    options: { readonly cause?: unknown } = {},
  ) {
    super("STORAGE_FAILURE", `Forms PostgreSQL ${operation} failed.`, {
      details: sqlState === undefined ? { operation } : { operation, sqlState },
      retryable: sqlState !== undefined && RETRYABLE_SQL_STATES.has(sqlState),
      cause: options.cause,
    });
    this.operation = operation;
    this.sqlState = sqlState;
  }
}

/** Recognizes a {@link PostgresStorageError}, across loaded package copies. */
export const isPostgresStorageError =
  createErrorGuard<PostgresStorageError>("PostgresStorageError");

/**
 * The SQLSTATE of a PostgreSQL server error. node-postgres, postgres.js and PGlite all set
 * `severity` on those; Node system errors such as `EPIPE` also carry a five-letter `code`.
 */
function sqlStateOf(error: Error): string | undefined {
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  if (typeof severity !== "string") return undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function storageError(
  operation: PostgresStorageError["operation"],
  error: unknown,
): PostgresStorageError {
  let current = error;
  // Drivers such as Drizzle wrap the original PostgreSQL error.
  for (let depth = 0; depth < 4; depth++) {
    if (!(current instanceof Error)) break;

    const sqlState = sqlStateOf(current);
    if (sqlState !== undefined)
      return new PostgresStorageError(operation, sqlState, { cause: error });
    current = current.cause;
  }
  return new PostgresStorageError(operation, undefined, { cause: error });
}
