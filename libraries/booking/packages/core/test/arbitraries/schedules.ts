import * as fc from "fast-check";
import { Temporal } from "../../src/internal/temporal.ts";
import type { Schedule, WeeklyRule } from "../../src/types/entities.ts";
import type { Instant, TimeZone } from "../../src/types/time.ts";
import { instantNearTransition } from "./transitions.ts";
import { ruleInterval } from "./wall-times.ts";
import { zone } from "./zones.ts";

const weekdays = [1, 2, 3, 4, 5, 6, 7] as const;
const weeklyRules = fc
  .tuple(
    ...weekdays.map((weekday) =>
      fc
        .array(ruleInterval, { maxLength: 5 })
        .map((intervals): WeeklyRule[] => intervals.map((interval) => ({ weekday, ...interval }))),
    ),
  )
  .map((groups) => groups.flat());

/** Valid schedule definitions with 0–5 rules per weekday and 0–10 unique-date overrides. */
export const schedule: fc.Arbitrary<Pick<Schedule, "timeZone" | "rules" | "overrides">> =
  zone.chain((timeZone) => {
    const date = instantNearTransition(timeZone).map((instant) =>
      Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone).toPlainDate().toString(),
    );
    return fc.record({
      timeZone: fc.constant(timeZone),
      rules: fc.oneof(
        fc.constant(null).map((): WeeklyRule[] => []),
        weeklyRules,
      ),
      overrides: fc.uniqueArray(
        fc.record({ date, intervals: fc.array(ruleInterval, { maxLength: 5 }) }),
        { maxLength: 10, selector: (override) => override.date },
      ),
    });
  });

/**
 * Half-open instant queries lasting 1–62 integer elapsed days, with transition-biased starts.
 * Pass the generated schedule's zone to exercise the same zone's transitions.
 */
export function queryRange(timeZone: TimeZone): fc.Arbitrary<{ from: Instant; to: Instant }> {
  return fc
    .tuple(instantNearTransition(timeZone), fc.integer({ min: 1, max: 62 }))
    .map(([from, days]) => ({
      from,
      to: Temporal.Instant.from(from)
        .add({ hours: days * 24 })
        .toString({ fractionalSecondDigits: 3 }),
    }));
}
