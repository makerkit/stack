import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import type { LocalParts, ToLocalPartsInput } from "../../src/presentation/to-local-parts.ts";
import { toLocalParts } from "../../src/presentation/to-local-parts.ts";

describe("toLocalParts (DEC016; ADR-0002/0005; I5)", () => {
  it("returns the exact serializable shape and preserves sub-minute fields", () => {
    const parts = toLocalParts({ instant: "2026-01-12T23:45:37.042-05:00", timeZone: "utc" });
    expectTypeOf(parts).toEqualTypeOf<LocalParts>();
    expect(parts).toEqual({
      date: "2026-01-13",
      time: "04:45",
      second: 37,
      millisecond: 42,
      offset: "+00:00",
      timeZone: "UTC",
    });
    expect(JSON.parse(JSON.stringify(parts))).toEqual(parts);
  });

  it.each([
    ["2026-11-01T05:00:12.345Z", "-04:00"],
    ["2026-11-01T06:00:12.345Z", "-05:00"],
  ])("N2 preserves the offset identity of %s", (instant, offset) => {
    expect(toLocalParts({ instant, timeZone: "America/New_York" })).toEqual({
      date: "2026-11-01",
      time: "01:00",
      second: 12,
      millisecond: 345,
      offset,
      timeZone: "America/New_York",
    });
  });

  it.each([
    ["N3 Kathmandu", "2026-01-12T00:00:00Z", "Asia/Kathmandu", "2026-01-12", "05:45", "+05:45"],
    ["N3 Chatham", "2026-01-12T00:00:00Z", "Pacific/Chatham", "2026-01-12", "13:45", "+13:45"],
    [
      "N3 Lord Howe earlier",
      "2026-04-04T14:45:00Z",
      "Australia/Lord_Howe",
      "2026-04-05",
      "01:45",
      "+11:00",
    ],
    [
      "N3 Lord Howe later",
      "2026-04-04T15:15:00Z",
      "Australia/Lord_Howe",
      "2026-04-05",
      "01:45",
      "+10:30",
    ],
    [
      "N3 Apia before skipped date",
      "2011-12-30T09:59:00Z",
      "Pacific/Apia",
      "2011-12-29",
      "23:59",
      "-10:00",
    ],
    [
      "N3 Apia after skipped date",
      "2011-12-30T10:00:00Z",
      "Pacific/Apia",
      "2011-12-31",
      "00:00",
      "+14:00",
    ],
    [
      "N4 Santiago before midnight gap",
      "2026-09-06T03:59:00Z",
      "America/Santiago",
      "2026-09-05",
      "23:59",
      "-04:00",
    ],
    [
      "N4 Santiago after midnight gap",
      "2026-09-06T04:00:00Z",
      "America/Santiago",
      "2026-09-06",
      "01:00",
      "-03:00",
    ],
  ])("%s", (_name, instant, timeZone, date, time, offset) => {
    expect(toLocalParts({ instant, timeZone })).toEqual({
      date,
      time,
      second: 0,
      millisecond: 0,
      offset,
      timeZone,
    });
  });

  it("preserves historical offset seconds rather than rounding to minutes", () => {
    expect(toLocalParts({ instant: "1890-01-01T00:00:00.007Z", timeZone: "Europe/Paris" })).toEqual(
      {
        date: "1890-01-01",
        time: "00:09",
        second: 21,
        millisecond: 7,
        offset: "+00:09:21",
        timeZone: "Europe/Paris",
      },
    );
  });

  it("accepts Date input without mutation and returns fresh records", () => {
    const instant = Object.freeze(new Date("2026-01-12T00:00:00.999Z"));
    const input = Object.freeze({ instant, timeZone: "Asia/Calcutta" });
    const first = toLocalParts(input);
    const second = toLocalParts(input);
    expect(first).toEqual({
      date: "2026-01-12",
      time: "05:30",
      second: 0,
      millisecond: 999,
      offset: "+05:30",
      timeZone: "Asia/Calcutta",
    });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(instant.toISOString()).toBe("2026-01-12T00:00:00.999Z");
  });

  it.each([
    [undefined, "undefined"],
    [null, "null"],
    [[], "object"],
    ["x".repeat(100), "x".repeat(64)],
    [42, "42"],
    [true, "boolean"],
  ])("rejects malformed wrapper %# with bounded details", (input, expectedValue) => {
    expect(() => toLocalParts(input as unknown as ToLocalPartsInput)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: {
          reason: "invalid_local_parts_input",
          value: expectedValue,
        },
      }),
    );
  });

  it.each([
    [{}, "invalid_instant", "undefined"],
    [{ instant: "2026-01-12T00:00Z" }, "invalid_time_zone", "undefined"],
    [{ instant: "2026-01-12T00:00", timeZone: "UTC" }, "missing_offset", "2026-01-12T00:00"],
    [
      { instant: "2026-01-12T00:00:00.0001Z", timeZone: "UTC" },
      "sub_millisecond",
      "2026-01-12T00:00:00.0001Z",
    ],
    [{ instant: new Date(Number.NaN), timeZone: "UTC" }, "invalid_instant", "Invalid Date"],
    [{ instant: "0000-01-01T00:00Z", timeZone: "UTC" }, "out_of_range", "0000-01-01T00:00Z"],
    [{ instant: "2026-01-12T00:00Z", timeZone: "Mars/Base" }, "invalid_time_zone", "Mars/Base"],
    [{ instant: "2026-01-12T00:00Z", timeZone: "+05:45" }, "offset_time_zone", "+05:45"],
    [{ instant: "x".repeat(100), timeZone: "UTC" }, "invalid_instant", "x".repeat(64)],
  ])("propagates parser errors for case %#", (input, reason, value) => {
    const call = () => toLocalParts(input as ToLocalPartsInput);
    expect(call).toThrowError(BookingError);
    expect(call).toThrowError(
      expect.objectContaining({ code: "VALIDATION_FAILED", details: { reason, value } }),
    );
  });

  it.each([
    ["0001-01-01T00:00:00.000Z", "Etc/GMT+1"],
    ["9999-12-31T23:59:59.999Z", "Etc/GMT-1"],
  ])("rejects unsupported local years projected from %s", (instant, timeZone) => {
    expect(() => toLocalParts({ instant, timeZone })).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: instant },
      }),
    );
  });

  it.each([
    ["0001-01-01T00:00:00.000Z", "0001-01-01", "00:00", 0, 0],
    ["9999-12-31T23:59:59.999Z", "9999-12-31", "23:59", 59, 999],
  ] as const)(
    "accepts supported local-year boundary %s",
    (instant, date, time, second, millisecond) => {
      expect(toLocalParts({ instant, timeZone: "UTC" })).toEqual({
        date,
        time,
        second,
        millisecond,
        offset: "+00:00",
        timeZone: "UTC",
      });
    },
  );
});
