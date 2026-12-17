import { BookingError } from "../errors.ts";
import { isRecord } from "../internal/guards.ts";
import { Temporal } from "../internal/temporal.ts";
import type { Instant, InstantInput, TimeZone } from "../types/time.ts";
import { fromEpochMs, parseInstant } from "./instant.ts";
import { timeValidationError } from "./validation.ts";
import { parseTimeZone } from "./zone.ts";

/** A finite daily or weekly series, including its initial occurrence. */
export interface BookingRecurrence {
  frequency: "daily" | "weekly";
  count: number;
  timeZone: TimeZone;
}

/** Expands 2..52 starts from the original local clock time. The first instant is exact.
 * Subsequent nonexistent times reject the rule and folds use their earlier occurrence.
 * Throws VALIDATION_FAILED for invalid rules and unsupported instants. A start skipped by a
 * clock change throws `details.reason: nonexistent_local_time` with the zero-based
 * `seriesIndex`, the missing local time as `value`, and the `timeZone`.
 */
export function expandRecurrence(input: {
  startsAt: InstantInput;
  recurrence: BookingRecurrence;
}): { startsAt: Instant[] } {
  if (!isRecord(input) || !isRecord(input.recurrence)) {
    throw timeValidationError("invalid_interval", input, "Expected a recurrence rule");
  }
  const { frequency, count, timeZone } = input.recurrence;
  if (frequency !== "daily" && frequency !== "weekly") {
    throw timeValidationError("invalid_interval", frequency, "Expected daily or weekly frequency");
  }
  if (!Number.isInteger(count) || count < 2 || count > 52) {
    throw timeValidationError("out_of_range", count, "Expected 2 to 52 occurrences");
  }
  const zone = parseTimeZone(timeZone);
  const first = parseInstant(input.startsAt);
  const anchor = Temporal.Instant.from(first).toZonedDateTimeISO(zone).toPlainDateTime();
  const startsAt = [first];
  for (let index = 1; index < count; index++) {
    const local = anchor.add({ days: index * (frequency === "daily" ? 1 : 7) });
    const zoned = local.toZonedDateTime(zone, { disambiguation: "earlier" });
    if (!local.equals(zoned.toPlainDateTime())) {
      throw new BookingError(
        "VALIDATION_FAILED",
        `Occurrence ${index + 1} of ${count} falls in a local clock gap`,
        {
          details: {
            reason: "nonexistent_local_time",
            value: local.toString(),
            seriesIndex: index,
            timeZone: zone,
          },
        },
      );
    }

    // The round-trip check excludes skipped dates. Even a 24-hour IANA rollback
    // cannot reverse valid local times a full calendar day apart.
    startsAt.push(fromEpochMs(zoned.epochMilliseconds));
  }
  return { startsAt };
}
