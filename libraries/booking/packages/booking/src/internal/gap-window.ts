import type { IntervalMs } from "@makerkit/booking-core";

const FIRST_INSTANT = Date.parse("0001-01-01T00:00:00.000Z");
const LAST_INSTANT = Date.parse("9999-12-31T23:59:59.999Z");

/** Only the search for neighbours can extend beyond the calendar, never a stored allocation. */
export function gapWindow(window: IntervalMs, gapMs: number): IntervalMs {
  return {
    startMs: Math.max(FIRST_INSTANT, window.startMs - gapMs),
    endMs: Math.min(LAST_INSTANT, window.endMs + gapMs),
  };
}
