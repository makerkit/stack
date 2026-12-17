import type { PlainDateString, WallTime } from "../types/time.ts";
import { MAX_TIME_INPUT_LENGTH, timeValidationError } from "./validation.ts";

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Days in a Gregorian month; `month` must already be within 1–12. */
function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }

  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }

  return 31;
}

/** Accepts real Gregorian `YYYY-MM-DD` dates in years 0001–9999; throws `details.reason: invalid_date`. */
export function parsePlainDate(input: string): PlainDateString {
  if (
    typeof input !== "string" ||
    input.length > MAX_TIME_INPUT_LENGTH ||
    input.length !== 10 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input)
  ) {
    throw timeValidationError(
      "invalid_date",
      input,
      "Expected a Gregorian date in YYYY-MM-DD format",
    );
  }

  const year = Number(input.slice(0, 4));
  const month = Number(input.slice(5, 7));
  const day = Number(input.slice(8, 10));

  if (year === 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw timeValidationError(
      "invalid_date",
      input,
      "Expected a real Gregorian date in years 0001–9999",
    );
  }
  return input;
}

/** Enables `24:00` as an end-only `HH:MM` time; parsing can throw `invalid_wall_time` or `end_only_time` in `details.reason`. */
export interface ParseWallTimeOptions {
  allowEndOfDay?: boolean;
}

/** Accepts `HH:MM` (00:00–23:59), plus `24:00` when enabled; throws `details.reason: invalid_wall_time` or `end_only_time`. */
export function parseWallTime(input: string, options?: ParseWallTimeOptions): WallTime {
  if (
    typeof input !== "string" ||
    input.length > MAX_TIME_INPUT_LENGTH ||
    input.length !== 5 ||
    !/^\d{2}:\d{2}$/.test(input)
  ) {
    throw timeValidationError(
      "invalid_wall_time",
      input,
      "Expected a wall-clock time in HH:MM format",
    );
  }
  if (input === "24:00") {
    if (options?.allowEndOfDay === true) return input;
    throw timeValidationError("end_only_time", input, "24:00 is allowed only as an end time");
  }
  if (Number(input.slice(0, 2)) > 23 || Number(input.slice(3, 5)) > 59) {
    throw timeValidationError(
      "invalid_wall_time",
      input,
      "Expected a wall-clock time from 00:00 to 23:59",
    );
  }
  return input;
}
