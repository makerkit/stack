import { invalidInput } from "./errors.ts";

/** A usage period: inclusive `start`, exclusive `end`. */
export type UsagePeriod = { readonly start: Date; readonly end: Date };

/** Maps an instant to the usage period that contains it. Must be deterministic. */
export type UsageWindow = (at: Date) => UsagePeriod;

const day = 86_400_000;

function offsetFormatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    throw invalidInput("timeZone", "unknown_time_zone");
  }
}

// Date.UTC maps years 0–99 to 1900–1999. setUTCFullYear also handles month rollover.
function utcDate(year: number, month: number, date: number): Date {
  const instant = new Date(0);
  instant.setUTCFullYear(year, month, date);
  return instant;
}

/** The wall-clock fields of `at` in the formatter's time zone, as a UTC timestamp. */
function wallClock(format: Intl.DateTimeFormat, at: number): number {
  const fields: Record<string, number> = {};
  let beforeCommonEra = false;
  for (const { type, value } of format.formatToParts(at)) {
    if (type === "era") beforeCommonEra = value === "BC";
    else fields[type] = Number(value);
  }
  // Sampling offsets around January of year 1 reaches December of year 0 (1 BC).
  const year = fields.year ?? 0;
  const local = utcDate(
    beforeCommonEra ? 1 - year : year,
    (fields.month ?? 1) - 1,
    fields.day ?? 1,
  );
  return local.setUTCHours(fields.hour ?? 0, fields.minute ?? 0, fields.second ?? 0);
}

/** Milliseconds the zone is ahead of UTC at `at` (seconds precision, like the IANA data). */
function zoneOffset(format: Intl.DateTimeFormat, at: number): number {
  return wallClock(format, at) - (at - (((at % 1000) + 1000) % 1000));
}

/**
 * The first instant of a local calendar month (month 12 rolls into the next year). A local
 * midnight that a DST jump skips starts at the transition; a midnight that repeats starts at
 * its first occurrence.
 */
function startOfLocalMonth(format: Intl.DateTimeFormat, year: number, month: number): number {
  const wall = utcDate(year, month, 1).getTime();
  const candidates = [wall - zoneOffset(format, wall - day), wall - zoneOffset(format, wall + day)];
  const exact = candidates.filter((instant) => wallClock(format, instant) === wall);
  // No exact candidate means midnight fell into a gap: the offset from before the gap lands
  // on the transition instant, the first one of the day.
  return exact.length > 0 ? Math.min(...exact) : candidates[0]!;
}

/** Built-in usage windows. Pass one as a meter's `window`. */
export const windows = {
  /**
   * Calendar months in an IANA time zone, such as `"UTC"` or `"America/New_York"`. Each month
   * starts at local midnight on the 1st, so its length follows daylight saving time.
   *
   * @throws `LimitsError` `INVALID_INPUT` when the time zone is unknown.
   */
  calendarMonth(timeZone: string): UsageWindow {
    const format = offsetFormatter(timeZone);
    return (at) => {
      const local = new Date(wallClock(format, at.getTime()));
      const year = local.getUTCFullYear();
      const month = local.getUTCMonth();
      return {
        start: new Date(startOfLocalMonth(format, year, month)),
        end: new Date(startOfLocalMonth(format, year, month + 1)),
      };
    };
  },

  /**
   * Back-to-back windows of `ms` milliseconds aligned to the Unix epoch, such as
   * `windows.fixed(86_400_000)` for UTC days.
   *
   * @throws `LimitsError` `INVALID_INPUT` unless `ms` is a positive safe integer.
   */
  fixed(ms: number): UsageWindow {
    if (!Number.isSafeInteger(ms) || ms <= 0) throw invalidInput("ms", "not_positive_integer");
    return (at) => {
      const time = at.getTime();
      const start = time - (((time % ms) + ms) % ms);
      return { start: new Date(start), end: new Date(start + ms) };
    };
  },
} as const;
