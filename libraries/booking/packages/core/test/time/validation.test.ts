import { describe, expect, it } from "vite-plus/test";
import { isBookingError } from "../../src/errors.ts";
import {
  MAX_TIME_INPUT_LENGTH,
  describeInput,
  timeValidationError,
} from "../../src/time/validation.ts";

describe("time validation helper", () => {
  it("truncates long strings and describes non-strings by type", () => {
    expect(describeInput("x".repeat(100))).toHaveLength(MAX_TIME_INPUT_LENGTH);
    expect(describeInput("short")).toBe("short");
    expect(describeInput(new Date(0))).toBe("Date");
    expect(describeInput(new Date(Number.NaN))).toBe("Invalid Date");
    expect(describeInput(null)).toBe("null");
    expect(describeInput(42)).toBe("42");
    expect(describeInput({ a: 1 })).toBe("object");
  });

  it("builds a VALIDATION_FAILED BookingError with reason and value", () => {
    const error = timeValidationError(
      "missing_offset",
      "2026-12-01T09:00",
      "Instant needs an offset",
    );
    expect(isBookingError(error, "VALIDATION_FAILED")).toBe(true);
    expect(error.toJSON().details).toEqual({ reason: "missing_offset", value: "2026-12-01T09:00" });
  });
});
