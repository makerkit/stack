import { Temporal } from "../internal/temporal.ts";
import type { MsRange } from "../intervals/merge.ts";
import type { PlainDateString, TimeZone, WallTime, WallTimeInterval } from "../types/time.ts";

/** Compatible disambiguation: gap times shift forward by the gap; overlaps take the earlier occurrence. */
function wallTimeToEpochMs(date: Temporal.PlainDate, time: WallTime, timeZone: TimeZone): number {
  return date.toPlainDateTime(time).toZonedDateTime(timeZone, { disambiguation: "compatible" })
    .epochMilliseconds;
}

/** `24:00` is the next date's actual start of day, which is not always local midnight. */
function endOfDayEpochMs(date: Temporal.PlainDate, timeZone: TimeZone): number {
  return date.add({ days: 1 }).toZonedDateTime(timeZone).epochMilliseconds;
}

/**
 * Projects a validated wall interval on its nominal local date into milliseconds.
 * Ordinary endpoints use compatible disambiguation: gaps shift forward by their
 * length, and overlaps choose the earlier occurrence. `24:00` uses the next
 * date's actual start of day. Returns null only when mapped end <= mapped start.
 * Internal expansion seam; definition validation and supported-year checks belong
 * to the calling expansion pipeline. No input is mutated.
 */
export function projectWallInterval(input: {
  date: PlainDateString;
  timeZone: TimeZone;
  interval: WallTimeInterval;
}): MsRange | null {
  const { timeZone, interval } = input;
  const date = Temporal.PlainDate.from(input.date);

  const startMs = wallTimeToEpochMs(date, interval.start, timeZone);
  const endMs =
    interval.end === "24:00"
      ? endOfDayEpochMs(date, timeZone)
      : wallTimeToEpochMs(date, interval.end, timeZone);

  return endMs <= startMs ? null : { startMs, endMs };
}
