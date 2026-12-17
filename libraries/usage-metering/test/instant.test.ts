import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import { readInstant } from "../src/instant.ts";

// Kept identical in @makerkit/entitlements and @makerkit/usage-metering, like src/instant.ts.
const minTime = -62_135_596_800_000;
const maxTime = 253_402_300_799_999;

describe("readInstant", () => {
  it.each<[string, unknown, number]>([
    ["Z", "2026-07-01T00:00Z", Date.UTC(2026, 6, 1)],
    ["lowercase t and z", "2026-07-01t00:00:00z", Date.UTC(2026, 6, 1)],
    ["a positive offset", "2026-07-01T05:30+05:30", Date.UTC(2026, 6, 1)],
    ["a negative offset", "2026-06-30T17:00:00-07:00", Date.UTC(2026, 6, 1)],
    ["one fraction digit", "2026-07-01T00:00:00.1Z", Date.UTC(2026, 6, 1, 0, 0, 0, 100)],
    ["milliseconds", "2026-07-01T00:00:00.123Z", Date.UTC(2026, 6, 1, 0, 0, 0, 123)],
    ["a leap day", "2024-02-29T00:00Z", Date.UTC(2024, 1, 29)],
    ["the first instant", "0001-01-01T00:00:00.000Z", minTime],
    ["the last instant", "9999-12-31T23:59:59.999Z", maxTime],
    ["an offset that resolves inside the range", "0001-01-01T00:01+00:01", minTime],
    ["a Date", new Date(Date.UTC(2026, 6, 1)), Date.UTC(2026, 6, 1)],
    ["the last Date", new Date(maxTime), maxTime],
    [
      "a Date from another realm",
      runInNewContext("new Date(Date.UTC(2026, 6, 1))"),
      Date.UTC(2026, 6, 1),
    ],
  ])("accepts %s", (_, input, expected) => {
    expect(readInstant(input)).toBe(expected);
  });

  it.each<[unknown, string]>([
    ["1", "invalid_instant"],
    ["March 7, 2026", "invalid_instant"],
    ["2026-07-01", "invalid_instant"],
    ["2026-07-01T00:00Z\n", "invalid_instant"],
    [" 2026-07-01T00:00Z", "invalid_instant"],
    ["2026-07-01T00:00:00", "missing_offset"],
    ["2026-07-01t00:00", "missing_offset"],
    ["2026-07-01T00:00:00.1234Z", "sub_millisecond"],
    ["2026-07-01T00:00:00.123456789Z", "sub_millisecond"],
    ["0000-01-01T00:00Z", "out_of_range"],
    ["0001-01-01T00:00:00+00:01", "out_of_range"],
    ["9999-12-31T23:59:59-23:59", "out_of_range"],
    ["9999-12-31T23:59:59.999-00:01", "out_of_range"],
    ["2026-02-30T00:00Z", "invalid_instant"],
    ["2025-02-29T00:00Z", "invalid_instant"],
    ["2026-13-01T00:00Z", "invalid_instant"],
    ["2026-00-10T00:00Z", "invalid_instant"],
    ["2026-07-00T00:00Z", "invalid_instant"],
    ["2026-07-01T24:00Z", "invalid_instant"],
    ["2026-07-01T23:60Z", "invalid_instant"],
    ["2026-07-01T00:00:60Z", "invalid_instant"],
    ["2026-07-01T00:00+24:00", "invalid_instant"],
    ["2026-07-01T00:00+05:60", "invalid_instant"],
    ["2026-07-01T00:00+0530", "invalid_instant"],
    [new Date(Number.NaN), "invalid_instant"],
    [new Date(maxTime + 1), "out_of_range"],
    [new Date(minTime - 1), "out_of_range"],
    [1_767_225_600_000, "invalid_instant"],
    [null, "invalid_instant"],
    [runInNewContext("new Date(NaN)"), "invalid_instant"],
  ])("refuses %j as %s", (input, reason) => {
    expect(readInstant(input)).toBe(reason);
  });

  it("refuses an object that only inherits from Date.prototype", () => {
    expect(readInstant(Object.create(Date.prototype))).toBe("invalid_instant");
  });
});
