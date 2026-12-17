import {
  fromEpochMs,
  parsePlainDate,
  parseTimeZone,
  resolveDateRange,
  toEpochMs,
  toLocalParts,
} from "@makerkit/booking-core";
import type { Instant, ResolveDateRangeInput, Slot, TimeZone } from "@makerkit/booking-core";
import { parseField, snapshotInput, validationError } from "../../internal/validation.ts";
import type { LocalDateRangeInput } from "../../namespaces/availability.ts";

const DAY_MS = 86_400_000;

/**
 * A rollback just after midnight can briefly return to yesterday. On a long
 * day, count back 24 elapsed hours from tomorrow to find a possible second
 * midnight. Only a preceding instant on yesterday's date proves a crossing.
 */
function midnightAfterRollback(boundary: Instant, timeZone: TimeZone): Instant {
  const { date } = toLocalParts({ instant: boundary, timeZone });
  if (date === "9999-12-31") return boundary;

  const { range } = resolveDateRange({ from: date, to: date, timeZone });
  const candidateMs = toEpochMs(range.to) - DAY_MS;
  if (candidateMs <= toEpochMs(boundary)) return boundary;

  const before = toLocalParts({ instant: fromEpochMs(candidateMs - 1), timeZone });
  return before.date < date ? fromEpochMs(candidateMs) : boundary;
}

function resolveViewerRange(dates: ResolveDateRangeInput) {
  const { range } = resolveDateRange(dates);
  if (range.from === range.to) return { range, includeSlot: undefined };

  const firstStableStart = midnightAfterRollback(range.from, dates.timeZone);
  const end = midnightAfterRollback(range.to, dates.timeZone);
  if (firstStableStart === range.from && end === range.to) {
    return { range, includeSlot: undefined };
  }

  // Keep both midnights and classify only the ambiguous edges by local date.
  function includeSlot({ startsAt }: Slot): boolean {
    if (startsAt >= firstStableStart && startsAt < range.to) return true;

    const { date } = toLocalParts({ instant: startsAt, timeZone: dates.timeZone });
    return date >= dates.from && date <= dates.to;
  }

  return { range: { from: range.from, to: end }, includeSlot };
}

/** Resolves viewer dates and enforces the inclusive calendar-date limit before engine work. */
export function normalizeDateRange(input: LocalDateRangeInput, maxRangeDays: number) {
  input = snapshotInput(input, ["dates"]);
  const from = parseField(input.from, ["dates", "from"], parsePlainDate);
  const to = parseField(input.to, ["dates", "to"], parsePlainDate);
  const timeZone = parseField(input.timeZone, ["dates", "timeZone"], parseTimeZone);
  const { range, includeSlot } = parseField({ from, to, timeZone }, ["dates"], resolveViewerRange);

  // UTC is only a calendar ordinal here; viewer boundaries are resolved by core above.
  const localDates = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
  if (localDates > maxRangeDays) {
    throw validationError("range_too_large", localDates, ["dates"]);
  }

  // Core guards elapsed days. An accepted local-date query may be longer after fall-back.
  const elapsedDays = (toEpochMs(range.to) - toEpochMs(range.from)) / DAY_MS;
  const engineMaxRangeDays = Math.max(maxRangeDays, Math.ceil(elapsedDays));

  return { range, engineMaxRangeDays, includeSlot };
}
