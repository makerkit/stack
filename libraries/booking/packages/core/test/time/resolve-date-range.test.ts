import * as fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { BookingError, resolveDateRange } from "../../src/index.ts";
import type { ResolveDateRangeInput, ResolveDateRangeResult } from "../../src/index.ts";
import { Temporal } from "../../src/internal/temporal.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { scheduleZones } from "../arbitraries/zones.ts";

describe("resolveDateRange (PRD 11 US024/DEC003; ADR-0002; I5)", () => {
  it.each([
    ["UTC", "2026-01-12", "2026-01-13", "2026-01-12T00:00:00.000Z", "2026-01-14T00:00:00.000Z"],
    [
      "Asia/Kathmandu",
      "2026-01-12",
      "2026-01-12",
      "2026-01-11T18:15:00.000Z",
      "2026-01-12T18:15:00.000Z",
    ],
    [
      "America/New_York",
      "2026-03-08",
      "2026-03-08",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    ],
    [
      "America/New_York",
      "2026-11-01",
      "2026-11-01",
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T05:00:00.000Z",
    ],
    [
      "America/Santiago",
      "2026-09-06",
      "2026-09-06",
      "2026-09-06T04:00:00.000Z",
      "2026-09-07T03:00:00.000Z",
    ],
    [
      "America/Havana",
      "2026-03-08",
      "2026-03-08",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    ],
    [
      "Asia/Beirut",
      "2026-03-29",
      "2026-03-29",
      "2026-03-28T22:00:00.000Z",
      "2026-03-29T21:00:00.000Z",
    ],
    [
      "America/Havana",
      "2026-11-01",
      "2026-11-01",
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T05:00:00.000Z",
    ],
    [
      "Pacific/Apia",
      "2011-12-30",
      "2011-12-30",
      "2011-12-30T10:00:00.000Z",
      "2011-12-30T10:00:00.000Z",
    ],
    [
      "Pacific/Apia",
      "2011-12-29",
      "2011-12-30",
      "2011-12-29T10:00:00.000Z",
      "2011-12-30T10:00:00.000Z",
    ],
    [
      "Pacific/Apia",
      "2011-12-30",
      "2011-12-31",
      "2011-12-30T10:00:00.000Z",
      "2011-12-31T10:00:00.000Z",
    ],
    // This historical gap spans midnight: compatible 00:00 would land at 01:00,
    // but the actual day begins at 00:30.
    [
      "America/Toronto",
      "1919-03-31",
      "1919-03-31",
      "1919-03-31T04:30:00.000Z",
      "1919-04-01T04:00:00.000Z",
    ],
    ["UTC", "2024-02-29", "2024-02-29", "2024-02-29T00:00:00.000Z", "2024-03-01T00:00:00.000Z"],
    ["UTC", "0001-01-01", "0001-01-01", "0001-01-01T00:00:00.000Z", "0001-01-02T00:00:00.000Z"],
    ["UTC", "9999-12-30", "9999-12-30", "9999-12-30T00:00:00.000Z", "9999-12-31T00:00:00.000Z"],
  ])("N1–N4 resolves %s %s through %s", (timeZone, from, to, start, end) => {
    const input = Object.freeze({ from, to, timeZone });
    const result = resolveDateRange(input);

    expectTypeOf(result).toEqualTypeOf<ResolveDateRangeResult>();
    expect(result).toEqual({ range: { from: start, to: end } });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(resolveDateRange(input).range).not.toBe(result.range);
  });

  it.each([
    [null, "invalid_interval", "null"],
    [undefined, "invalid_interval", "undefined"],
    [[], "invalid_interval", "object"],
    [{}, "invalid_date", "undefined"],
    [{ from: "2026-02-30", to: "2026-03-01", timeZone: "UTC" }, "invalid_date", "2026-02-30"],
    [{ from: "2026-01-01", to: "x".repeat(100), timeZone: "UTC" }, "invalid_date", "x".repeat(64)],
    [{ from: "0000-01-01", to: "2026-01-01", timeZone: "UTC" }, "invalid_date", "0000-01-01"],
    [{ from: "2026-01-01", to: "+010000-01-01", timeZone: "UTC" }, "invalid_date", "+010000-01-01"],
    [
      { from: "2026-01-01", to: "2026-01-01", timeZone: "Mars/Base" },
      "invalid_time_zone",
      "Mars/Base",
    ],
    [{ from: "2026-01-01", to: "2026-01-01", timeZone: "+05:30" }, "offset_time_zone", "+05:30"],
    [
      { from: "2026-01-02", to: "2026-01-01", timeZone: "UTC" },
      "invalid_interval",
      "2026-01-02/2026-01-01",
    ],
    [{ from: "9999-12-31", to: "9999-12-31", timeZone: "UTC" }, "out_of_range", "9999-12-31"],
    [
      { from: "0001-01-01", to: "0001-01-01", timeZone: "Etc/GMT-1" },
      "out_of_range",
      "-62135600400000",
    ],
  ])("rejects invalid input %# with existing bounded reasons", (input, reason, value) => {
    const call = () => resolveDateRange(input as ResolveDateRangeInput);

    expect(call).toThrowError(BookingError);
    expect(call).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason, value },
      }),
    );
  });

  it.each(scheduleZones)(
    "covers exactly the requested local dates in %s",
    (timeZone) => {
      const baseDay = Temporal.PlainDate.from("2000-01-01");

      assertProperty(
        fc.property(
          fc.integer({ min: 0, max: 365 * 40 }),
          fc.integer({ min: 0, max: 62 }),
          (offset, length) => {
            const firstDay = baseDay.add({ days: offset });
            const lastDay = firstDay.add({ days: length });
            const afterLast = lastDay.add({ days: 1 });
            const { range } = resolveDateRange({
              from: firstDay.toString(),
              to: lastDay.toString(),
              timeZone,
            });
            const start = Temporal.Instant.from(range.from).toZonedDateTimeISO(timeZone);
            const end = Temporal.Instant.from(range.to).toZonedDateTimeISO(timeZone);
            const beforeStart = start.subtract({ milliseconds: 1 });
            const beforeEnd = end.subtract({ milliseconds: 1 });

            expect(range.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
            expect(range.to).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
            expect(start.epochMilliseconds).toBeLessThanOrEqual(end.epochMilliseconds);
            expect(
              Temporal.PlainDate.compare(start.toPlainDate(), firstDay),
            ).toBeGreaterThanOrEqual(0);
            expect(Temporal.PlainDate.compare(beforeStart.toPlainDate(), firstDay)).toBeLessThan(0);
            expect(Temporal.PlainDate.compare(end.toPlainDate(), afterLast)).toBeGreaterThanOrEqual(
              0,
            );
            expect(Temporal.PlainDate.compare(beforeEnd.toPlainDate(), afterLast)).toBeLessThan(0);
          },
        ),
      );
    },
    30_000,
  );
});
