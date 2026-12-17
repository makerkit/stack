import { expect, it, vi } from "vite-plus/test";
import * as availability from "../../src/slots/availability.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import { request } from "./us002-helpers.ts";

it.each([false, true])(
  "CS1/CO1 capped duration stops at an initial gap or preflights covered lookahead (weekly=%s)",
  (weekly) => {
    const input = request({
      schedule: {
        timeZone: "America/New_York",
        rules: weekly ? [{ weekday: 1, start: "09:00", end: "10:00" }] : [],
        overrides: [],
      },
      now: "2026-11-16T00:00Z",
      range: { from: "2026-11-16T00:00Z", to: "2026-11-17T00:00Z" },
    });
    input.bookingType.durationMinutes = 527_040;
    const before = performance.now();
    expect(generateSlots(input)).toEqual({ slots: [] });
    const validate = () =>
      validateBookingRequest({ ...input, startsAt: "2026-11-16T14:00Z" }, { maxIntervals: 8 });

    if (weekly) {
      // The narrow query ends inside coverage, so DEC011(3) preflights lookahead.
      expect(validate).toThrowError(
        expect.objectContaining({
          details: expect.objectContaining({ reason: "expansion_too_large" }),
        }),
      );
    } else {
      expect(validate()).toMatchObject({ valid: false, details: { reason: "off_grid" } });
    }
    expect(performance.now() - before).toBeLessThan(1000);
  },
);

// Wall-clock bounds are retried: machine load can slow one run, a regression fails all three.
it("CS1 rejection diagnosis reuses the generation availability", () => {
  const spy = vi.spyOn(availability, "prepareSlotAvailability");
  try {
    expect(validateBookingRequest({ ...request(), startsAt: "2026-06-01T18:00Z" }).valid).toBe(
      false,
    );
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
});

it("CE3 lookahead still checks a boundary-date interval when the booking needs it", () => {
  const input = request({
    schedule: {
      timeZone: "UTC",
      rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
        weekday,
        start: "00:00",
        end: "24:00",
      })),
      overrides: [],
    },
    range: { from: "9999-12-29T12:00Z", to: "9999-12-29T13:00Z" },
  });
  input.bookingType.durationMinutes = 2 * 1440;
  expect(() => generateSlots(input)).toThrowError(
    expect.objectContaining({ details: expect.objectContaining({ reason: "out_of_range" }) }),
  );
});

it("CS1 bounded lookahead shares the original cumulative date budget", { retry: 2 }, () => {
  const input = request({
    schedule: {
      timeZone: "UTC",
      rules: ([1, 2, 3, 4] as const).map((weekday) => ({ weekday, start: "00:00", end: "24:00" })),
      overrides: [],
    },
    range: { from: "2026-06-01T12:00Z", to: "2026-06-01T12:00:00.001Z" },
  });
  input.bookingType.durationMinutes = 3 * 1440;
  input.bookingType.slotIntervalMinutes = 60;
  expect(generateSlots(input, { maxIntervals: 5 }).slots).toHaveLength(1);
  expect(() => generateSlots(input, { maxIntervals: 4 })).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({ reason: "expansion_too_large" }),
    }),
  );

  // DEC011(3) preflights excessive date work before searching for a later gap.
  input.schedule.rules.pop();
  input.bookingType.durationMinutes = 527_040;
  const before = performance.now();
  expect(() => generateSlots(input, { maxIntervals: 8 })).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({ reason: "expansion_too_large" }),
    }),
  );
  expect(performance.now() - before).toBeLessThan(1000);
});
