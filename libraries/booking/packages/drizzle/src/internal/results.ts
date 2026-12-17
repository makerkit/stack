import { BookingError } from "@makerkit/booking";

/** Removes driver metadata, leaving domain row decoding to the PostgreSQL adapter. */
export function normalizeRows<R>(result: unknown): { rows: R[] } {
  try {
    if (Array.isArray(result)) return { rows: result as R[] };

    if (typeof result === "object" && result !== null) {
      const rows: unknown = Reflect.get(result, "rows");

      if (Array.isArray(rows)) return { rows: rows as R[] };
    }
  } catch {
    // Driver envelopes may have throwing accessors; never retain the raw result.
  }

  throw new BookingError("ADAPTER_ERROR", "Drizzle query result is invalid.", {
    details: { reason: "drizzle_result_invalid", value: "rows" },
  });
}
