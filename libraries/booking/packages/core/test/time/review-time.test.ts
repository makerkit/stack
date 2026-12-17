import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import { expandSchedule } from "../../src/index.ts";
import { toEpochMs } from "../../src/time/instant.ts";
import { describeInput } from "../../src/time/validation.ts";
import { parseTimeZone } from "../../src/time/zone.ts";

const range = { from: "2026-06-08T00:00Z", to: "2026-06-09T00:00Z" };

function expandInZone(timeZone: string): unknown {
  return expandSchedule({
    schedule: {
      timeZone,
      rules: [{ weekday: 1, start: "09:00", end: "10:00" }],
      overrides: [],
    },
    range,
  });
}

describe("review time regressions", () => {
  it.each([
    "2020-01-01T00:00+05:30",
    "20200101T0000+0530",
    "2020-01-01T00:00Z",
    "2020-01-01T00:00Z[Asia/Kolkata]",
    "2020-01-01[Europe/Paris]",
    "2020-01-01T00:00+05:30[u-ca=japanese]",
    "2020-01-01T00:00Z[Asia/Kolkata][u-ca=iso8601]",
    "2020-01-01T00:00+05:30[Asia/Kolkata]",
    "2020-01-01T00:00:00-08:00[America/Los_Angeles]",
    "T00:00+05:30",
    "1970-01-01T00:00z",
  ])("CT1 rejects date-time zone %s through both paths", (timeZone) => {
    const expected = expect.objectContaining({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_time_zone", value: timeZone },
    });

    expect(() => parseTimeZone(timeZone)).toThrowError(expected);
    expect(() => expandInZone(timeZone)).toThrowError(expected);
  });

  it.each(["GMT+0", "GMT-0", "GMT0"])("CT4 accepts IANA backward link %s", (timeZone) => {
    expect(parseTimeZone(timeZone)).toBe(timeZone);
    expect(expandInZone(timeZone)).toEqual(expandInZone("UTC"));
  });

  it("CT2 rejects a fake Date with a domain error", () => {
    const input: Date = Object.create(Date.prototype);

    expect(() => toEpochMs(input)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_instant", value: "object" },
      }),
    );
  });

  it("CT2 accepts a cross-realm Date", () => {
    const input: Date = runInNewContext("new Date(0)");

    expect(toEpochMs(input)).toBe(0);
  });

  it("CT2 reads Date subclass milliseconds without calling overrides", () => {
    class CustomDate extends Date {
      override getTime(): number {
        throw new Error("Do not call the override");
      }
    }

    expect(toEpochMs(new CustomDate(123))).toBe(123);
  });

  it("CT2 maps a forged Date tag to a domain error", () => {
    const input = { [Symbol.toStringTag]: "Date" } as unknown as Date;

    expect(() => toEpochMs(input)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_instant", value: "object" },
      }),
    );
  });

  it.each([42, -17, 0, 0.5, 172800000])("describes finite number %s by its value", (value) => {
    expect(describeInput(value)).toBe(String(value));
  });

  it("preserves range_too_large and expansion_too_large numeric details", () => {
    const schedule = { timeZone: "UTC", rules: [], overrides: [] };

    expect(() => expandSchedule({ schedule, range }, { maxRangeDays: 0.5 })).toThrowError(
      expect.objectContaining({ details: { reason: "invalid_expansion_limit", value: "0.5" } }),
    );
    expect(() =>
      expandSchedule(
        { schedule, range: { ...range, to: "2026-06-10T00:00Z" } },
        { maxRangeDays: 1 },
      ),
    ).toThrowError(
      expect.objectContaining({ details: { reason: "range_too_large", value: "172800000" } }),
    );
    expect(() =>
      expandSchedule(
        {
          schedule: {
            ...schedule,
            overrides: [
              { date: "2026-06-08", intervals: [] },
              { date: "2026-06-09", intervals: [] },
            ],
          },
          range,
        },
        { maxIntervals: 1 },
      ),
    ).toThrowError(
      expect.objectContaining({ details: { reason: "expansion_too_large", value: "2" } }),
    );
  });
});
