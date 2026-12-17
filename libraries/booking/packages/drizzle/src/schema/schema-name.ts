import { BookingError } from "@makerkit/booking";

/** Validates the dedicated schema name using the PostgreSQL adapter's identifier policy. */
export function validateSchemaName(value: unknown = "booking"): string {
  if (
    typeof value !== "string" ||
    value.length > 63 ||
    !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value) ||
    /^(?:pg_|information_schema$|public$)/i.test(value)
  ) {
    throw new BookingError("VALIDATION_FAILED", "Invalid dedicated booking schema name.", {
      details: {
        reason: "invalid_schema",
        value: describeSchemaName(value),
      },
    });
  }

  return value;
}

function describeSchemaName(value: unknown): string {
  if (typeof value === "string") {
    return value.slice(0, 64);
  }

  if (value === null) {
    return "null";
  }

  return typeof value;
}
