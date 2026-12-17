import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { checkBookingWindow, getRollingWindowEndMs } from "../../src/slots/booking-window.ts";
import { fromEpochMs, toEpochMs } from "../../src/time/instant.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { scheduleZones } from "../arbitraries/zones.ts";

describe("rolling booking window (DEC010; C34/D6; P14)", () => {
  it.each([
    ["days: 0", "2026-01-12T12:00Z", "UTC", 0, "2026-01-13T00:00Z"],
    ["C34/D6 today plus two days", "2026-01-12T23:30Z", "Asia/Kolkata", 2, "2026-01-15T18:30Z"],
    ["N1 23-hour spring day", "2026-03-08T05:00Z", "America/New_York", 0, "2026-03-09T04:00Z"],
    ["N2 25-hour autumn day", "2026-11-01T04:00Z", "America/New_York", 0, "2026-11-02T05:00Z"],
    ["N3 23.5-hour day", "2026-10-03T13:30Z", "Australia/Lord_Howe", 0, "2026-10-04T13:00Z"],
    ["N3 24.5-hour day", "2026-04-04T13:00Z", "Australia/Lord_Howe", 0, "2026-04-05T13:30Z"],
    ["N4 missing midnight", "2026-09-05T12:00Z", "America/Santiago", 0, "2026-09-06T04:00Z"],
    ["N4 skipped boundary date", "2011-12-29T12:00Z", "Pacific/Apia", 0, "2011-12-30T10:00Z"],
    ["N4 counts nominal dates", "2011-12-29T12:00Z", "Pacific/Apia", 1, "2011-12-30T10:00Z"],
    ["N3 Kathmandu", "2026-01-12T12:00Z", "Asia/Kathmandu", 0, "2026-01-12T18:15Z"],
    ["N3 Chatham", "2026-01-12T12:00Z", "Pacific/Chatham", 0, "2026-01-13T10:15Z"],
    ["leap day", "2024-02-28T12:00Z", "UTC", 1, "2024-03-01T00:00Z"],
    ["year rollover", "2026-12-31T12:00Z", "UTC", 0, "2027-01-01T00:00Z"],
  ] as const)("%s", (_name, now, timeZone, days, end) => {
    const windowEndMs = getRollingWindowEndMs({ nowMs: toEpochMs(now), timeZone, days });
    expect(windowEndMs).toBe(toEpochMs(end));
    expect(checkBookingWindow({ startMs: windowEndMs - 1, windowEndMs })).toBeUndefined();
    for (const startMs of [windowEndMs, windowEndMs + 1]) {
      expect(checkBookingWindow({ startMs, windowEndMs })).toEqual({
        valid: false,
        code: "OUTSIDE_BOOKING_WINDOW",
        details: { reason: "outside_booking_window", value: fromEpochMs(startMs) },
      });
    }
  });

  it("C34/D6 uses the schedule zone when local dates differ", () => {
    const nowMs = toEpochMs("2026-01-12T23:30Z");
    expect(getRollingWindowEndMs({ nowMs, timeZone: "Asia/Kolkata", days: 0 })).toBe(
      toEpochMs("2026-01-13T18:30Z"),
    );
    expect(getRollingWindowEndMs({ nowMs, timeZone: "America/New_York", days: 0 })).toBe(
      toEpochMs("2026-01-13T05:00Z"),
    );
  });

  it("a qualifying start may end beyond the boundary", () => {
    const windowEndMs = getRollingWindowEndMs({
      nowMs: toEpochMs("2026-01-12T12:00Z"),
      timeZone: "UTC",
      days: 0,
    });
    const startMs = windowEndMs - 15 * 60_000;
    expect(startMs + 60 * 60_000).toBeGreaterThan(windowEndMs);
    expect(checkBookingWindow({ startMs, windowEndMs })).toBeUndefined();
  });

  it("rejects a schedule-local year below 0001", () => {
    expect(() =>
      getRollingWindowEndMs({
        nowMs: toEpochMs("0001-01-01T00:00Z"),
        timeZone: "America/New_York",
        days: 0,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: expect.any(String) },
      }),
    );
  });

  it("supports representable year limits without clamping", () => {
    for (const [now, end] of [
      ["0001-01-01T12:00Z", "0001-01-02T00:00Z"],
      ["9999-12-30T12:00Z", "9999-12-31T00:00Z"],
    ]) {
      expect(getRollingWindowEndMs({ nowMs: toEpochMs(now!), timeZone: "UTC", days: 0 })).toBe(
        toEpochMs(end!),
      );
    }
  });

  it("preserves frozen inputs and repeats deterministically", () => {
    const input = Object.freeze({
      nowMs: toEpochMs("2026-03-08T05:00Z"),
      timeZone: "America/New_York",
      days: 2,
    });
    const before = { ...input };
    expect(getRollingWindowEndMs(input)).toBe(getRollingWindowEndMs(input));
    expect(input).toEqual(before);
  });

  it.each(scheduleZones)(
    "P14 agrees with an independent calendar-date oracle in %s",
    (timeZone) => {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      const localDateOrdinal = (ms: number): number => {
        const parts = formatter.formatToParts(ms);
        const field = (name: string): number =>
          Number(parts.find((part) => part.type === name)!.value);
        return Date.UTC(field("year"), field("month") - 1, field("day"));
      };
      assertProperty(
        fc.property(
          fc.integer({ min: toEpochMs("2011-01-01T00:00Z"), max: toEpochMs("2027-01-01T00:00Z") }),
          fc.integer({ min: 0, max: 365 }),
          fc.integer({ min: -86_400_000, max: 86_400_000 }),
          (nowMs, days, delta) => {
            const windowEndMs = getRollingWindowEndMs({ nowMs, timeZone, days });
            const startMs = windowEndMs + delta;
            const expected =
              localDateOrdinal(startMs) < localDateOrdinal(nowMs) + (days + 1) * 86_400_000;
            expect(checkBookingWindow({ startMs, windowEndMs }) === undefined).toBe(expected);
          },
        ),
      );
    },
  );
});
