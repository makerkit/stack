import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { parseInstant } from "../../src/time/instant.ts";
import { parseInterval } from "../../src/time/interval.ts";

describe("half-open interval validation (US004, DEC003, DEC006, DEC008)", () => {
  it("normalizes offset endpoints before comparing them", () => {
    expect(
      parseInterval({ startsAt: "2026-12-01T09:00+05:30", endsAt: "2026-12-01T04:00Z" }),
    ).toEqual({ startsAt: "2026-12-01T03:30:00.000Z", endsAt: "2026-12-01T04:00:00.000Z" });
  });

  it("accepts Date endpoints and a one-millisecond interval", () => {
    expect(
      parseInterval({
        startsAt: new Date("2026-12-01T03:30:00.000Z"),
        endsAt: new Date("2026-12-01T03:30:00.001Z"),
      }),
    ).toEqual({ startsAt: "2026-12-01T03:30:00.000Z", endsAt: "2026-12-01T03:30:00.001Z" });
  });

  it.each([
    ["2026-12-01T03:30Z", "empty_interval", "2026-12-01T03:30:00.000Z"],
    ["2026-12-01T03:00Z", "invalid_interval", "2026-12-01T03:00:00.000Z"],
  ])("EC008: rejects end %s with %s and normalized endpoints", (endsAt, reason, normalizedEnd) => {
    const action = () => parseInterval({ startsAt: "2026-12-01T09:00+05:30", endsAt });
    expect(action).toThrow(BookingError);
    expect(action).toThrow(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason, value: `2026-12-01T03:30:00.000Z/${normalizedEnd}` },
      }),
    );
  });

  it.each(["startsAt", "endsAt"] as const)(
    "propagates the instant error for %s unchanged",
    (field) => {
      const invalid = "2026-12-01T09:00";
      const input = {
        startsAt: "2026-12-01T03:30Z",
        endsAt: "2026-12-01T04:00Z",
        [field]: invalid,
      };
      let instantError: unknown;
      try {
        parseInstant(invalid);
      } catch (error) {
        instantError = error;
      }
      expect(() => parseInterval(input)).toThrow(BookingError);
      expect(() => parseInterval(input)).toThrow(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          message: expect.any(String),
          details: { reason: "missing_offset", value: invalid },
        }),
      );
      expect(() => parseInterval(input)).toThrow(instantError as BookingError);
    },
  );

  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [42, "42"],
    ["interval", "string"],
    [true, "boolean"],
  ])("rejects non-object input %j with invalid_interval", (input, value) => {
    const action = () => parseInterval(input as unknown as Parameters<typeof parseInterval>[0]);
    expect(action).toThrow(BookingError);
    expect(action).toThrow(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_interval", value: value === "string" ? "interval" : value },
      }),
    );
  });
});
