import { BookingError } from "@makerkit/booking";
import { isStackError } from "@makerkit/stack-kit";
import { validateSchemaName as validateStackSchemaName } from "@makerkit/stack-kit/sql";

/** The schema Booking installs into when the consumer names none. */
export const defaultSchema = "booking";

/**
 * Validates a dedicated PostgreSQL schema identifier with the shared Stack rule, preserving
 * its case. Reports Booking's `VALIDATION_FAILED` so adapter callers see one error class.
 */
export function validateSchemaName(value: unknown = defaultSchema): string {
  try {
    return validateStackSchemaName(value, defaultSchema);
  } catch (error) {
    if (!isStackError(error, "INVALID_SCHEMA")) throw error;
    // The kit reason (`not_string`, `malformed`, `reserved`) never echoes the rejected name.
    const kitReason = error.details.reason;
    throw new BookingError("VALIDATION_FAILED", "Invalid dedicated booking schema name.", {
      details: {
        reason: "invalid_schema",
        value: typeof kitReason === "string" ? kitReason : "malformed",
        path: ["schema"],
      },
    });
  }
}

/** Returns a validated, double-quoted schema identifier for use in SQL. */
export function quoteSchemaName(value?: string): string {
  return `"${validateSchemaName(value)}"`;
}
