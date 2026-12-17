import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { Temporal } from "../../src/internal/temporal.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import { fromEpochMs } from "../../src/time/instant.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { zone } from "../arbitraries/zones.ts";

const scenario = fc.record({
  timeZone: zone,
  date: fc.constantFrom(
    "2026-03-08",
    "2026-04-05",
    "2026-06-01",
    "2026-10-04",
    "2026-10-25",
    "2026-11-01",
  ),
  duration: fc.integer({ min: 15, max: 100 }),
  step: fc.integer({ min: 20, max: 60 }),
  before: fc.integer({ min: 0, max: 20 }),
  after: fc.integer({ min: 0, max: 20 }),
  notice: fc.integer({ min: 0, max: 180 }),
  windowClosed: fc.boolean(),
  busyStart: fc.integer({ min: 0, max: 120 }),
  externalStart: fc.integer({ min: 0, max: 120 }),
  offGridMinute: fc.integer({ min: 0, max: 119 }),
  offGridMs: fc.integer({ min: 1, max: 59_999 }),
});

describe("US008 P18 / S1 independent wide-list and narrow-request oracle", () => {
  it("validates listed starts, rejects independently enumerated unavailable grid points and random off-grid instants", () => {
    assertProperty(
      fc.property(scenario, (s) => {
        const anchor = Temporal.PlainDateTime.from(`${s.date}T09:00`).toZonedDateTime(
          s.timeZone,
        ).epochMilliseconds;
        const at = (minute: number) => anchor + minute * 60_000;
        const input = {
          schedule: {
            timeZone: s.timeZone,
            rules: [],
            overrides: [
              {
                date: s.date,
                intervals: [
                  { start: "09:00", end: "11:00" },
                  { start: "09:17", end: "11:00" },
                ],
              },
            ],
          },
          bookingType: {
            durationMinutes: s.duration,
            slotIntervalMinutes: s.step,
            bufferBeforeMinutes: s.before,
            bufferAfterMinutes: s.after,
            minNoticeMinutes: s.notice,
            bookingWindow: { kind: "rolling" as const, days: 0 },
          },
          resourceIds: ["resource"],
          now: fromEpochMs(s.windowClosed ? at(-1440) : at(0)),
          blocked: [{ startMs: at(s.busyStart), endMs: at(s.busyStart + 10) }],
          externalBusy: [{ startMs: at(s.externalStart), endMs: at(s.externalStart + 10) }],
          range: { from: fromEpochMs(at(0)), to: fromEpochMs(at(120)) },
        };
        // Independent minute-based oracle: no generation/preparation predicates.
        const reasonAt = (m: number) => {
          if (!s.windowClosed && m < s.notice) return "min_notice";
          if (s.windowClosed) return "outside_booking_window";
          if (m + s.duration > 120) return "outside_availability";
          if (m - s.before < s.busyStart + 10 && m + s.duration + s.after > s.busyStart)
            return "blocked_range_overlap";
          if (m - s.before < s.externalStart + 10 && m + s.duration + s.after > s.externalStart)
            return "external_busy_overlap";
          return undefined;
        };
        const expected = [];
        for (let m = 0; m < 120; m++) {
          if (m % s.step !== 0 && !(m >= 17 && (m - 17) % s.step === 0)) continue;
          const startsAt = fromEpochMs(at(m));
          const result = validateBookingRequest({ ...input, startsAt });
          const reason = reasonAt(m);
          if (reason === undefined) {
            const slot = {
              startsAt,
              endsAt: fromEpochMs(at(m + s.duration)),
              resourceIds: ["resource"],
            };
            expected.push(slot);
            expect(result).toEqual({ valid: true, slot });
          } else {
            expect(result).toMatchObject({ valid: false, details: { reason, value: startsAt } });
          }
        }
        const listed = generateSlots(input).slots;
        expect(listed).toEqual(expected);
        for (const slot of listed)
          expect(validateBookingRequest({ ...input, startsAt: slot.startsAt })).toEqual({
            valid: true,
            slot,
          });
        const startsAt = fromEpochMs(at(s.offGridMinute) + s.offGridMs);
        let reason = "off_grid";
        if (s.windowClosed) {
          reason = "outside_booking_window";
        } else if (s.offGridMinute < s.notice) {
          reason = "min_notice";
        }
        expect(validateBookingRequest({ ...input, startsAt })).toMatchObject({
          valid: false,
          details: { reason, value: startsAt },
        });
      }),
    );
  }, 120_000);
});

