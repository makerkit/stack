import * as fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { parsePlainDate, parseWallTime } from "../../src/time/local.ts";
import type { ParseWallTimeOptions } from "../../src/time/local.ts";
import { assertProperty } from "../arbitraries/config.ts";

function expectValidation(run: () => unknown, reason: string, value: string): void {
  expect(run).toThrow(BookingError);
  expect(run).toThrowError(
    expect.objectContaining({ code: "VALIDATION_FAILED", details: { reason, value } }),
  );
}

describe("parsePlainDate", () => {
  it.each([
    "0001-01-01",
    "9999-12-31",
    "2026-01-31",
    "2026-04-30",
    "2026-06-30",
    "2026-09-30",
    "2026-11-30",
    "2026-02-28",
    "2024-02-29",
    "2000-02-29",
    "0400-02-29",
    "0004-02-29",
  ])("preserves valid Gregorian date %s", (input) => {
    expect(parsePlainDate(input)).toBe(input);
  });

  it.each([
    "",
    "2026-2-01",
    "2026-02-1",
    "2026/02/01",
    "2026-01-01\n",
    " 2026-01-01",
    "2026-01-01 ",
    "２０２６-01-01",
    "abcd-ef-gh",
    "0000-01-01",
    "10000-01-01",
    "2026-00-01",
    "2026-13-01",
    "2026-01-00",
    "2026-01-32",
    "2026-04-31",
    "2026-02-29",
    "1900-02-29",
    "2100-02-29",
    "0001-02-29",
    "2024-02-30",
  ])("rejects %j with invalid_date", (input) => {
    expectValidation(() => parsePlainDate(input), "invalid_date", input);
  });
});

describe("parseWallTime", () => {
  it.each(["00:00", "09:00", "12:30", "23:59"])("preserves %s", (input) => {
    expect(parseWallTime(input)).toBe(input);
    expect(parseWallTime(input, { allowEndOfDay: true })).toBe(input);
    expect(parseWallTime(input, { allowEndOfDay: false })).toBe(input);
  });

  it("accepts 24:00 only with explicit allowEndOfDay (EC006)", () => {
    expect(parseWallTime("24:00", { allowEndOfDay: true })).toBe("24:00");
    for (const options of [undefined, {}, { allowEndOfDay: false }]) {
      expectValidation(() => parseWallTime("24:00", options), "end_only_time", "24:00");
    }
    // JavaScript callers must pass true, rather than a truthy value.
    expectValidation(
      () => parseWallTime("24:00", { allowEndOfDay: 1 as unknown as boolean }),
      "end_only_time",
      "24:00",
    );
  });

  it.each([
    "",
    "9:00",
    "25:00",
    "12:60",
    "24:01",
    "24:30",
    "09:00:00",
    "0900",
    "00:00\n",
    " 09:00",
    "09:00 ",
    "aa:bb",
    "-1:00",
    "０９:00",
    "09-00",
  ])("rejects %j with invalid_wall_time even in end position", (input) => {
    expectValidation(() => parseWallTime(input), "invalid_wall_time", input);
    expectValidation(
      () => parseWallTime(input, { allowEndOfDay: true }),
      "invalid_wall_time",
      input,
    );
  });

  it("preserves every generated minute of a day", () => {
    assertProperty(
      fc.property(fc.integer({ min: 0, max: 1439 }), (minute) => {
        const input = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
        expect(parseWallTime(input)).toBe(input);
      }),
    );
  });

  it("has only allowEndOfDay as an optional boolean option", () => {
    expectTypeOf<keyof ParseWallTimeOptions>().toEqualTypeOf<"allowEndOfDay">();
    const options: ParseWallTimeOptions = {
      // @ts-expect-error Unknown keys are rejected by TypeScript.
      unknownOption: true,
    };
    expectTypeOf(options).toEqualTypeOf<ParseWallTimeOptions>();
  });
});

describe("local parser input defenses", () => {
  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [42, "42"],
    [true, "boolean"],
    [{}, "object"],
    [[], "object"],
    [new String("09:00"), "object"],
  ] as const)("rejects non-string %j with parser-specific reasons", (input, value) => {
    expectValidation(() => parsePlainDate(input as unknown as string), "invalid_date", value);
    expectValidation(() => parseWallTime(input as unknown as string), "invalid_wall_time", value);
  });

  it("rejects a 1 MB input and truncates details.value (EC005)", () => {
    const input = "1".repeat(1024 * 1024);
    expectValidation(() => parsePlainDate(input), "invalid_date", "1".repeat(64));
    expectValidation(() => parseWallTime(input), "invalid_wall_time", "1".repeat(64));
  });
});
