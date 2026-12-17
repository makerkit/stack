import { Temporal } from "../internal/temporal.ts";
import type { TimeZone } from "../types/time.ts";
import { MAX_TIME_INPUT_LENGTH, timeValidationError } from "./validation.ts";

const IANA_TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const GMT_BACKWARD_LINK = /^GMT[+-]0$/i;
const OFFSET_TIME_ZONE = /^(?:(?:GMT|UTC|UT))?[+-]\d{1,2}(:?\d{2})?$/i;

/**
 * Parses an IANA name, kept as given (only case-normalized); offsets are rejected.
 * Accepts IANA backward links `GMT+0`, `GMT-0`, and `GMT0`.
 * Date-time strings and annotations are not names.
 * Etc/GMT signs invert UTC offsets (`Etc/GMT+5` = UTC−05:00).
 * Throws with `details.reason` `invalid_time_zone` or `offset_time_zone`.
 */
export function parseTimeZone(input: string): TimeZone {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > MAX_TIME_INPUT_LENGTH ||
    input.trim() !== input
  ) {
    throw timeValidationError(
      "invalid_time_zone",
      input,
      "Expected an unpadded IANA time-zone name",
    );
  }

  if (OFFSET_TIME_ZONE.test(input) && !GMT_BACKWARD_LINK.test(input)) {
    throw timeValidationError(
      "offset_time_zone",
      input,
      "UTC offsets are not IANA time-zone names",
    );
  }

  if (!IANA_TIME_ZONE.test(input)) {
    throw timeValidationError("invalid_time_zone", input, "Expected an IANA time-zone name");
  }

  // Building any zoned date both validates the name against the IANA database and
  // returns its case-normalized `timeZoneId`; the date itself is irrelevant.
  // The shape check above matters here: Temporal also parses ISO date-time strings
  // and offsets as zones, but a name that passed it always resolves to itself.
  let resolved: string;

  try {
    resolved = Temporal.ZonedDateTime.from({
      year: 2000,
      month: 1,
      day: 1,
      timeZone: input,
    }).timeZoneId;
  } catch {
    throw timeValidationError("invalid_time_zone", input, "Unknown IANA time-zone name");
  }

  return resolved;
}

/** Checks an IANA name using `parseTimeZone` rules; returns false for invalid names or offsets, never throws. */
export function isValidTimeZone(input: unknown): input is TimeZone {
  try {
    parseTimeZone(input as string);
    return true;
  } catch {
    return false;
  }
}