const broadScenario = fc.record({
  timeZone: fc.oneof(
    zone,
    fc.constantFrom("America/Havana", "Asia/Beirut", "America/Toronto", "America/St_Johns"),
  ),
  date: fc.constantFrom(
    "1919-03-30",
    "2006-10-29",
    "2026-03-08",
    "2026-03-29",
    "2026-04-05",
    "2026-09-27",
    "2026-10-04",
    "2026-10-25",
    "2026-11-01",
  ),
  fullDays: fc.boolean(),
  weekdays: fc.subarray([1, 2, 3, 4, 5, 6, 7] as const),
  ruleStart: fc.integer({ min: 0, max: 18 }),
  duration: fc.oneof(fc.integer({ min: 15, max: 180 }), fc.integer({ min: 1440, max: 4320 })),
  step: fc.integer({ min: 60, max: 180 }),
  queryOffset: fc.integer({ min: -12, max: 12 }),
  queryHours: fc.integer({ min: 1, max: 72 }),
  overrideOffset: fc.integer({ min: -1, max: 3 }),
  closeOverride: fc.boolean(),
  hasOverride: fc.boolean(),
  notice: fc.integer({ min: 0, max: 120 }),
  buffer: fc.integer({ min: 0, max: 60 }),
  busyOffset: fc.integer({ min: 0, max: 72 }),
});

type BroadScenario = typeof broadScenario extends fc.Arbitrary<infer T> ? T : never;

function checkBroadScenario(s: BroadScenario): void {
  const date = Temporal.PlainDate.from(s.date);
  const midnight = date.toZonedDateTime(s.timeZone).epochMilliseconds;
  const startMs = midnight + s.queryOffset * 3_600_000;
  const endMs = startMs + s.queryHours * 3_600_000;
  const wallStart = `${String(s.ruleStart).padStart(2, "0")}:00`;
  const wallEnd = `${String(s.ruleStart + 6).padStart(2, "0")}:00`;
  const input = {
    schedule: {
      timeZone: s.timeZone,
      rules: s.weekdays.map((weekday) => ({
        weekday,
        start: s.fullDays ? "00:00" : wallStart,
        end: s.fullDays ? "24:00" : wallEnd,
      })),
      overrides: s.hasOverride
        ? [
            {
              date: date.add({ days: s.overrideOffset }).toString(),
              intervals: s.closeOverride ? [] : [{ start: "00:00", end: "24:00" }],
            },
          ]
        : [],
    },
    bookingType: {
      durationMinutes: s.duration,
      slotIntervalMinutes: s.step,
      bufferBeforeMinutes: s.buffer,
      bufferAfterMinutes: s.buffer,
      minNoticeMinutes: s.notice,
      bookingWindow: { kind: "rolling" as const, days: 10 },
    },
    resourceIds: ["resource"],
    blocked: [
      {
        startMs: midnight + s.busyOffset * 3_600_000,
        endMs: midnight + (s.busyOffset + 1) * 3_600_000,
      },
    ],
    externalBusy: [],
    now: fromEpochMs(startMs - 3_600_000),
    range: { from: fromEpochMs(startMs), to: fromEpochMs(endMs) },
  };
  const listed = generateSlots(input).slots;
  const byStart = new Map(listed.map((slot) => [slot.startsAt, slot]));

  for (const slot of listed) {
    expect(validateBookingRequest({ ...input, startsAt: slot.startsAt })).toEqual({
      valid: true,
      slot,
    });
  }

  // Sample independently of source grids, including sub-minute instants. Together
  // with every listed start above this exercises both directions of S1.
  for (let i = 0; i < 16; i++) {
    const candidateMs = startMs + Math.floor(((endMs - startMs - 1) * i) / 15);
    const startsAt = fromEpochMs(candidateMs);
    const result = validateBookingRequest({ ...input, startsAt });
    expect(result.valid).toBe(byStart.has(startsAt));
    if (result.valid) expect(result.slot).toEqual(byStart.get(startsAt));
  }

  const subStartMs = startMs + Math.floor((endMs - startMs) / 3);
  const subEndMs = endMs - Math.floor((endMs - startMs) / 3);
  const subrange = generateSlots({
    ...input,
    range: { from: fromEpochMs(subStartMs), to: fromEpochMs(subEndMs) },
  }).slots;
  expect(subrange).toEqual(
    listed.filter((slot) => {
      const instant = Temporal.Instant.from(slot.startsAt).epochMilliseconds;
      return instant >= subStartMs && instant < subEndMs;
    }),
  );
}

it("CS2 S1 and P15 across weekly hours, overrides, multi-day lookahead and midnight/DST transitions", () => {
  assertProperty(fc.property(broadScenario, checkBroadScenario), {
    examples: (
      ["America/Havana", "Asia/Beirut", "Australia/Lord_Howe", "Pacific/Chatham"] as const
    ).map((timeZone): [BroadScenario] => [
      {
        timeZone,
        date: "2026-10-25",
        fullDays: true,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        ruleStart: 0,
        duration: 2880,
        step: 180,
        queryOffset: 0,
        queryHours: 1,
        overrideOffset: 3,
        closeOverride: true,
        hasOverride: true,
        notice: 0,
        buffer: 0,
        busyOffset: 72,
      },
    ]),
  });
}, 120_000);
