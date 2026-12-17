import { BookingError } from "@makerkit/booking";
import { isStackError } from "@makerkit/stack-kit";

/** Private driver diagnostics; never include these fields in a public error. */
export interface NormalizedDriverError {
  readonly code: string | null;
  readonly constraint: string | null;
}

function stringField(error: unknown, key: string): string | null {
  try {
    if ((typeof error !== "object" || error === null) && typeof error !== "function") {
      return null;
    }
    const value: unknown = Reflect.get(error, key);
    return typeof value === "string" ? value : null;
  } catch {
    // A thrown value may contain getters or proxy traps that themselves throw.
    return null;
  }
}

/** Extracts SQLSTATE and either supported constraint spelling without retaining the throw. */
export function normalizeDriverError(error: unknown): NormalizedDriverError {
  return {
    code: stringField(error, "code"),
    constraint: stringField(error, "constraint") ?? stringField(error, "constraint_name"),
  };
}

/** Deadlock (40P01) and serialization failure (40001) abort the whole transaction. */
export function isTransactionAbortCode(code: string | null): boolean {
  return code === "40P01" || code === "40001";
}

/** Recognizes only the booking allocation exclusion violation as a command conflict. */
export function isAllocationConflict(error: NormalizedDriverError): boolean {
  return error.code === "23P01" && error.constraint === "allocations_no_overlap";
}

/** Creates the sanitized fallback for an unexpected driver failure, retaining no raw cause. */
export function driverError(): BookingError {
  return new BookingError("ADAPTER_ERROR", "Booking database operation failed.", {
    details: { reason: "driver_error", value: "database" },
  });
}

/**
 * Maps a failure of an owned transaction to a sanitized BookingError. The shared executors
 * report a COMMIT that PostgreSQL turned into a rollback (after a swallowed statement
 * failure) as `TRANSACTION_ROLLED_BACK`; it keeps its own reason so callers can tell it apart.
 */
export function transactionError(error: unknown): BookingError {
  if (isStackError(error, "TRANSACTION_ROLLED_BACK")) {
    return new BookingError("ADAPTER_ERROR", "Booking transaction was rolled back.", {
      details: { reason: "transaction_rolled_back", value: "transaction" },
    });
  }
  return driverError();
}

/** A definite transaction abort requires the owner to retry the entire unit of work. */
export function concurrencyError(): BookingError {
  return new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Booking transaction must be retried.", {
    details: { reason: "transaction_retry_exhausted", value: "transaction" },
    retryable: true,
  });
}
