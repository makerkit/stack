import type { Instant, InstantInput } from "../types/time.ts";
import { MAX_TIME_INPUT_LENGTH, timeValidationError } from "./validation.ts";

const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|[+-]\d{2}:\d{2})$/;
const WITHOUT_OFFSET = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

// Epoch milliseconds of 0001-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z.
const MIN_MS = -62135596800000;
const MAX_MS = 253402300799999;

interface InstantFields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  fraction: string;
  offset: string;
}

function validateEpochMs(ms: number, input: unknown): number {
  if (!Number.isInteger(ms)) {
    throw timeValidationError(
      "invalid_instant",
      input,
      "Instant must have finite integer milliseconds",
    );
  }
  if (ms < MIN_MS || ms > MAX_MS) {
    throw timeValidationError("out_of_range", input, "Instant must be within UTC years 0001–9999");
  }
  return ms;
}

function matchInstantFields(input: string): InstantFields {
  const match = INSTANT.exec(input);

  // `$` can match before a final newline: require the entire match as well.
  if (match === null || match[0] !== input) {
    const reason = WITHOUT_OFFSET.exec(input)?.[0] === input ? "missing_offset" : "invalid_instant";
    throw timeValidationError(
      reason,
      input,
      "Instant requires a strict date-time and explicit offset",
    );
  }

  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? "0"),
    fraction: match[7] ?? "",
    offset: match[8]!,
  };
}

function assertFieldRanges(fields: InstantFields, input: string): void {
  const { year, month, day, hour, minute, second, fraction } = fields;

  if (fraction.length > 3) {
    throw timeValidationError(
      "sub_millisecond",
      input,
      "Instant precision must not exceed milliseconds",
    );
  }

  if (year === 0) {
    throw timeValidationError("out_of_range", input, "Year 0000 is outside the supported range");
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw timeValidationError(
      "invalid_instant",
      input,
      "Instant has invalid calendar or clock fields",
    );
  }
}

/** Epoch ms of the fields read as UTC wall-clock time, before applying the offset. */
function utcFieldsToEpochMs(fields: InstantFields, input: string): number {
  const { year, month, day, hour, minute, second, fraction } = fields;

  // `setUTCFullYear` avoids `Date.UTC`'s mapping of years 0–99 onto 1900–1999.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, Number(fraction.padEnd(3, "0")));

  // An impossible day such as 02-30 rolls over into the next month.
  if (date.getUTCMonth() !== month - 1) {
    throw timeValidationError("invalid_instant", input, "Instant has an impossible calendar date");
  }

  return date.getTime();
}

function offsetToMinutes(offset: string, input: string): number {
  if (offset === "Z" || offset === "z") {
    return 0;
  }

  const hours = Number(offset.slice(1, 3));
  const minutes = Number(offset.slice(4, 6));
  if (hours > 23 || minutes > 59) {
    throw timeValidationError("invalid_instant", input, "Instant has an invalid UTC offset");
  }

  const sign = offset[0] === "+" ? 1 : -1;
  return (hours * 60 + minutes) * sign;
}

/** Parses `YYYY-MM-DDTHH:MM[:SS[.fff]]` with Z/offset, or Date, into UTC with milliseconds.
 * Throws with details.reason invalid_instant, missing_offset, sub_millisecond, or out_of_range. */
export function parseInstant(input: InstantInput): Instant {
  return new Date(toEpochMs(input)).toISOString();
}

/** Converts `YYYY-MM-DDTHH:MM[:SS[.fff]]` with Z/offset, or Date, into epoch milliseconds.
 * Throws with details.reason invalid_instant, missing_offset, sub_millisecond, or out_of_range. */
export function toEpochMs(input: InstantInput): number {
  let tag: string;

  try {
    tag = Object.prototype.toString.call(input);
  } catch {
    throw timeValidationError("invalid_instant", input, "Expected an instant string or Date");
  }

  if (tag === "[object Date]") {
    let ms: number;

    try {
      ms = Date.prototype.getTime.call(input);
    } catch {
      throw timeValidationError("invalid_instant", input, "Expected a valid Date");
    }

    return validateEpochMs(ms, input);
  }

  if (typeof input !== "string" || input.length > MAX_TIME_INPUT_LENGTH) {
    throw timeValidationError(
      "invalid_instant",
      input,
      "Expected a bounded instant string or Date",
    );
  }

  const fields = matchInstantFields(input);
  assertFieldRanges(fields, input);

  const wallClockMs = utcFieldsToEpochMs(fields, input);
  const offsetMinutes = offsetToMinutes(fields.offset, input);

  return validateEpochMs(wallClockMs - offsetMinutes * 60_000, input);
}

/** Formats finite integer epoch milliseconds within UTC years 0001–9999 as `YYYY-MM-DDTHH:MM:SS.sssZ`.
 * Throws with details.reason invalid_instant for non-integers, or out_of_range for unsupported years. */
export function fromEpochMs(ms: number): Instant {
  return new Date(validateEpochMs(ms, ms)).toISOString();
}
