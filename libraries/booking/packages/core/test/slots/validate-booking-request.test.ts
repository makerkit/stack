import { describe, expect, it, vi } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import {
  validateBookingRequest,
  validateBookingRequestForStaff,
} from "../../src/slots/validate-booking-request.ts";
import type { ValidateBookingRequestInput } from "../../src/slots/validate-booking-request.ts";
import { toEpochMs } from "../../src/time/instant.ts";
import { request } from "./us002-helpers.ts";

function input(overrides: Partial<ValidateBookingRequestInput> = {}): ValidateBookingRequestInput {
  return { ...request(), startsAt: "2026-06-01T09:00Z", ...overrides };
}

function freeze(value: unknown): void {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
}

const conflict = [
  { startMs: toEpochMs("2026-06-01T09:00Z"), endMs: toEpochMs("2026-06-01T10:00Z") },
];

describe("US008 request validation (ADR-0005/0006; S1/I5/I6/I7)", () => {
  it("accepts the generated slot with normalized UTC identity and optional matching duration", () => {
    const expected = { valid: true, slot: generateSlots(request()).slots[0] };
    expect(validateBookingRequest(input())).toEqual(expected);
    expect(
      validateBookingRequest(
        input({ startsAt: new Date("2026-06-01T11:00+02:00"), durationMinutes: 60 }),
      ),
    ).toEqual(expected);
  });

  it.each(["weekly", "override"])(
    "keeps an explicit closure when skipped-date %s hours shift onto it",
    (source) => {
      const startsAt = "2011-12-30T19:00:00.000Z";
      const hours = { start: "09:00", end: "10:00" };
      const value = request({
        now: "2011-12-29T00:00Z",
        range: { from: startsAt, to: "2011-12-30T20:00Z" },
        schedule: {
          timeZone: "Pacific/Apia",
          rules: source === "weekly" ? [{ weekday: 5, ...hours }] : [],
          overrides: source === "override" ? [{ date: "2011-12-30", intervals: [hours] }] : [],
        },
      });

      // The skipped Friday projects to Saturday 09:00 in Apia.
      expect(generateSlots(value).slots.map((slot) => slot.startsAt)).toEqual([startsAt]);
      value.schedule.overrides.push({ date: "2011-12-31", intervals: [] });
      expect(generateSlots(value).slots).toEqual([]);
      expect(validateBookingRequest({ ...value, startsAt })).toMatchObject({
        valid: false,
        code: "OUTSIDE_AVAILABILITY",
      });
    },
  );

  it("honors the real date's custom hours and grid when a skipped date shifts onto it", () => {
    const value = request({
      now: "2011-12-29T00:00Z",
      range: { from: "2011-12-30T19:00Z", to: "2011-12-30T23:00Z" },
      schedule: {
        timeZone: "Pacific/Apia",
        rules: [{ weekday: 5, start: "09:00", end: "13:00" }],
        overrides: [{ date: "2011-12-31", intervals: [{ start: "10:15", end: "11:45" }] }],
      },
    });

    // The skipped Friday must not add 09:00 hours or an 11:00 on-the-hour start.
    expect(generateSlots(value).slots.map((slot) => slot.startsAt)).toEqual([
      "2011-12-30T20:15:00.000Z",
    ]);
    expect(validateBookingRequest({ ...value, startsAt: "2011-12-30T21:00Z" })).toMatchObject({
      valid: false,
      code: "OUTSIDE_AVAILABILITY",
    });
  });

  it("keeps the elapsed grid after rolling into an overridden date and back", () => {
    const value = request({
      now: "2010-03-01T00:00Z",
      range: { from: "2010-03-04T14:00Z", to: "2010-03-04T17:30Z" },
      schedule: {
        timeZone: "Antarctica/Casey",
        rules: [{ weekday: 5, start: "00:00", end: "24:00" }],
        overrides: [{ date: "2010-03-04", intervals: [{ start: "08:00", end: "09:00" }] }],
      },
    });
    value.bookingType.durationMinutes = 40;
    value.bookingType.slotIntervalMinutes = 40;

    // Friday begins at 13:00Z. The clock revisits Thursday from 15:00Z to
    // 16:00Z. Friday's original grid resumes at 16:20Z after the interruption.
    const expected = ["14:20", "16:20", "17:00"].map((time) => `2010-03-04T${time}:00.000Z`);
    expect(generateSlots(value).slots.map((slot) => slot.startsAt)).toEqual(expected);
    for (const startsAt of expected) {
      expect(validateBookingRequest({ ...value, startsAt }).valid).toBe(true);
    }

    value.bookingType.durationMinutes = 41;
    expect(validateBookingRequest({ ...value, startsAt: "2010-03-04T14:20Z" })).toMatchObject({
      valid: false,
      code: "OUTSIDE_AVAILABILITY",
    });
  });

  it("trims a midnight gap spill without adding slots to the next date's custom grid", () => {
    const value = request({
      now: "2027-03-01T00:00Z",
      range: { from: "2027-03-28T00:00Z", to: "2027-03-28T02:30Z" },
      schedule: {
        timeZone: "America/Nuuk",
        rules: [{ weekday: 6, start: "22:00", end: "23:45" }],
        overrides: [{ date: "2027-03-28", intervals: [{ start: "00:15", end: "01:15" }] }],
      },
    });
    value.bookingType.durationMinutes = 30;
    value.bookingType.slotIntervalMinutes = 30;
    expect(generateSlots(value).slots.map((slot) => slot.startsAt)).toEqual(
      ["00:00", "00:30", "01:15", "01:45"].map((time) => `2027-03-28T${time}:00.000Z`),
    );

    value.bookingType.durationMinutes = 31;
    expect(validateBookingRequest({ ...value, startsAt: "2027-03-28T00:30Z" })).toMatchObject({
      valid: false,
      code: "OUTSIDE_AVAILABILITY",
    });
  });

  it("retains both midnights when the rollback stays on the same date", () => {
    const value = request({
      now: "2026-11-01T00:00Z",
      range: { from: "2026-11-01T04:00Z", to: "2026-11-01T06:00Z" },
      schedule: {
        timeZone: "America/Havana",
        rules: [{ weekday: 7, start: "00:00", end: "24:00" }],
        overrides: [{ date: "2026-10-31", intervals: [] }],
      },
    });
    expect(generateSlots(value).slots.map((slot) => slot.startsAt)).toEqual([
      "2026-11-01T04:00:00.000Z",
      "2026-11-01T05:00:00.000Z",
    ]);
  });

  it.each([
    [
      "MIN_NOTICE_VIOLATION",
      "min_notice",
      { now: "2026-06-01T09:00:00.001Z", blocked: conflict, externalBusy: conflict },
    ],
    [
      "OUTSIDE_BOOKING_WINDOW",
      "outside_booking_window",
      {
        now: "2026-05-31T00:00Z",
        bookingType: { ...request().bookingType, bookingWindow: { kind: "rolling", days: 0 } },
        startsAt: "2026-06-01T09:01Z",
        blocked: conflict,
      },
    ],
    ["OUTSIDE_AVAILABILITY", "off_grid", { startsAt: "2026-06-01T09:01Z", blocked: conflict }],
    [
      "OUTSIDE_AVAILABILITY",
      "outside_availability",
      {
        startsAt: "2026-06-01T16:00Z",
        bookingType: { ...request().bookingType, durationMinutes: 90, slotIntervalMinutes: 60 },
        blocked: [
          { startMs: toEpochMs("2026-06-01T16:00Z"), endMs: toEpochMs("2026-06-01T18:00Z") },
        ],
      },
    ],
    ["SLOT_UNAVAILABLE", "blocked_range_overlap", { blocked: conflict, externalBusy: conflict }],
    ["SLOT_UNAVAILABLE", "external_busy_overlap", { externalBusy: conflict }],
  ] as const)("C39/C40/D1/D6: %s/%s wins over later failures", (code, reason, overrides) => {
    const value = input(overrides);
    expect(validateBookingRequest(value)).toEqual({
      valid: false,
      code,
      details: { reason, value: new Date(value.startsAt).toISOString() },
    });
  });

  it("C38: rejects duration mismatch; invalid explicit numeric durations fail first", () => {
    for (const durationMinutes of [
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      "60",
      null,
    ]) {
      expect(() =>
        validateBookingRequest(
          input({ durationMinutes } as unknown as Partial<ValidateBookingRequestInput>),
        ),
      ).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_booking_rule", value: expect.any(String) },
        }),
      );
    }
    expect(() => validateBookingRequest(input({ durationMinutes: 30 }))).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "duration_mismatch", value: "30" },
      }),
    );
  });

  it("C40: notice equality qualifies; past or one millisecond earlier starts reject", () => {
    const rules = { ...request().bookingType, minNoticeMinutes: 60 };
    expect(
      validateBookingRequest(input({ now: "2026-06-01T08:00Z", bookingType: rules })).valid,
    ).toBe(true);
    expect(
      validateBookingRequest(input({ now: "2026-06-01T08:00:00.001Z", bookingType: rules })),
    ).toMatchObject({ valid: false, details: { reason: "min_notice" } });
  });

  it("validates malformed JS, instants, complete snapshots, options and budgets before rejection", () => {
    for (const malformed of [null, undefined, [], 1, "request"]) {
      expect(() =>
        validateBookingRequest(malformed as unknown as ValidateBookingRequestInput),
      ).toThrowError(
        expect.objectContaining({
          details: { reason: "invalid_slot_input", value: expect.any(String) },
        }),
      );
    }
    expect(() => validateBookingRequest(input({ startsAt: "2026-06-01T09:00" }))).toThrowError(
      expect.objectContaining({ details: expect.objectContaining({ reason: "missing_offset" }) }),
    );
    expect(() =>
      validateBookingRequest(input({ startsAt: "9999-12-31T23:59:59.999Z" })),
    ).toThrowError(
      expect.objectContaining({ details: expect.objectContaining({ reason: "out_of_range" }) }),
    );
    for (const key of ["blocked", "externalBusy"] as const) {
      expect(() =>
        validateBookingRequest(
          input({ now: "2027-01-01T00:00Z", [key]: [{ startMs: 2, endMs: 1 }] }),
        ),
      ).toThrowError(BookingError);
    }
    expect(() => validateBookingRequest(input(), { maxCandidates: 0 })).toThrowError(BookingError);
    const duplicate = input();
    duplicate.schedule.overrides[0]!.intervals.push({ start: "09:00", end: "17:00" });
    expect(() => validateBookingRequest(duplicate, { maxCandidates: 1 })).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ reason: "candidates_too_large" }),
      }),
    );
    expect(() => validateBookingRequest(input(), { maxIntervals: 3 })).not.toThrow();
  });

  it("permits overlap with an omitted old allocation; another allocation still rejects", () => {
    expect(validateBookingRequest(input()).valid).toBe(true);
    expect(validateBookingRequest(input({ blocked: conflict })).valid).toBe(false);
    expect(
      validateBookingRequest(input({ startsAt: "2026-06-01T10:00Z", blocked: conflict })).valid,
    ).toBe(true);
  });

  it("preserves containment for bookings spanning multiple adjacent days", () => {
    const value = input({
      bookingType: { ...request().bookingType, durationMinutes: 3000 },
      schedule: {
        timeZone: "UTC",
        rules: [],
        overrides: [1, 2, 3, 4].map((day) => ({
          date: `2026-06-0${day}`,
          intervals: [{ start: "00:00", end: "24:00" }],
        })),
      },
      startsAt: "2026-06-01T00:00Z",
    });
    expect(validateBookingRequest(value)).toEqual({
      valid: true,
      slot: generateSlots({
        ...value,
        range: { from: "2026-06-01T00:00Z", to: "2026-06-03T00:00Z" },
      }).slots[0],
    });
  });

  it("does not mutate frozen inputs/options or read the clock; outputs own resource arrays", () => {
    const value = input();
    const options = { maxCandidates: 10 };
    freeze(value);
    freeze(options);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("clock");
    });
    try {
      const result = validateBookingRequest(value, options);
      expect(result.valid).toBe(true);
      if (result.valid) result.slot.resourceIds.push("changed");
      expect(validateBookingRequest(value, options)).toEqual({
        valid: true,
        slot: generateSlots(request()).slots[0],
      });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("trusted manual placement", () => {
  const manual = { placement: "manual" } as const;

  it.each([
    ["min_notice", { now: "2026-06-01T09:59:59.999Z" }],
    ["outside_booking_window", { startsAt: "2027-06-01T09:00Z" }],
    ["off_grid", { startsAt: "2026-06-01T09:07:12.345Z" }],
    [
      "outside_availability",
      {
        startsAt: "2026-06-01T16:00Z",
        bookingType: { ...request().bookingType, durationMinutes: 90, slotIntervalMinutes: 60 },
      },
    ],
  ] as const)("skips %s only through trusted options", (reason, overrides) => {
    const value = { ...input(overrides), placement: "manual" };
    const scheduled = validateBookingRequest(value);
    expect(scheduled).toMatchObject({ valid: false, details: { reason } });
    const forwarded = { maxRangeDays: 62, placement: "manual" };
    expect(validateBookingRequest(value, forwarded)).toEqual(scheduled);
    expect(validateBookingRequestForStaff(value, { placement: "scheduled" })).toEqual(scheduled);
    expect(validateBookingRequestForStaff(value, manual)).toEqual({
      valid: true,
      slot: {
        startsAt: new Date(value.startsAt).toISOString(),
        endsAt: new Date(
          toEpochMs(value.startsAt) + value.bookingType.durationMinutes * 60_000,
        ).toISOString(),
        resourceIds: ["resource"],
      },
    });
  });

  it("does not expand schedules or enumerate starts for manual placement", () => {
    const value = input({
      bookingType: { ...request().bookingType, durationMinutes: 527_040 },
      schedule: {
        timeZone: "UTC",
        rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
          weekday,
          start: "00:00",
          end: "24:00",
        })),
        overrides: [],
      },
    });
    const limits = { maxIntervals: 8 };
    expect(() => validateBookingRequestForStaff(value, limits)).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ reason: "expansion_too_large" }),
      }),
    );
    expect(validateBookingRequestForStaff(value, { ...manual, ...limits }).valid).toBe(true);
  });

  it.each(["2026-06-01T10:00:00.000Z", "2026-06-01T10:00:00.001Z"])(
    "refuses an ended booking before conflicts even with a trailing buffer at %s",
    (now) => {
      const bookingType = { ...request().bookingType, bufferAfterMinutes: 5 };
      expect(
        validateBookingRequestForStaff(input({ now, bookingType, blocked: conflict }), manual),
      ).toEqual({
        valid: false,
        code: "MIN_NOTICE_VIOLATION",
        details: { reason: "min_notice", value: "2026-06-01T09:00:00.000Z" },
      });
    },
  );

  it("checks both buffers, stored conflicts first, and permits half-open adjacency", () => {
    const bookingType = { ...request().bookingType, bufferBeforeMinutes: 5, bufferAfterMinutes: 5 };
    const before = {
      startMs: toEpochMs("2026-06-01T08:00Z"),
      endMs: toEpochMs("2026-06-01T08:55Z"),
    };
    const after = {
      startMs: toEpochMs("2026-06-01T10:05Z"),
      endMs: toEpochMs("2026-06-01T11:00Z"),
    };
    const value = input({ bookingType, blocked: [before], externalBusy: [after] });
    expect(validateBookingRequestForStaff(value, manual).valid).toBe(true);
    after.startMs -= 1;
    expect(validateBookingRequestForStaff(value, manual)).toMatchObject({
      valid: false,
      code: "SLOT_UNAVAILABLE",
      details: { reason: "external_busy_overlap" },
    });
    before.endMs += 1;
    expect(validateBookingRequestForStaff(value, manual)).toMatchObject({
      valid: false,
      code: "SLOT_UNAVAILABLE",
      details: { reason: "blocked_range_overlap" },
    });
  });

  it.each([false, "force", null])("rejects malformed placement %#", (placement) => {
    expect(() =>
      validateBookingRequestForStaff(input(), { placement: placement as "manual" }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "invalid_slot_input" }),
      }),
    );
  });

  it.each([
    ["out_of_range", { bookingType: { ...request().bookingType, durationMinutes: 527_041 } }],
    ["duration_mismatch", { durationMinutes: 30 }],
    ["invalid_resource_ids", { resourceIds: [] }],
    ["invalid_interval", { externalBusy: [{ startMs: 2, endMs: 1 }] }],
    ["invalid_booking_rule", { bookingType: { ...request().bookingType, slotIntervalMinutes: 0 } }],
  ] as const)("still validates %s before the end cutoff", (reason, overrides) => {
    expect(() =>
      validateBookingRequestForStaff(input({ ...overrides, now: "2027-01-01T00:00Z" }), manual),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason }),
      }),
    );
  });
});

describe("staff recording of ended visits", () => {
  const options = { placement: "manual", allowEnded: true } as const;
  const ended = { now: "2026-06-01T10:00:00Z" };

  it("skips only the end cutoff and still checks stored and external conflicts", () => {
    expect(validateBookingRequestForStaff(input(ended), options).valid).toBe(true);
    for (const busy of [{ blocked: conflict }, { externalBusy: conflict }]) {
      expect(validateBookingRequestForStaff(input({ ...ended, ...busy }), options)).toMatchObject({
        valid: false,
        code: "SLOT_UNAVAILABLE",
      });
    }
    const forwarded = { maxRangeDays: 62, ...options };
    expect(validateBookingRequest(input(ended), forwarded).valid).toBe(false);
  });

  it.each([
    { allowEnded: true },
    { placement: "scheduled", allowEnded: true },
    { placement: "manual", allowEnded: 1 },
  ])("rejects invalid ended-placement options %#", (invalid) => {
    expect(() => validateBookingRequestForStaff(input(), invalid as never)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "invalid_slot_input" }),
      }),
    );
  });
});
