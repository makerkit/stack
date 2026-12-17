import { BookingError } from "../errors.ts";
import type { ValidationFailedReason } from "../errors.ts";
import { describeInput } from "../time/validation.ts";

/** Recognizes non-null objects other than arrays, including objects with custom prototypes. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Creates validation errors with a caller-specific message and bounded reason/value details. */
export function createInvalidInputError<Reason extends ValidationFailedReason>(
  message: string,
): (reason: Reason, value: unknown) => BookingError<"VALIDATION_FAILED"> {
  return (reason, value) => {
    return new BookingError("VALIDATION_FAILED", message, {
      details: { reason, value: describeInput(value) },
    });
  };
}
