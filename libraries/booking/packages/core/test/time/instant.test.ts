import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { fromEpochMs, parseInstant, toEpochMs } from "../../src/time/instant.ts";
import type { TimeValidationReason } from "../../src/errors.ts";
import type { InstantInput } from "../../src/types/time.ts";

function expectValidation(
  action: () => unknown,
  reason: TimeValidationReason,
  value: string,
): void {
  expect(action).toThrow(BookingError);
  expect(action).toThrow(
    expect.objectContaining({
      code: "VALIDATION_FAILED",
      details: { reason, value },
    }),
  );
}

describe("strict instants (US001, DEC005–DEC006)", () => {
  it.each([
    ["2026-12-01T09:00Z", "2026-12-01T09:00:00.000Z"],
    ["2026-12-01t09:00z", "2026-12-01T09:00:00.000Z"],
    ["2026-12-01T09:00:00Z", "2026-12-01T09:00:00.000Z"],
    ["2026-12-01T09:00:00.1Z", "2026-12-01T09:00:00.100Z"],
    ["2026-12-01T09:00:00.12Z", "2026-12-01T09:00:00.120Z"],
    ["2026-12-01T09:00:00.123Z", "2026-12-01T09:00:00.123Z"],
    ["2026-12-01T09:00+05:30", "2026-12-01T03:30:00.000Z"],
    ["2026-12-01T09:00-08:00", "2026-12-01T17:00:00.000Z"],
    ["2026-12-01T09:00+00:00", "2026-12-01T09:00:00.000Z"],
    ["2026-12-01T09:00-00:00", "2026-12-01T09:00:00.000Z"],
    ["2026-12-01T00:00+23:59", "2026-11-30T00:01:00.000Z"],
    ["2026-12-01T00:00-23:59", "2026-12-01T23:59:00.000Z"],
    ["2000-02-29T23:59:59.999Z", "2000-02-29T23:59:59.999Z"],
    ["2024-02-29T00:00Z", "2024-02-29T00:00:00.000Z"],
  ])("canonicalizes %s (EC012)", (input, expected) => {
    expect(parseInstant(input)).toBe(expected);
    expect(toEpochMs(input)).toBe(toEpochMs(expected));
  });

  it.each([
    ["0001-01-01T00:00:00.000Z", -62135596800000],
    ["0099-12-31T23:59:59.999Z", -59011459200001],
    ["0100-01-01T00:00:00.000Z", -59011459200000],
    ["0999-01-01T00:00:00.000Z", -30641760000000],
    ["9999-12-31T23:59:59.999Z", 253402300799999],
  ])("preserves four-digit year and boundary %s", (canonical, ms) => {
    expect(parseInstant(canonical)).toBe(canonical);
    expect(toEpochMs(canonical)).toBe(ms);
    expect(fromEpochMs(ms)).toBe(canonical);
    expect(parseInstant(new Date(ms))).toBe(canonical);
  });

  it("handles offset crossings at both supported UTC boundaries", () => {
    expect(parseInstant("0001-01-01T23:59+23:59")).toBe("0001-01-01T00:00:00.000Z");
    expect(parseInstant("9999-12-31T00:00:59.999-23:59")).toBe("9999-12-31T23:59:59.999Z");
  });

  it("keeps spring-forward instants one second apart and fall-back instants distinct", () => {
    expect(toEpochMs("2026-03-08T03:00:00-07:00") - toEpochMs("2026-03-08T01:59:59-08:00")).toBe(
      1000,
    );
    expect(toEpochMs("2026-11-01T01:30-08:00") - toEpochMs("2026-11-01T01:30-07:00")).toBe(
      3_600_000,
    );
  });

  it.each(["2026-12-01T09:00", "2026-12-01t09:00:00", "2026-12-01T09:00:00.123"])(
    "EC001: requires an offset for %s",
    (input) => {
      expectValidation(() => parseInstant(input), "missing_offset", input);
    },
  );

  it.each([
    "",
    "2026-12-01",
    "2026-12-01 09:00:00Z",
    "2026-12-01T09:00Z[UTC]",
    "+275760-09-13T00:00:00Z",
    "10000-01-01T00:00Z",
    "2026-12-01T09:00:60Z",
    "2026-00-01T09:00Z",
    "2026-13-01T09:00Z",
    "2026-12-00T09:00Z",
    "2026-12-32T09:00Z",
    "2026-02-30T09:00Z",
    "2026-02-29T09:00Z",
    "1900-02-29T09:00Z",
    "2026-04-31T09:00Z",
    "2026-12-01T24:00Z",
    "2026-12-01T09:60Z",
    "2026-12-01T09:00+24:00",
    "2026-12-01T09:00-24:00",
    "2026-12-01T09:00+00:60",
    "2026-12-01T09:00+0530",
    "2026-12-01T9:00Z",
    "2026-12-01T09:00.1Z",
    "2026-12-01T09:00:00.Z",
    "2026-12-01T09:00:00.1234567890Z",
    "2026-12-01T09:00Z\n",
    "2026-12-01T09:00\n",
    " 2026-12-01T09:00Z",
    "2026-12-01T09:00Z ",
  ])("EC002: rejects malformed instant %j", (input) => {
    expectValidation(() => parseInstant(input), "invalid_instant", input);
  });

  it.each(["1234", "12345", "123456", "1234567", "12345678", "123456789", "0000"])(
    "EC003: rejects fraction %s without truncation",
    (fraction) => {
      const input = `2026-12-01T09:00:00.${fraction}Z`;
      expectValidation(() => parseInstant(input), "sub_millisecond", input);
    },
  );

  it.each(["0000-01-01T00:00Z", "0001-01-01T00:00+00:01", "9999-12-31T23:59:59.999-00:01"])(
    "EC003: rejects unsupported UTC year for %s",
    (input) => {
      expectValidation(() => parseInstant(input), "out_of_range", input);
    },
  );

  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [42, "42"],
    [{}, "object"],
    [[], "object"],
    [true, "boolean"],
    [Symbol("instant"), "symbol"],
    [1n, "bigint"],
    [() => 0, "function"],
    [new Date(Number.NaN), "Invalid Date"],
  ])("EC004: rejects runtime input %s with a domain error", (input, value) => {
    expectValidation(() => parseInstant(input as InstantInput), "invalid_instant", value as string);
  });

  it("accepts Date milliseconds without mutating the input", () => {
    const date = new Date(0);
    expect(parseInstant(date)).toBe("1970-01-01T00:00:00.000Z");
    expect(toEpochMs(date)).toBe(0);
    expect(date.getTime()).toBe(0);
  });

  it.each([Number.NaN, Infinity, -Infinity, 0.5, -0.5])("rejects non-integer epoch %s", (ms) => {
    expectValidation(
      () => fromEpochMs(ms),
      "invalid_instant",
      Number.isFinite(ms) ? String(ms) : "number",
    );
  });

  it.each([-62135596800001, 253402300800000])("rejects out-of-range epoch %s and Date", (ms) => {
    expectValidation(() => fromEpochMs(ms), "out_of_range", String(ms));
    expectValidation(() => parseInstant(new Date(ms)), "out_of_range", "Date");
  });

  it("EC005: rejects a 1 MB string promptly and truncates details.value to 64 characters", () => {
    const input = "2026-12-01T09:00:00." + "1".repeat(1_000_000);
    expectValidation(() => parseInstant(input), "invalid_instant", input.slice(0, 64));
  }, 1000);

  it("rejects malformed strings at the exact 64-character cap", () => {
    const input = "x".repeat(64);
    expectValidation(() => parseInstant(input), "invalid_instant", input);
  });
});
