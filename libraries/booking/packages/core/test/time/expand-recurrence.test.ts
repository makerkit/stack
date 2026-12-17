import { describe, expect, it } from "vite-plus/test";
import { expandRecurrence } from "../../src/index.ts";

describe("wall-clock recurrence", () => {
  function starts(
    startsAt: string,
    timeZone: string,
    count = 3,
    frequency: "daily" | "weekly" = "daily",
  ) {
    return expandRecurrence({ startsAt, recurrence: { timeZone, count, frequency } }).startsAt;
  }

  it("preserves local clock time, milliseconds and elapsed DST offset changes", () => {
    expect(starts("2024-03-03T14:15:32.123Z", "America/New_York", 3, "weekly")).toEqual([
      "2024-03-03T14:15:32.123Z",
      "2024-03-10T13:15:32.123Z",
      "2024-03-17T13:15:32.123Z",
    ]);
  });

  it("chooses the earlier subsequent fold but preserves an exact first instant", () => {
    expect(starts("2024-11-02T05:30:00Z", "America/New_York")[1]).toBe("2024-11-03T05:30:00.000Z");
    expect(starts("2024-11-03T06:30:00Z", "America/New_York", 2)).toEqual([
      "2024-11-03T06:30:00.000Z",
      "2024-11-04T06:30:00.000Z",
    ]);
  });

  it("keeps daily starts ordered across Apia's repeated July 4, 1892", () => {
    // Local noon on July 4 has two instants exactly 24 hours apart.
    const july3 = "1892-07-02T23:26:56.000Z";
    const firstJuly4 = "1892-07-03T23:26:56.000Z";
    const secondJuly4 = "1892-07-04T23:26:56.000Z";
    const july5 = "1892-07-05T23:26:56.000Z";
    expect(starts(july3, "Pacific/Apia")).toEqual([july3, firstJuly4, july5]);
    expect(starts(secondJuly4, "Pacific/Apia", 2)).toEqual([secondJuly4, july5]);
  });

  it.each([null, {}, { startsAt: "2024-01-01T12:00Z", recurrence: [] }])(
    "rejects malformed recurrence input with a domain error",
    (input) => {
      // @ts-expect-error Exercise the public JavaScript boundary.
      expect(() => expandRecurrence(input)).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: expect.objectContaining({ reason: "invalid_interval" }),
        }),
      );
    },
  );

  it("rejects unsupported recurrence frequencies", () => {
    // @ts-expect-error Exercise the public JavaScript boundary.
    expect(() => starts("2024-01-01T12:00Z", "UTC", 2, "monthly")).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_interval", value: "monthly" },
      }),
    );
  });

  it.each([
    ["2024-03-09T07:30:00Z", "America/New_York", "2024-03-10T02:30:00"],
    ["2024-10-04T15:45:00Z", "Australia/Lord_Howe", "2024-10-06T02:15:00"],
    ["2011-12-29T22:00:00Z", "Pacific/Apia", "2011-12-30T12:00:00"],
  ])(
    "rejects missing local times, including partial and whole-day gaps, naming the occurrence",
    (first, zone, missing) => {
      expect(() => starts(first, zone)).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: {
            reason: "nonexistent_local_time",
            value: missing,
            seriesIndex: 1,
            timeZone: zone,
          },
        }),
      );
    },
  );

  it("names a later occurrence that falls in a gap", () => {
    // Weekly at 02:30 from 25 February 2024; the third start is the skipped 10 March.
    expect(() => starts("2024-02-25T07:30:00Z", "America/New_York", 4, "weekly")).toThrowError(
      expect.objectContaining({
        message: "Occurrence 3 of 4 falls in a local clock gap",
        details: expect.objectContaining({ seriesIndex: 2, value: "2024-03-10T02:30:00" }),
      }),
    );
  });

  it("bounds cardinality and UTC output years", () => {
    for (const count of [1, 53, 2.2])
      expect(() => starts("2024-01-01T12:00:00Z", "UTC", count)).toThrow();
    expect(starts("2024-01-01T12:00:00Z", "UTC", 52)).toHaveLength(52);
    expect(() => starts("9999-12-31T12:00:00Z", "UTC", 2)).toThrowError(
      expect.objectContaining({ code: "VALIDATION_FAILED" }),
    );
  });
});
