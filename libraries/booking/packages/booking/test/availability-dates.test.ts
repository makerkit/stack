import type { Weekday } from "@makerkit/booking-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { ListAvailabilityInput } from "../src/namespaces/availability.ts";

const dates = { from: "2026-11-01", to: "2026-11-01", timeZone: "America/New_York" };

async function setup(
  maxRangeDays = 62,
  scheduleZone = "UTC",
  now = "2026-01-01T00:00:00Z",
  slotIntervalMinutes = 60,
) {
  const adapter = memoryAdapter({ clock: { now: () => new Date(now) } });
  const clock = vi.fn(() => new Date(now));
  const client = createBooking({
    adapter,
    clock: { now: clock },
    limits: { maxRangeDays },
  }).forTenant("default");
  await client.resources.create({ id: "host", name: "Host", kind: "person" });
  const schedule = await client.schedules.create({
    resourceId: "host",
    isDefault: true,
    name: "Hours",
    timeZone: scheduleZone,
    rules: ([1, 2, 3, 4, 5, 6, 7] as Weekday[]).map((weekday) => ({
      weekday,
      start: "00:00",
      end: "24:00",
    })),
  });
  await client.bookingTypes.create({
    id: "visit",
    name: "Visit",
    durationMinutes: 60,
    slotIntervalMinutes,
    bookingWindow: { kind: "rolling", days: 3660 },
    assignments: [{ resourceId: "host" }],
  });
  clock.mockClear();
  return { client, adapter, clock, schedule };
}

afterEach(() => vi.restoreAllMocks());

