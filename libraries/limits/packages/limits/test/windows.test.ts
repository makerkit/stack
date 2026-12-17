import { describe, expect, it } from "vite-plus/test";
import { windows } from "../src/index.ts";

function period(window: ReturnType<typeof windows.fixed>, at: string) {
  const { start, end } = window(new Date(at));
  return { start: start.toISOString(), end: end.toISOString() };
}

describe("windows.calendarMonth", () => {
  it("keeps years below 100, including January of year 1 and the rollover to year 100", () => {
    const utc = windows.calendarMonth("UTC");
    expect(period(utc, "0001-01-01T00:00:00Z")).toEqual({
      start: "0001-01-01T00:00:00.000Z",
      end: "0001-02-01T00:00:00.000Z",
    });
    expect(period(utc, "0099-12-31T23:59:59Z")).toEqual({
      start: "0099-12-01T00:00:00.000Z",
      end: "0100-01-01T00:00:00.000Z",
    });
  });

  it("starts US Pacific months at local midnight across the November DST change", () => {
    const pacific = windows.calendarMonth("America/Los_Angeles");
    // DST ends on 2026-11-01 at 02:00 local, so November is one hour longer than 30 days.
    expect(period(pacific, "2026-11-15T12:00:00Z")).toEqual({
      start: "2026-11-01T07:00:00.000Z",
      end: "2026-12-01T08:00:00.000Z",
    });
    expect(period(pacific, "2026-11-01T06:59:59.999Z")).toEqual({
      start: "2026-10-01T07:00:00.000Z",
      end: "2026-11-01T07:00:00.000Z",
    });
    expect(period(pacific, "2026-11-01T07:00:00.000Z").start).toBe("2026-11-01T07:00:00.000Z");
  });

  it("starts US Pacific months at local midnight across the March DST change", () => {
    const pacific = windows.calendarMonth("America/Los_Angeles");
    // DST starts on 2026-03-08, so March is one hour shorter than 31 days.
    expect(period(pacific, "2026-03-20T00:00:00Z")).toEqual({
      start: "2026-03-01T08:00:00.000Z",
      end: "2026-04-01T07:00:00.000Z",
    });
  });

  it("handles fractional offsets, year rollover and UTC", () => {
    expect(period(windows.calendarMonth("Asia/Kathmandu"), "2026-03-10T00:00:00Z")).toEqual({
      start: "2026-02-28T18:15:00.000Z",
      end: "2026-03-31T18:15:00.000Z",
    });
    expect(period(windows.calendarMonth("UTC"), "2026-12-31T23:59:59.999Z")).toEqual({
      start: "2026-12-01T00:00:00.000Z",
      end: "2027-01-01T00:00:00.000Z",
    });
    // 2027-01-01 00:00 in Auckland is still 2026 in UTC.
    expect(period(windows.calendarMonth("Pacific/Auckland"), "2026-12-31T11:30:00Z")).toEqual({
      start: "2026-12-31T11:00:00.000Z",
      end: "2027-01-31T11:00:00.000Z",
    });
  });

  it("rejects an unknown time zone with INVALID_INPUT", () => {
    expect(() => windows.calendarMonth("Mars/Olympus_Mons")).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: { path: "timeZone", reason: "unknown_time_zone" },
      }),
    );
  });
});

describe("windows.fixed", () => {
  it("aligns windows to the Unix epoch, also before 1970", () => {
    const hourly = windows.fixed(3_600_000);
    expect(period(hourly, "2026-11-01T08:59:59.999Z")).toEqual({
      start: "2026-11-01T08:00:00.000Z",
      end: "2026-11-01T09:00:00.000Z",
    });
    expect(period(hourly, "1969-12-31T23:30:00.000Z").start).toBe("1969-12-31T23:00:00.000Z");
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects a window length of %s", (ms) => {
    expect(() => windows.fixed(ms)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});
