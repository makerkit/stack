import { expect, it } from "vite-plus/test";
import { getRollingWindowEndMs } from "../../src/slots/booking-window.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import { toEpochMs } from "../../src/time/instant.ts";
import { request } from "./us002-helpers.ts";

it.each([2_920_000, 3_660])("AV1 preserves list/check agreement for a %i-day window", (days) => {
  const input = request({ now: "2026-11-17T00:00Z" });
  input.range = { from: "2026-11-17T00:00Z", to: "2026-11-18T00:00Z" };
  input.schedule.overrides[0]!.date = "2026-11-17";
  input.bookingType.bookingWindow.days = days;

  const result = generateSlots(input);
  expect(result.slots).toHaveLength(8);

  for (const slot of result.slots) {
    expect(validateBookingRequest({ ...input, startsAt: slot.startsAt })).toMatchObject({
      valid: true,
    });
  }
});

it.each([
  ["2026-11-17T00:00Z", "UTC", 2_920_000],
  ["9995-01-01T00:00Z", "UTC", 3_660],
  ["9999-12-31T12:00Z", "UTC", 0],
  ["9999-12-31T12:00Z", "America/New_York", 0],
  ["9999-12-31T23:59Z", "Asia/Kolkata", 0],
  ["2026-11-17T00:00Z", "UTC", 104_249_990],
] as const)("AV1 clamps the supported boundary: %s %s %i", (now, timeZone, days) => {
  expect(getRollingWindowEndMs({ nowMs: toEpochMs(now), timeZone, days })).toBe(
    toEpochMs("9999-12-31T23:59:59.999Z"),
  );
});
