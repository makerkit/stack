import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import type { GenerateSlotsInput, GenerateSlotsOptions } from "../../src/slots/contracts.ts";
import { validateSlotInput } from "../../src/slots/validate-input.ts";
import { blockedRanges } from "../arbitraries/blocked-ranges.ts";
import { bookingRules } from "../arbitraries/booking-rules.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { queryRange, schedule } from "../arbitraries/schedules.ts";

function input(): GenerateSlotsInput {
  return {
    schedule: {
      timeZone: "UTC",
      rules: [{ weekday: 2, start: "09:00", end: "17:00" }],
      overrides: [{ date: "2026-12-01", intervals: [] }],
    },
    bookingType: {
      durationMinutes: 30,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      minNoticeMinutes: 0,
      bookingWindow: { kind: "rolling", days: 0 },
    },
    resourceIds: ["resource"],
    blocked: [],
    range: { from: "2026-12-01T00:00Z", to: "2026-12-02T00:00Z" },
    now: "2026-11-30T00:00Z",
  };
}

function failure(value: unknown, reason: string, options?: unknown): void {
  try {
    validateSlotInput(value as GenerateSlotsInput, options as GenerateSlotsOptions);
  } catch (error) {
    expect(error).toBeInstanceOf(BookingError);
    const bookingError = error as BookingError;
    expect(bookingError.toJSON()).toMatchObject({
      code: "VALIDATION_FAILED",
      retryable: false,
      details: { reason, value: expect.any(String) },
    });
    expect(Object.keys(bookingError.details).sort()).toEqual(["reason", "value"]);
    expect((bookingError.details.value as string).length).toBeLessThanOrEqual(64);
    return;
  }
  throw new Error(`Expected ${reason}`);
}

function freezeDeep(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const entry of Object.values(value)) freezeDeep(entry);
  Object.freeze(value);
}

function oversized(length: number): unknown[] {
  const values: unknown[] = [];
  values.length = length;
  Object.defineProperty(values, 0, {
    get: () => {
      throw new Error("Traversed oversized array");
    },
  });
  return values;
}

