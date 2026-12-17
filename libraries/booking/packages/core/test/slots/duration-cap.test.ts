import { MAX_BOOKING_DURATION_MINUTES } from "../../src/index.ts";
import { expect, it, vi } from "vite-plus/test";
import * as projection from "../../src/availability/project-wall-interval.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import { request } from "./us002-helpers.ts";

function durationRequest(durationMinutes: number) {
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

  return input;
}

it("DEC012: accepts exactly 527,040 minutes in generation and booking validation", () => {
  expect(MAX_BOOKING_DURATION_MINUTES).toBe(527_040);

  const input = durationRequest(MAX_BOOKING_DURATION_MINUTES);
  expect(generateSlots(input).slots).toHaveLength(1);
  expect(validateBookingRequest({ ...input, startsAt: "2026-11-16T05:00:00Z" })).toMatchObject({
    valid: true,
    slot: { endsAt: "2027-11-17T05:00:00.000Z" },
  });
});

it.each([527_041, 99_000 * 1440, 2_147_483_647])(
  "CO1/DEC012: rejects %i minutes before projection in under 50 ms",
  // Wall-clock bound: machine load can slow one run; a regression fails all three tries.
  { retry: 2 },
  (durationMinutes) => {
    const input = durationRequest(durationMinutes);
    const spy = vi.spyOn(projection, "projectWallInterval");

    try {
      for (const run of [
        () => generateSlots(input),
        () => validateBookingRequest({ ...input, startsAt: input.range.from }),
        () =>
          validateBookingRequest({
            ...durationRequest(30),
            startsAt: input.range.from,
            durationMinutes,
          }),
      ]) {
        const before = performance.now();
        expect(run).toThrowError(
          expect.objectContaining({
            code: "VALIDATION_FAILED",
            details: { reason: "out_of_range", value: String(durationMinutes) },
          }),
        );
        expect(performance.now() - before).toBeLessThan(50);
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  },
);
