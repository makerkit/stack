import { expect, it, vi } from "vite-plus/test";
import * as projection from "../../src/availability/project-wall-interval.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import { request } from "./us002-helpers.ts";

it.each([
  { durationMinutes: 366 * 1440, maxIntervals: 8 },
  { durationMinutes: 10 * 1440, maxIntervals: 8 },
])(
  "CO1 preflights remaining dates for $durationMinutes minutes with budget $maxIntervals",
  // Wall-clock bound: machine load can slow one run; a regression fails all three tries.
  { retry: 2 },
  ({ durationMinutes, maxIntervals }) => {
    const input = request({
      schedule: {
        timeZone: "America/New_York",
        rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
          weekday,
          start: "00:00",
          end: "24:00",
        })),
        overrides: [],
      },
      now: "2026-11-16T00:00:00Z",
      range: { from: "2026-11-16T00:00:00Z", to: "2026-11-17T00:00:00Z" },
    });
    input.bookingType.durationMinutes = durationMinutes;

    const spy = vi.spyOn(projection, "projectWallInterval");
    try {
      for (const run of [
        () => generateSlots(input, { maxIntervals }),
        () =>
          validateBookingRequest({ ...input, startsAt: "2026-11-16T15:00:00Z" }, { maxIntervals }),
      ]) {
        spy.mockClear();
        const before = performance.now();

        expect(run).toThrowError(
          expect.objectContaining({
            code: "VALIDATION_FAILED",
            details: { reason: "expansion_too_large", value: expect.any(String) },
          }),
        );
        expect(performance.now() - before).toBeLessThan(1000);
        expect(spy.mock.calls.length).toBeLessThanOrEqual(4);
      }
    } finally {
      spy.mockRestore();
    }
  },
);