describe("US013 viewer dates (ADR-0002/0005; I5/S1; N1–N4)", () => {
  it.each([
    ["UTC", "2026-01-12", "2026-01-13", "2026-01-12T00:00:00Z", "2026-01-14T00:00:00Z"],
    ["Asia/Kathmandu", "2026-01-12", "2026-01-12", "2026-01-11T18:15:00Z", "2026-01-12T18:15:00Z"],
    [
      "America/New_York",
      "2026-03-08",
      "2026-03-08",
      "2026-03-08T05:00:00Z",
      "2026-03-09T04:00:00Z",
    ],
    [
      "America/New_York",
      "2026-11-01",
      "2026-11-01",
      "2026-11-01T04:00:00Z",
      "2026-11-02T05:00:00Z",
    ],
    [
      "America/Santiago",
      "2026-09-06",
      "2026-09-06",
      "2026-09-06T04:00:00Z",
      "2026-09-07T03:00:00Z",
    ],
    ["America/Havana", "2026-03-08", "2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
    ["Asia/Beirut", "2026-03-29", "2026-03-29", "2026-03-28T22:00:00Z", "2026-03-29T21:00:00Z"],
    ["Pacific/Apia", "2011-12-29", "2011-12-30", "2011-12-29T10:00:00Z", "2011-12-30T10:00:00Z"],
    ["Pacific/Apia", "2011-12-30", "2011-12-31", "2011-12-30T10:00:00Z", "2011-12-31T10:00:00Z"],
  ])(
    "resolves %s %s through %s with the source grid intact",
    async (timeZone, from, to, start, end) => {
      const { client, adapter, clock } = await setup(
        62,
        "UTC",
        `${from.slice(0, 4)}-01-01T00:00:00Z`,
      );
      const blocking = vi.spyOn(adapter.read.bookings, "findBlocking");
      const result = await client.availability.list({
        bookingTypeId: "visit",
        dates: { from, to, timeZone },
      });
      expect(blocking).toHaveBeenCalledWith(
        {
          tenantId: "default",
          resourceIds: ["host"],
          maxPerResource: 100_000,
          range: { startMs: Date.parse(start), endMs: Date.parse(end) + 60 * 60_000 },
        },
        undefined,
      );
      expect(clock).toHaveBeenCalledTimes(1);
      expect(result).toEqual(
        await client.availability.list({ bookingTypeId: "visit", range: { from: start, to: end } }),
      );
      expect(result.slots.length).toBeGreaterThan(0);
      for (const slot of result.slots) {
        expect(Date.parse(slot.startsAt)).toBeGreaterThanOrEqual(Date.parse(start));
        expect(Date.parse(slot.startsAt)).toBeLessThan(Date.parse(end));
      }
    },
  );

  it("accepts 62 local dates across fall-back and preserves instant limits (CO3)", async () => {
    const { client, adapter } = await setup();
    const result = await client.availability.list({
      bookingTypeId: "visit",
      dates: { ...dates, from: "2026-10-01", to: "2026-12-01" },
    });
    expect(result.slots).toHaveLength(62 * 24 + 1);
    await expect(
      client.availability.list({
        bookingTypeId: "visit",
        range: { from: "2026-10-01T04:00:00Z", to: "2026-12-02T05:00:00Z" },
      }),
    ).rejects.toMatchObject({ details: { reason: "range_too_large", path: ["range"] } });
    const read = vi.spyOn(adapter.read.bookingTypes, "get");
    await expect(
      client.availability.list({
        bookingTypeId: "visit",
        dates: { ...dates, from: "2026-10-01", to: "2026-12-02" },
      }),
    ).rejects.toMatchObject({
      details: { reason: "range_too_large", value: "63", path: ["dates"] },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("counts skipped dates toward the configured calendar limit", async () => {
    const { client } = await setup(1);
    await expect(
      client.availability.list({
        bookingTypeId: "visit",
        dates: { from: "2011-12-29", to: "2011-12-30", timeZone: "Pacific/Apia" },
      }),
    ).rejects.toMatchObject({ details: { reason: "range_too_large", value: "2" } });
  });

  it("retains distinct repeated 01:00 slots on the source grid (C23/D1)", async () => {
    const { client } = await setup(1, "America/New_York");
    const result = await client.availability.list({ bookingTypeId: "visit", dates });
    expect(result.slots).toHaveLength(25);
    expect(result.slots.slice(1, 3).map((slot) => slot.startsAt)).toEqual([
      "2026-11-01T05:00:00.000Z",
      "2026-11-01T06:00:00.000Z",
    ]);
  });

  it.each([
    {
      timeZone: "America/St_Johns",
      first: "2010-11-06",
      next: "2010-11-07",
      firstMidnight: "2010-11-07T02:30:00.000Z",
      repeated: ["2010-11-07T03:00:00.000Z"],
      secondMidnight: "2010-11-07T03:30:00.000Z",
    },
    {
      timeZone: "Antarctica/Casey",
      first: "2010-03-04",
      next: "2010-03-05",
      firstMidnight: "2010-03-04T13:00:00.000Z",
      repeated: ["2010-03-04T15:00:00.000Z", "2010-03-04T15:30:00.000Z"],
      secondMidnight: "2010-03-04T16:00:00.000Z",
    },
  ])(
    "assigns starts to their actual dates when $timeZone rolls back across midnight",
    async ({ timeZone, first, next, firstMidnight, repeated, secondMidnight }) => {
      const { client } = await setup(1, "UTC", "2010-01-01T00:00:00Z", 30);
      const listStarts = async (day: string) => {
        const { slots } = await client.availability.list({
          bookingTypeId: "visit",
          dates: { from: day, to: day, timeZone },
        });
        return slots.map((slot) => slot.startsAt);
      };

      const earlier = await listStarts(first);
      expect(earlier.slice(48)).toEqual(repeated);
      const later = await listStarts(next);
      expect(later[0]).toBe(firstMidnight);
      expect(later.at(-48)).toBe(secondMidnight);
      for (const start of repeated) expect(later).not.toContain(start);

      await client.bookings.create({ bookingTypeId: "visit", startsAt: repeated[0]! });
      expect(await listStarts(first)).toEqual(earlier.slice(0, 48));
    },
  );

  it.each([
    ["Pacific/Apia", "2011-12-31", "2011-12-30T19:00:00.000Z"],
    ["Antarctica/Casey", "2010-03-04", "2010-03-04T15:00:00.000Z"],
    ["America/Nuuk", "2027-03-28", "2027-03-28T01:00:00.000Z"],
  ])(
    "keeps a closed date in %s unavailable to list, check and create across midnight transitions",
    async (timeZone, day, startsAt) => {
      const { client, schedule } = await setup(1, timeZone, `${day.slice(0, 7)}-01T00:00:00Z`, 30);
      const bookingTypeId = "visit";
      await client.bookingTypes.update({ id: bookingTypeId, durationMinutes: 30 });
      if (timeZone === "America/Nuuk") {
        await client.schedules.update({
          id: schedule.id,
          rules: [{ weekday: 6, start: "23:00", end: "23:45" }],
        });
      }
      if (timeZone === "Pacific/Apia") {
        await client.schedules.setOverrides({
          id: schedule.id,
          overrides: [{ date: "2011-12-30", intervals: [{ start: "09:00", end: "10:00" }] }],
        });
      }
      await client.schedules.setOverrides({
        id: schedule.id,
        overrides: [{ date: day, intervals: [] }],
      });

      const dates = { from: day, to: day, timeZone };
      const request = { bookingTypeId, startsAt };
      expect(await client.availability.list({ bookingTypeId, dates })).toEqual({ slots: [] });
      expect(await client.availability.check(request)).toEqual({
        available: false,
        reason: "OUTSIDE_AVAILABILITY",
      });
      await expect(client.bookings.create(request)).rejects.toMatchObject({
        code: "OUTSIDE_AVAILABILITY",
      });
    },
  );

  it.each([
    ["Pacific/Apia", "2011-12-30"],
    ["Pacific/Kwajalein", "1993-08-21"],
  ])("returns no slots for skipped-only %s %s (CO4)", async (timeZone, date) => {
    const { client, adapter, clock } = await setup(1);
    const blocking = vi.spyOn(adapter.read.bookings, "findBlocking");
    const input = { bookingTypeId: "visit", dates: { from: date, to: date, timeZone } };
    expect(await client.availability.list(input)).toEqual({ slots: [] });
    expect(blocking).not.toHaveBeenCalled();
    expect(clock).toHaveBeenCalledTimes(1);
    await expect(
      client.availability.list({ ...input, bookingTypeId: "absent" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.availability.list({ ...input, durationMinutes: 30 })).rejects.toMatchObject(
      { details: { reason: "duration_mismatch" } },
    );
  });

  it.each([
    [{ bookingTypeId: "visit" }, "invalid_input", ["range"]],
    [{ bookingTypeId: "visit", dates, range: {} }, "invalid_input", ["range"]],
    [{ bookingTypeId: "visit", dates: null }, "invalid_input", ["dates"]],
    [{ bookingTypeId: "visit", dates: [] }, "invalid_input", ["dates"]],
    [
      { bookingTypeId: "visit", dates: { ...dates, from: "2026-02-30" } },
      "invalid_date",
      ["dates", "from"],
    ],
    [{ bookingTypeId: "visit", dates: { ...dates, to: "bad" } }, "invalid_date", ["dates", "to"]],
    [
      { bookingTypeId: "visit", dates: { ...dates, timeZone: "Mars/Base" } },
      "invalid_time_zone",
      ["dates", "timeZone"],
    ],
    [
      { bookingTypeId: "visit", dates: { ...dates, from: "2026-11-02" } },
      "invalid_interval",
      ["dates"],
    ],
    [
      { bookingTypeId: "visit", dates: { ...dates, from: "9999-12-31", to: "9999-12-31" } },
      "out_of_range",
      ["dates"],
    ],
  ])("rejects invalid range forms and dates before reads %#", async (input, reason, path) => {
    const { client, adapter } = await setup();
    const read = vi.spyOn(adapter.read.bookingTypes, "get");
    await expect(client.availability.list(input as ListAvailabilityInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, value: expect.any(String), path },
    });
    expect(read).not.toHaveBeenCalled();
  });
});
