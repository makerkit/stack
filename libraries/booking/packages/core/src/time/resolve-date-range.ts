import { isRecord } from "../internal/guards.ts";
import { Temporal } from "../internal/temporal.ts";
import type { Instant, PlainDateString, TimeZone } from "../types/time.ts";
import { fromEpochMs } from "./instant.ts";
import { parsePlainDate } from "./local.ts";
import { timeValidationError } from "./validation.ts";
import { parseTimeZone } from "./zone.ts";

/** Inclusive Gregorian dates in an explicit viewer zone. */
export interface ResolveDateRangeInput {
  from: PlainDateString;
  to: PlainDateString;
  timeZone: TimeZone;
}

/** Half-open UTC range; a range containing only a skipped local date is empty. */
export interface ResolveDateRangeResult {
  range: { from: Instant; to: Instant };
}

/**
 * Resolves inclusive local dates to actual day boundaries, returning UTC Z instants
 * with milliseconds. Midnight gaps use the first real instant of the day;
 * repeated midnights use the earlier occurrence. Skipped dates advance to the next
 * existing day, so a skipped-date-only range has equal endpoints.
 * Throws VALIDATION_FAILED with existing date/zone parser reasons, invalid_interval
 * for reversed dates or malformed input, or out_of_range for unsupported boundaries.
 */
export function resolveDateRange(input: ResolveDateRangeInput): ResolveDateRangeResult {
  if (!isRecord(input)) {
    throw timeValidationError("invalid_interval", input, "Expected a date range object");
  }

  const from = parsePlainDate(input.from);
  const to = parsePlainDate(input.to);
  const timeZone = parseTimeZone(input.timeZone);

  if (to < from) {
    throw timeValidationError(
      "invalid_interval",
      `${from}/${to}`,
      "Range start must not follow its inclusive end",
    );
  }

  const firstDay = Temporal.PlainDate.from(from);
  const dayAfterLast = Temporal.PlainDate.from(to).add({ days: 1 });

  if (dayAfterLast.year > 9999) {
    throw timeValidationError("out_of_range", to, "Range boundary exceeds local year 9999");
  }

  // Omitting plainTime requests actual start-of-day semantics, rather than
  // shifting a nonexistent midnight by the size of a DST gap.
  const start = firstDay.toZonedDateTime(timeZone);
  const end = dayAfterLast.toZonedDateTime(timeZone);

  return {
    range: {
      from: fromEpochMs(start.epochMilliseconds),
      to: fromEpochMs(end.epochMilliseconds),
    },
  };
}
