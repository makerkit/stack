import { BookingError } from "../errors.ts";
import type { TimeValidationReason } from "../errors.ts";

/** Longest input any time parser inspects; longer inputs are rejected before matching. */
export const MAX_TIME_INPUT_LENGTH = 64;

/** Describes an input for `details.value`: strings truncated to 64 chars, finite numbers as strings, other values by type. */
export function describeInput(value: unknown): string {
  if (typeof value === "string") {
    return value.length > MAX_TIME_INPUT_LENGTH ? value.slice(0, MAX_TIME_INPUT_LENGTH) : value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  try {
    if (Object.prototype.toString.call(value) === "[object Date]") {
      return Number.isNaN(Date.prototype.getTime.call(value)) ? "Invalid Date" : "Date";
    }
  } catch {
    // Error details must remain safe even when a caller's tag getter throws.
    return typeof value;
  }
  if (value === null) {
    return "null";
  }
  return typeof value;
}

/** Builds the `VALIDATION_FAILED` error every time parser throws (PRD 04 DEC006). */
export function timeValidationError(
  reason: TimeValidationReason,
  value: unknown,
  message: string,
): BookingError {
  return new BookingError("VALIDATION_FAILED", message, {
    details: { reason, value: describeInput(value) },
  });
}
