import * as fc from "fast-check";
import { Temporal } from "../../src/internal/temporal.ts";
import type { Instant, TimeZone } from "../../src/types/time.ts";
import { scheduleZones } from "./zones.ts";

const firstMs = Temporal.Instant.from("2020-01-01T00:00:00Z").epochMilliseconds;
const endMs = Temporal.Instant.from("2031-01-01T00:00:00Z").epochMilliseconds;
const radiusMs = 48 * 60 * 60 * 1000;

function precompute(timeZone: TimeZone): readonly number[] {
  const result: number[] = [];
  let cursor = Temporal.Instant.fromEpochMilliseconds(firstMs - 1).toZonedDateTimeISO(timeZone);
  while (true) {
    const next = cursor.getTimeZoneTransition("next");
    if (next === null || next.epochMilliseconds >= endMs) break;
    result.push(next.epochMilliseconds);
    cursor = next;
  }
  return Object.freeze(result);
}

// Computed once through the always-polyfill seam, outside property execution.
const transitionCache: ReadonlyMap<TimeZone, readonly number[]> = new Map(
  scheduleZones.map((name) => [name, precompute(name)]),
);
const noTransitions: readonly number[] = Object.freeze([]);

/** Sorted transition epoch milliseconds in UTC years 2020–2030 for a shared zone. */
export function transitionInstants(timeZone: TimeZone): readonly number[] {
  return transitionCache.get(timeZone) ?? noTransitions;
}

/**
 * UTC millisecond strings, weighted 3:1 toward ±48 elapsed hours of a transition.
 * Zones without cached transitions use a bounded 2020–2030 uniform fallback.
 * Apia's skipped 2011 date intentionally belongs in explicit examples instead.
 */
export function instantNearTransition(timeZone: TimeZone): fc.Arbitrary<Instant> {
  const transitions = transitionInstants(timeZone);
  const fallback = fc.integer({ min: firstMs, max: endMs - 1 });
  const milliseconds =
    transitions.length === 0
      ? fallback
      : fc.oneof(
          {
            weight: 3,
            arbitrary: fc
              .constantFrom(...transitions)
              .chain((transition) =>
                fc.integer({ min: -radiusMs, max: radiusMs }).map((delta) => transition + delta),
              ),
          },
          { weight: 1, arbitrary: fallback },
        );
  return milliseconds.map((ms) =>
    Temporal.Instant.fromEpochMilliseconds(ms).toString({ fractionalSecondDigits: 3 }),
  );
}
