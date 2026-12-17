import { BookingError } from "@makerkit/booking";

/** The sanitized failure for a database error, retaining no driver diagnostics. */
export function driverError(): BookingError {
  return new BookingError("ADAPTER_ERROR", "Booking database operation failed.", {
    details: { reason: "driver_error", value: "database" },
  });
}

function isQueryWrapper(error: unknown): error is { cause: unknown } {
  if (typeof error !== "object" || error === null) return false;

  const wrapper = error as Record<string, unknown>;
  const constructor = wrapper.constructor;
  const name = typeof constructor === "function" ? constructor.name : undefined;

  // Drizzle 0.45 leaves Error.name unchanged, so recognize its constructor name too.
  if (wrapper.name !== "DrizzleQueryError" && name !== "DrizzleQueryError") return false;
  if (typeof wrapper.code === "string") return false;

  return (
    Object.hasOwn(wrapper, "query") &&
    typeof wrapper.query === "string" &&
    Object.hasOwn(wrapper, "params") &&
    Array.isArray(wrapper.params) &&
    Object.hasOwn(wrapper, "cause")
  );
}

/** Privately unwraps at most eight known wrappers for delegated diagnostic handling. */
export function unwrapQueryError(error: unknown): unknown {
  const seen = new Set<unknown>();
  let current = error;

  try {
    for (let depth = 0; depth <= 8; depth += 1) {
      if (current instanceof BookingError) return current;

      if (!isQueryWrapper(current)) return current;

      if (depth === 8 || seen.has(current)) return driverError();

      seen.add(current);
      current = current.cause;
    }
  } catch {
    // A hostile proxy or cause getter must not replace the sanitized failure.
  }

  return driverError();
}
