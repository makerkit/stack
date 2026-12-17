import * as fc from "fast-check";
import type { SlotBookingRules } from "../../src/slots/contracts.ts";

/** Valid bounded timed rules, including zero buffers, notice and rolling days. */
export const bookingRules: fc.Arbitrary<SlotBookingRules> = fc
  .record({
    durationMinutes: fc.integer({ min: 1, max: 2_880 }),
    slotIntervalMinutes: fc.option(fc.integer({ min: 1, max: 120 }), { nil: undefined }),
    bufferBeforeMinutes: fc.integer({ min: 0, max: 180 }),
    bufferAfterMinutes: fc.integer({ min: 0, max: 180 }),
    minNoticeMinutes: fc.integer({ min: 0, max: 10_080 }),
    bookingWindow: fc.record({
      kind: fc.constant("rolling" as const),
      days: fc.integer({ min: 0, max: 365 }),
    }),
  })
  .map(({ slotIntervalMinutes, ...rules }) =>
    slotIntervalMinutes === undefined ? rules : { ...rules, slotIntervalMinutes },
  );
