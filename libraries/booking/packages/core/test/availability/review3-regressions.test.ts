import { expect, it } from "vite-plus/test";
import { expandSchedule } from "../../src/availability/expand-schedule.ts";
import type { ExpandScheduleInput } from "../../src/availability/expand-schedule.ts";
import { Temporal } from "../../src/internal/temporal.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import { request } from "../slots/us002-helpers.ts";

it("AV2 ignores far-future supplied intervals for a one-day query and preserves S1/I9", () => {
  const input = request();
  const firstDate = Temporal.PlainDate.from("2027-01-01");
  const future = Array.from({ length: 50_001 }, (_, index) => ({
    date: firstDate.add({ days: index }).toString(),
    intervals: [
      { start: "09:00", end: "10:00" },
      { start: "11:00", end: "12:00" },
    ],
  }));
  input.schedule.overrides.push(...future);

  expect(expandSchedule(input).intervals).toHaveLength(1);
  const result = generateSlots(input);
  expect(result.slots).toHaveLength(8);

  for (const slot of result.slots) {
    expect(validateBookingRequest({ ...input, startsAt: slot.startsAt })).toMatchObject({
      valid: true,
    });
  }
}, 30_000);

it("AV2 counts only override dates inside schedule-local padding", () => {
  const input: ExpandScheduleInput = {
    schedule: { timeZone: "Asia/Kolkata", rules: [], overrides: [] },
    range: { from: "2026-06-01T18:30Z", to: "2026-06-02T18:30Z" },
  };
  for (const date of ["2026-05-31", "2026-06-05", "2026-06-06", "2026-06-07", "2026-06-08"]) {
    input.schedule.overrides.push({ date, intervals: [] });
  }
  expect(expandSchedule(input, { maxIntervals: 4 })).toEqual({ intervals: [] });
});
