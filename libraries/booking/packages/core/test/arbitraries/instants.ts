import * as fc from "fast-check";

const MIN_MS = -62135596800000;
const MAX_MS = 253402300799999;
const transitions = [
  1772953200000, // America/New_York: 2026-03-08T07:00Z
  1793512800000, // America/New_York: 2026-11-01T06:00Z
  1774746000000, // Europe/London: 2026-03-29T01:00Z
];

/** Integer epoch milliseconds in UTC years 0001–9999, biased toward boundaries and DST transitions. */
export const epochMsArb = fc.oneof(
  fc.integer({ min: MIN_MS, max: MAX_MS }),
  fc.constantFrom(MIN_MS, MIN_MS + 1, -1, 0, 1, MAX_MS - 1, MAX_MS),
  fc
    .tuple(fc.constantFrom(...transitions), fc.integer({ min: -172_800_000, max: 172_800_000 }))
    .map(([transition, delta]) => transition + delta),
);

/** UTC offset in minutes, from −14:00 through +14:00 in 15-minute steps. */
export const offsetArb = fc.integer({ min: -56, max: 56 }).map((quarters) => quarters * 15);
