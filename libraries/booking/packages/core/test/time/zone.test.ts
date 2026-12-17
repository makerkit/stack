import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { Temporal } from "../../src/internal/temporal.ts";
import { MAX_TIME_INPUT_LENGTH } from "../../src/time/validation.ts";
import { isValidTimeZone, parseTimeZone } from "../../src/time/zone.ts";
import { assertProperty } from "../arbitraries/config.ts";

const acceptedNames = [
  "Europe/Rome",
  "America/New_York",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Pacific/Apia",
  "America/Santiago",
  "America/Sao_Paulo",
  "Europe/London",
  "Australia/Sydney",
  "UTC",
  "GMT",
  "Etc/UTC",
  "Etc/GMT+5",
  "Etc/GMT-14",
] as const;

describe("parseTimeZone", () => {
  it.each(acceptedNames)("accepts %s unchanged", (input) => {
    expect(parseTimeZone(input)).toBe(input);
    expect(isValidTimeZone(input)).toBe(true);
  });

  it.each([
    ["asia/kolkata", "Asia/Kolkata"],
    ["ASIA/CALCUTTA", "Asia/Calcutta"],
    ["utc", "UTC"],
    ["eTc/gMt+5", "Etc/GMT+5"],
  ])("case-normalizes %s to %s", (input, expected) => {
    expect(parseTimeZone(input)).toBe(expected);
    expect(isValidTimeZone(input)).toBe(true);
  });

  it("keeps the Asia/Calcutta alias without mapping it to Asia/Kolkata (DEC001)", () => {
    expect(parseTimeZone("Asia/Calcutta")).toBe("Asia/Calcutta");
  });

  it("accepts inverted Etc/GMT signs (Etc/GMT+5 = UTC−05:00)", () => {
    expect(
      Temporal.ZonedDateTime.from({
        year: 2000,
        month: 1,
        day: 1,
        timeZone: parseTimeZone("Etc/GMT+5"),
      }).offset,
    ).toBe("-05:00");
  });

  it("rejects GMT-05:00 without converting it", () => {
    expect(() => parseTimeZone("GMT-05:00")).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "offset_time_zone", value: "GMT-05:00" },
      }),
    );
  });

  it.each([
    "GMT-05:00",
    "+05:30",
    "-0800",
    "UTC+1",
    "utc-03",
    "UT+5",
    "ut-0330",
    "+1",
    "-12:30",
    "GMT+1234",
  ])("rejects offset-like %s with offset_time_zone", (input) => {
    expect(() => parseTimeZone(input)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "offset_time_zone", value: input },
      }),
    );
    expect(isValidTimeZone(input)).toBe(false);
  });

  it.each([
    ["Mars/Base", "Mars/Base"],
    [" Europe/Rome", " Europe/Rome"],
    ["Europe/Rome ", "Europe/Rome "],
    ["\tUTC", "\tUTC"],
    ["UTC\n", "UTC\n"],
    ["", ""],
    ["x".repeat(MAX_TIME_INPUT_LENGTH), "x".repeat(MAX_TIME_INPUT_LENGTH)],
    ["x".repeat(MAX_TIME_INPUT_LENGTH + 1), "x".repeat(MAX_TIME_INPUT_LENGTH)],
    ["x".repeat(1024 * 1024), "x".repeat(MAX_TIME_INPUT_LENGTH)],
    [42, "42"],
    [null, "null"],
    [undefined, "undefined"],
    [{}, "object"],
  ])("rejects invalid zone case %# with bounded error details", (input, value) => {
    expect(() => parseTimeZone(input as string)).toThrowError(BookingError);
    expect(() => parseTimeZone(input as string)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_time_zone", value },
      }),
    );
    expect(isValidTimeZone(input)).toBe(false);
  });

  it.each(["+05:30", "-0800"])(
    "rejects %s even though the Temporal ponyfill accepts it",
    (input) => {
      expect(() =>
        Temporal.ZonedDateTime.from({ year: 2000, month: 1, day: 1, timeZone: input }),
      ).not.toThrow();
      expect(isValidTimeZone(input)).toBe(false);
    },
  );
});

describe("isValidTimeZone", () => {
  it("mirrors parseTimeZone without throwing for arbitrary inputs", () => {
    assertProperty(
      fc.property(fc.oneof(fc.anything(), fc.constantFrom(...acceptedNames)), (input) => {
        let parses = false;
        try {
          parseTimeZone(input as string);
          parses = true;
        } catch (error) {
          expect(error).toBeInstanceOf(BookingError);
        }
        expect(isValidTimeZone(input)).toBe(parses);
      }),
    );
  });
});
