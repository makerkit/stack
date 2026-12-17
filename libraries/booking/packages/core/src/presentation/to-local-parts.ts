import { BookingError } from "../errors.ts";
import { isRecord } from "../internal/guards.ts";
import { Temporal } from "../internal/temporal.ts";
import { toEpochMs } from "../time/instant.ts";
import { describeInput, timeValidationError } from "../time/validation.ts";
import { parseTimeZone } from "../time/zone.ts";
import type { InstantInput, PlainDateString, TimeZone, WallTime } from "../types/time.ts";

/** An instant and the explicit viewer zone used to present it. */
export interface ToLocalPartsInput {
  instant: InstantInput;
  timeZone: TimeZone;
}

/** Serializable local fields; the numeric offset distinguishes repeated fall-back times. */
export interface LocalParts {
  /** Local Gregorian date in years 0001–9999. */
  date: PlainDateString;
  /** Local HH:MM from 00:00 through 23:59; never 24:00. */
  time: WallTime;
  /** Local second from 0 through 59. */
  second: number;
  /** Local millisecond from 0 through 999. */
  millisecond: number;
  /** Numeric UTC offset, including historical seconds when present (e.g. +00:09:21). */
  offset: string;
  /** Validated, case-normalized IANA identifier, preserving aliases. */
  timeZone: TimeZone;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Presents an instant in an explicit IANA zone without locale or process-zone formatting.
 * Preserves seconds, milliseconds and the full numeric offset, including both occurrences
 * of a repeated fall-back time. Returns a fresh object and never mutates input.
 * Throws VALIDATION_FAILED with invalid_local_parts_input for malformed wrappers;
 * existing instant/zone parser reasons propagate, and unsupported local years use out_of_range.
 */
export function toLocalParts(input: ToLocalPartsInput): LocalParts {
  if (!isRecord(input)) {
    throw new BookingError("VALIDATION_FAILED", "Expected a local-parts input object", {
      details: { reason: "invalid_local_parts_input", value: describeInput(input) },
    });
  }

  const epochMs = toEpochMs(input.instant);
  const timeZone = parseTimeZone(input.timeZone);

  const local = Temporal.Instant.fromEpochMilliseconds(epochMs).toZonedDateTimeISO(timeZone);
  if (local.year < 1 || local.year > 9999) {
    throw timeValidationError(
      "out_of_range",
      input.instant,
      "Local date must be within years 0001–9999",
    );
  }

  return {
    date: local.toPlainDate().toString(),
    time: `${twoDigits(local.hour)}:${twoDigits(local.minute)}`,
    second: local.second,
    millisecond: local.millisecond,
    offset: local.offset,
    timeZone,
  };
}
