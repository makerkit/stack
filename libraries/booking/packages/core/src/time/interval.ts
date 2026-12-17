import type { InstantInput, Interval } from "../types/time.ts";
import { parseInstant } from "./instant.ts";
import { timeValidationError } from "./validation.ts";

/** Parses offset-qualified ISO instants or Dates into a normalized, nonempty half-open interval.
 * Throws with details.reason empty_interval, invalid_interval, invalid_instant, missing_offset, sub_millisecond, or out_of_range. */
export function parseInterval(input: { startsAt: InstantInput; endsAt: InstantInput }): Interval {
  if (typeof input !== "object" || input === null) {
    throw timeValidationError("invalid_interval", input, "Expected an interval object");
  }
  const startsAt = parseInstant(input.startsAt);
  const endsAt = parseInstant(input.endsAt);
  const value = `${startsAt}/${endsAt}`;
  if (startsAt === endsAt) {
    throw timeValidationError("empty_interval", value, "Interval must not be empty");
  }
  if (startsAt > endsAt) {
    throw timeValidationError("invalid_interval", value, "Interval start must precede its end");
  }
  return { startsAt, endsAt };
}
