import * as fc from "fast-check";
import type { WallTime, WallTimeInterval } from "../../src/types/time.ts";

function formatMinute(minute: number): WallTime {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

const startMinute = fc.oneof(
  fc.integer({ min: 0, max: 1439 }),
  fc.constantFrom(0, 1, 60, 90, 120, 150, 180, 1439),
);

/** Minute-aligned start wall times, biased toward midnight and typical DST hours. */
export const wallTime: fc.Arbitrary<WallTime> = startMinute.map(formatMinute);

/** Strictly increasing minute-aligned intervals, including end-only 24:00 and full days. */
export const ruleInterval: fc.Arbitrary<WallTimeInterval> = fc.oneof(
  startMinute.chain((start) =>
    fc.integer({ min: start + 1, max: 1440 }).map((end) => ({
      start: formatMinute(start),
      end: formatMinute(end),
    })),
  ),
  fc.constantFrom("00:00", "23:59").map((start) => ({ start, end: "24:00" })),
);
