import { clip } from "../intervals/intersect.ts";
import { fromEpochMs, toEpochMs } from "../time/instant.ts";
import type { Schedule } from "../types/entities.ts";
import type { InstantInput, Interval } from "../types/time.ts";
import { expandScheduleMs } from "./expand-schedule-ms.ts";

/** Schedule hours independent of tenant or resource ownership; full Schedule objects are accepted. */
export type ScheduleExpansionDefinition = Pick<Schedule, "timeZone" | "rules" | "overrides">;

/** Schedule definition and a nonempty half-open query range of ISO instants or Dates. */
export interface ExpandScheduleInput {
  schedule: ScheduleExpansionDefinition;
  range: { from: InstantInput; to: InstantInput };
}

/** Positive safe-integer budgets validated before expansion; failures never return partial results. */
export interface ExpandScheduleOptions {
  /** Maximum elapsed query days (86,400,000 ms each), excluding padding. Defaults to 62. */
  maxRangeDays?: number;
  /**
   * Defaults to 100,000. Separately caps override dates inside local-date padding,
   * combined supplied wall intervals (all rules plus overrides inside padding), visited dates (including empty dates), and attempted projections,
   * including attempts that collapse in DST gaps.
   */
  maxIntervals?: number;
}

/** Sorted, merged, nonempty half-open availability, clipped to the query; endpoints are UTC milliseconds. */
export interface ExpandScheduleResult {
  intervals: Interval[];
}

/**
 * Synchronously expands weekly hours and local-date replacement overrides into
 * UTC `Z` strings with milliseconds. Empty overrides close their nominal date.
 * DST gaps shift endpoints forward by the gap length; overlaps choose the earlier
 * occurrence. End-only `24:00` means the next local date's actual start of day.
 * A gap spanning midnight can leave a hole between `…–24:00` and `00:00–…`:
 * start-of-day and compatible midnight projection differ (Toronto/Nassau, 1919).
 * Overlapping and touching coverage merges before clipping to `[from, to)`.
 * Does not mutate inputs or read the clock. Also re-exported by `@makerkit/booking`.
 *
 * @throws BookingError with code `VALIDATION_FAILED` and bounded `{ reason, value }`
 * details for invalid schedules, rules, overrides, weekdays, duplicate override dates,
 * invalid limits, `range_too_large`, `expansion_too_large`, or existing time-parser
 * reasons (including `empty_interval`, `invalid_interval` and `out_of_range`).
 * Required padded dates and projected UTC endpoints must stay in years 0001–9999.
 */
export function expandSchedule(
  input: ExpandScheduleInput,
  options?: ExpandScheduleOptions,
): ExpandScheduleResult {
  const { mergedIntervals } = expandScheduleMs(input, options);
  const window = { startMs: toEpochMs(input.range.from), endMs: toEpochMs(input.range.to) };
  return {
    intervals: clip(mergedIntervals, window).map(({ startMs, endMs }) => ({
      startsAt: fromEpochMs(startMs),
      endsAt: fromEpochMs(endMs),
    })),
  };
}