describe("US001 slot validation (DEC003–005/017/018, I5)", () => {
  it("normalizes omitted interval/external busy and keeps zero rules", () => {
    expect(validateSlotInput(input())).toEqual({
      schedule: input().schedule,
      bookingType: { ...input().bookingType, slotIntervalMinutes: 30 },
      resourceIds: ["resource"],
      range: { startMs: 1796083200000, endMs: 1796169600000 },
      nowMs: 1795996800000,
      durationMs: 1_800_000,
      slotIntervalMs: 1_800_000,
      bufferBeforeMs: 0,
      bufferAfterMs: 0,
      minNoticeMs: 0,
      blocked: [],
      externalBusy: [],
      limits: {
        maxRangeDays: 62,
        maxIntervals: 100_000,
        maxCandidates: 100_000,
        maxBusyRanges: 100_000,
      },
    });
  });

  it("normalizes Date/offset instants, explicit rules and frozen unsorted bounds without mutation", () => {
    const value = input();
    value.range.from = new Date("2026-12-01T00:00Z");
    value.range.to = "2026-12-02T05:30+05:30";
    value.now = new Date("2026-11-30T00:00Z");
    value.bookingType = {
      ...value.bookingType,
      slotIntervalMinutes: 15,
      bufferBeforeMinutes: 10,
      bufferAfterMinutes: 20,
      minNoticeMinutes: 60,
    };
    value.blocked = [
      { startMs: 20, endMs: 40 },
      { startMs: 0, endMs: 30 },
      { startMs: 20, endMs: 40 },
    ];
    value.externalBusy = [{ startMs: 40, endMs: 50 }];
    freezeDeep(value);
    const options = Object.freeze({ maxCandidates: 2, maxBusyRanges: 4, maxIntervals: 2 });
    const result = validateSlotInput(value, options);
    expect(result.blocked).toEqual(value.blocked);
    expect(result.externalBusy).toEqual(value.externalBusy);
    expect(result.slotIntervalMs).toBe(900_000);
    expect(result.bufferBeforeMs).toBe(600_000);
    expect(result.bufferAfterMs).toBe(1_200_000);
    expect(result.minNoticeMs).toBe(3_600_000);
    expect(result.limits.maxBusyRanges).toBe(4);
    expect(validateSlotInput(value, options)).toEqual(result);
    expect(result.blocked).not.toBe(value.blocked);
    expect(result.blocked[0]).not.toBe(value.blocked[0]);
    expect(result.externalBusy).not.toBe(value.externalBusy);
    expect(result.externalBusy[0]).not.toBe(value.externalBusy[0]);
    expect(result.resourceIds).not.toBe(value.resourceIds);
    expect(result.bookingType).not.toBe(value.bookingType);
    expect(result.bookingType.bookingWindow).not.toBe(value.bookingType.bookingWindow);
    expect(result.schedule.rules[0]).not.toBe(value.schedule.rules[0]);
    expect(result.schedule.overrides[0]).not.toBe(value.schedule.overrides[0]);
  });

  it.each([undefined, null, 1, "x", []])("rejects wrapper %j", (value) => {
    failure(value, "invalid_slot_input");
  });

  it.each([undefined, null, 1, "x", []])("rejects rules %j", (bookingType) => {
    failure({ ...input(), bookingType }, "invalid_booking_rule");
  });

  it.each([
    "durationMinutes",
    "slotIntervalMinutes",
    "bufferBeforeMinutes",
    "bufferAfterMinutes",
    "minNoticeMinutes",
  ])("validates rule field %s", (field) => {
    for (const value of [null, -1, 0.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      failure(
        { ...input(), bookingType: { ...input().bookingType, [field]: value } },
        "invalid_booking_rule",
      );
    }
    if (field === "durationMinutes" || field === "slotIntervalMinutes") {
      failure(
        { ...input(), bookingType: { ...input().bookingType, [field]: 0 } },
        "invalid_booking_rule",
      );
    }
    if (field !== "slotIntervalMinutes") {
      failure(
        { ...input(), bookingType: { ...input().bookingType, [field]: undefined } },
        "invalid_booking_rule",
      );
    }
    failure(
      { ...input(), bookingType: { ...input().bookingType, [field]: Number.MAX_SAFE_INTEGER } },
      "out_of_range",
    );
  });

  it.each([undefined, null, [], 1, {}, { kind: "other", days: 0 }, { kind: "rolling" }])(
    "rejects window %j",
    (bookingWindow) => {
      failure(
        { ...input(), bookingType: { ...input().bookingType, bookingWindow } },
        "invalid_booking_rule",
      );
    },
  );

  it("validates rolling days and safe day arithmetic", () => {
    for (const days of [-1, 0.5, NaN, Infinity, "1"]) {
      failure(
        {
          ...input(),
          bookingType: { ...input().bookingType, bookingWindow: { kind: "rolling", days } },
        },
        "invalid_booking_rule",
      );
    }
    failure(
      {
        ...input(),
        bookingType: {
          ...input().bookingType,
          bookingWindow: { kind: "rolling", days: Number.MAX_SAFE_INTEGER },
        },
      },
      "out_of_range",
    );
  });

  it.each([undefined, null, "resource", [], ["a", "b"], [""], [1], [null], Array(1)])(
    "EC011: rejects resource IDs %j",
    (resourceIds) => {
      failure({ ...input(), resourceIds }, "invalid_resource_ids");
    },
  );

  it.each([null, 1, "options", []])("rejects options %j", (options) => {
    failure(input(), "invalid_slot_limit", options);
  });

  it.each(["maxRangeDays", "maxIntervals", "maxCandidates", "maxBusyRanges"])(
    "validates limit %s before traversal",
    (field) => {
      for (const value of [null, 0, -1, 1.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        failure(input(), "invalid_slot_limit", { [field]: value });
      }
      const key = field as keyof GenerateSlotsOptions;
      expect(validateSlotInput(input(), { [field]: Number.MAX_SAFE_INTEGER }).limits[key]).toBe(
        Number.MAX_SAFE_INTEGER,
      );
    },
  );

  it.each(["blocked", "externalBusy"])(
    "validates complete %s array, including holes and outside-query entries",
    (field) => {
      for (const value of [null, 0, "busy", {}]) {
        failure({ ...input(), [field]: value }, "invalid_busy_range");
      }
      if (field === "blocked") failure({ ...input(), blocked: undefined }, "invalid_busy_range");
      for (const entry of [
        undefined,
        null,
        0,
        [],
        {},
        { startMs: 0 },
        { startMs: "0", endMs: 1 },
        { startMs: 0, endMs: "1" },
        { startMs: NaN, endMs: 1 },
        { startMs: 0, endMs: Infinity },
        { startMs: 0.1, endMs: 1 },
        { startMs: 0, endMs: 1.1 },
      ]) {
        failure({ ...input(), [field]: [entry] }, "invalid_busy_range");
      }
      failure({ ...input(), [field]: Array(1) }, "invalid_busy_range");
      failure({ ...input(), [field]: [{ startMs: 0, endMs: 0 }] }, "empty_interval"); // C37/D5
      failure({ ...input(), [field]: [{ startMs: 1, endMs: 0 }] }, "invalid_interval");
      failure({ ...input(), [field]: [{ startMs: -62135596800001, endMs: 0 }] }, "out_of_range");
      failure({ ...input(), [field]: [{ startMs: 0, endMs: 253402300800000 }] }, "out_of_range");
      failure(
        { ...input(), [field]: [{ startMs: 0, endMs: Number.MAX_SAFE_INTEGER + 1 }] },
        "out_of_range",
      );
      expect(
        validateSlotInput({
          ...input(),
          [field]: [{ startMs: -62135596800000, endMs: 253402300799999 }],
        }),
      ).toBeDefined();
    },
  );

  it("EC012: checks combined busy lengths before reading elements", () => {
    failure({ ...input(), blocked: oversized(100_001) }, "busy_ranges_too_large");
    failure({ ...input(), externalBusy: oversized(100_001) }, "busy_ranges_too_large");
    failure(
      { ...input(), blocked: oversized(2), externalBusy: oversized(2) },
      "busy_ranges_too_large",
      { maxBusyRanges: 3 },
    );
    expect(
      validateSlotInput({ ...input(), blocked: [{ startMs: 0, endMs: 1 }] }, { maxBusyRanges: 1 })
        .blocked,
    ).toHaveLength(1);
    failure(
      { ...input(), schedule: { ...input().schedule, rules: oversized(100_001) } },
      "expansion_too_large",
    );
  });

  it("preserves expansion and time parser reasons", () => {
    failure({ ...input(), schedule: null }, "invalid_schedule");
    failure({ ...input(), range: null }, "invalid_interval");
    failure({ ...input(), now: "2026-11-30T00:00" }, "missing_offset");
    failure({ ...input(), now: "x".repeat(1000) }, "invalid_instant");
    failure({ ...input(), now: "2026-11-30T00:00:00.0001Z" }, "sub_millisecond");
    failure(
      { ...input(), schedule: { ...input().schedule, timeZone: "Bogus/Zone" } },
      "invalid_time_zone",
    );
    failure(
      { ...input(), range: { from: "2026-12-01T00:00Z", to: "2026-12-01T00:00Z" } },
      "empty_interval",
    );
    failure(
      { ...input(), range: { from: "2026-12-02T00:00Z", to: "2026-12-01T00:00Z" } },
      "invalid_interval",
    );
    failure(
      { ...input(), range: { from: "2026-12-01T00:00Z", to: "2027-02-01T00:00:00.001Z" } },
      "range_too_large",
    );
    expect(
      validateSlotInput({
        ...input(),
        range: { from: "2026-12-01T00:00Z", to: "2027-02-01T00:00Z" },
      }).range.endMs,
    ).toBe(1801440000000);
  });

  it("checks derived expansion, notice and buffer bounds before enumeration", () => {
    failure(
      { ...input(), range: { from: "9999-12-30T00:00Z", to: "9999-12-31T23:59:59.999Z" } },
      "out_of_range",
    );
    failure(
      {
        ...input(),
        range: { from: "0001-01-01T00:00Z", to: "0001-01-02T00:00Z" },
        bookingType: { ...input().bookingType, bufferBeforeMinutes: 1 },
      },
      "out_of_range",
    );
    failure(
      {
        ...input(),
        now: "9999-12-31T23:59:59.999Z",
        bookingType: { ...input().bookingType, minNoticeMinutes: 1 },
      },
      "out_of_range",
    );
    failure(
      { ...input(), bookingType: { ...input().bookingType, bufferAfterMinutes: 5_000_000_000 } },
      "out_of_range",
    );
  });

  it("reusable rules/busy/schedule arbitraries normalize deterministically across shared zones", () => {
    const contexts = schedule.chain((definition) =>
      queryRange(definition.timeZone).map((range) => ({ definition, range })),
    );
    assertProperty(
      fc.property(
        contexts,
        bookingRules,
        blockedRanges,
        blockedRanges,
        ({ definition, range }, rules, blocked, externalBusy) => {
          const value = {
            ...input(),
            schedule: definition,
            range,
            bookingType: rules,
            blocked,
            externalBusy,
          };
          freezeDeep(value);
          const normalized = validateSlotInput(value);
          expect(normalized.bookingType.slotIntervalMinutes).toBe(
            rules.slotIntervalMinutes ?? rules.durationMinutes,
          );
          expect(normalized.blocked).toEqual(blocked);
          expect(normalized.externalBusy).toEqual(externalBusy);
          expect(validateSlotInput(value)).toEqual(normalized);
        },
      ),
    );
  });
});
