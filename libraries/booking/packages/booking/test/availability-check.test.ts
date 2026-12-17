import { BookingError, MAX_BOOKING_DURATION_MINUTES } from "@makerkit/booking-core";
import type { Booking, SlotBookingRules } from "@makerkit/booking-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { CheckAvailabilityInput } from "../src/namespaces/availability.ts";

const now = "2026-11-17T00:00:00.000Z";
const startsAt = "2026-11-20T09:30:00.000Z";
const range = { from: "2026-11-20T08:55:00Z", to: "2026-11-20T11:05:00Z" };
const candidate = { bookingTypeId: "type", startsAt };

async function setup(rules: Partial<SlotBookingRules> = {}) {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(now));
  const client = createBooking({ adapter, clock: { now: clock } }).forTenant("tenant-a");
  await client.resources.create({ id: "resource", kind: "person", name: "Host" });
  const schedule = await client.schedules.create({
    resourceId: "resource",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "11:00" }],
  });
  const bookingType = await client.bookingTypes.create({
    id: "type",
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 30,
    ...rules,
    assignments: [{ resourceId: "resource" }],
  });

  clock.mockClear();
  return { adapter, client, clock, schedule, bookingType };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function storeHistoricalBooking({ adapter }: Fixture) {
  const booking: Booking = {
    id: "existing",
    tenantId: "tenant-a",
    bookingTypeId: "type",
    startsAt: "2026-11-20T08:00:00.000Z",
    endsAt: "2026-11-20T08:30:00.000Z",
    status: "confirmed",
    allocations: [
      {
        resourceId: "resource",
        startsAt: "2026-11-20T08:00:00.000Z",
        endsAt: "2026-11-20T08:30:00.000Z",
        blockedStartsAt: "2026-11-20T08:00:00.000Z",
        blockedEndsAt: "2026-11-20T09:25:00.000Z",
      },
    ],
    attendees: [],
    metadata: {},
    version: 1,
    cancellation: null,
    createdAt: now,
    updatedAt: now,
  };
  const result = await adapter.execute({
    type: "booking.create",
    tenantId: "tenant-a",
    booking,
    event: {
      id: "event-existing",
      tenantId: "tenant-a",
      bookingId: booking.id,
      type: "created",
      at: now,
      payload: { v: 1 },
    },
    idempotency: null,
  });
  expect(result.ok).toBe(true);
}

afterEach(() => vi.restoreAllMocks());

describe("US014 availability.check (ADR-0006/0013/0017/0021, S1/I3/I6/R5)", () => {
  it.each([startsAt, "2026-11-20T10:30:00+01:00", new Date(startsAt)])(
    "accepts equivalent instant input %s and reads the clock once",
    async (start) => {
      const { client, clock, adapter } = await setup();
      const execute = vi.spyOn(adapter, "execute");
      expect(
        await client.availability.check({ ...candidate, startsAt: start, durationMinutes: 30 }),
      ).toEqual({ available: true, reason: null });
      expect(clock).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["2026-11-16T09:05:00Z", "MIN_NOTICE_VIOLATION"],
    ["2027-11-19T09:05:00Z", "OUTSIDE_BOOKING_WINDOW"],
    ["2026-11-20T09:05:00Z", "OUTSIDE_AVAILABILITY"],
    ["2026-11-20T11:00:00Z", "OUTSIDE_AVAILABILITY"],
  ])(
    "preserves notice → window → grid/containment rejection precedence at %s (C32–C34/C38/C40)",
    async (start, reason) => {
      const { client } = await setup();
      expect(await client.availability.check({ ...candidate, startsAt: start })).toEqual({
        available: false,
        reason,
      });
    },
  );

  it("accepts the exact notice boundary and rejects one millisecond earlier (C32/C33)", async () => {
    const { client, clock } = await setup({ minNoticeMinutes: 30 });
    clock.mockReturnValue(new Date("2026-11-20T09:00:00Z"));
    expect(await client.availability.check(candidate)).toEqual({ available: true, reason: null });
    clock.mockReturnValue(new Date("2026-11-20T09:00:00.001Z"));
    expect(await client.availability.check(candidate)).toEqual({
      available: false,
      reason: "MIN_NOTICE_VIOLATION",
    });
  });

  it("keeps the rolling-window end exclusive (C34/D6)", async () => {
    const { client, clock } = await setup({ bookingWindow: { kind: "rolling", days: 1 } });
    clock.mockReturnValue(new Date("2026-11-18T00:00:00Z"));
    expect(
      await client.availability.check({ ...candidate, startsAt: "2026-11-20T00:00:00Z" }),
    ).toEqual({
      available: false,
      reason: "OUTSIDE_BOOKING_WINDOW",
    });
    clock.mockReturnValue(new Date("2026-11-19T00:00:00Z"));
    expect(await client.availability.check(candidate)).toEqual({ available: true, reason: null });
  });

  it("rejects an on-grid booking that would end after availability (C38)", async () => {
    const { client } = await setup({ durationMinutes: 45 });
    expect(
      await client.availability.check({ ...candidate, startsAt: "2026-11-20T10:30:00Z" }),
    ).toEqual({ available: false, reason: "OUTSIDE_AVAILABILITY" });
  });

  it("queries candidate buffers and respects historical bounds and touching endpoints (C29–C31/C40)", async () => {
    const fixture = await setup({ bufferBeforeMinutes: 10, bufferAfterMinutes: 20 });
    await storeHistoricalBooking(fixture);
    const findBlocking = vi.spyOn(fixture.adapter.read.bookings, "findBlocking");
    expect(await fixture.client.availability.check(candidate)).toEqual({
      available: false,
      reason: "SLOT_UNAVAILABLE",
    });
    expect(findBlocking).toHaveBeenCalledWith(
      {
        tenantId: "tenant-a",
        maxPerResource: 100_000,
        resourceIds: ["resource"],
        range: {
          startMs: Date.parse("2026-11-20T09:20:00Z"),
          endMs: Date.parse("2026-11-20T10:20:00Z"),
        },
      },
      undefined,
    );

    await fixture.client.bookingTypes.update({ id: "type", bufferBeforeMinutes: 5 });
    expect(await fixture.client.availability.check(candidate)).toEqual({
      available: true,
      reason: null,
    });
  });

  it("agrees with listing for every candidate, retaining overlapping source grids and overrides (S1)", async () => {
    const fixture = await setup({ bufferBeforeMinutes: 10 });
    await storeHistoricalBooking(fixture);
    await fixture.client.schedules.setOverrides({
      id: fixture.schedule.id,
      overrides: [
        {
          date: "2026-11-20",
          intervals: [
            { start: "09:00", end: "11:00" },
            { start: "09:10", end: "10:40" },
          ],
        },
      ],
    });
    const { slots } = await fixture.client.availability.list({ bookingTypeId: "type", range });
    expect(slots.length).toBeGreaterThan(0);
    const listed = new Set(slots.map((slot) => slot.startsAt));
    for (let minute = 0; minute <= 120; minute += 5) {
      const start = new Date(Date.parse("2026-11-20T09:00:00Z") + minute * 60_000).toISOString();
      const result = await fixture.client.availability.check({ ...candidate, startsAt: start });
      expect(result.available, start).toBe(listed.has(start));
    }
  });

  it("forwards transaction and tenant scope through all reads, including uncommitted rules", async () => {
    const { adapter, client } = await setup();
    const reads = [
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter.read.bookings, "findBlocking"),
    ];
    await adapter.transaction!(async (transaction) => {
      await client.bookingTypes.update({ id: "type", minNoticeMinutes: 10_000 }, { transaction });
      for (const read of reads) read.mockClear();
      expect(await client.availability.check(candidate, { transaction })).toEqual({
        available: false,
        reason: "MIN_NOTICE_VIOLATION",
      });
      for (const read of reads) {
        expect(read.mock.calls[0]?.[0]).toMatchObject({ tenantId: "tenant-a" });
        expect(read.mock.calls[0]?.[1]?.transaction).toBe(transaction);
      }
    });
    const malicious = { ...candidate, tenantId: "tenant-a" };
    await expect(client.forTenant("tenant-b").availability.check(malicious)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it.each([
    [null, "invalid_input", []],
    [{ bookingTypeId: "type" }, "invalid_instant", ["startsAt"]],
    [{ ...candidate, startsAt: "bad" }, "invalid_instant", ["startsAt"]],
    [{ ...candidate, bookingTypeId: "" }, "invalid_field", ["bookingTypeId"]],
    [{ ...candidate, resourceId: "other" }, "resource_mismatch", ["resourceId"]],
    [{ ...candidate, durationMinutes: 0 }, "invalid_field", ["durationMinutes"]],
    [{ ...candidate, durationMinutes: 0.5 }, "invalid_field", ["durationMinutes"]],
    [
      { ...candidate, durationMinutes: MAX_BOOKING_DURATION_MINUTES + 1 },
      "out_of_range",
      ["durationMinutes"],
    ],
    [{ ...candidate, durationMinutes: 15 }, "duration_mismatch", ["durationMinutes"]],
    [
      { ...candidate, startsAt: "2026-11-16T09:05:00Z", durationMinutes: 15 },
      "duration_mismatch",
      ["durationMinutes"],
    ],
  ])(
    "throws malformed/mismatched caller input %# instead of returning unavailability",
    async (input, reason, path) => {
      const { client } = await setup();
      await expect(
        client.availability.check(input as CheckAvailabilityInput),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason, path },
      });
    },
  );

  it("rejects excessive stored duration before fetching conflicts", async () => {
    const { adapter, client, bookingType } = await setup();
    vi.spyOn(adapter.read.bookingTypes, "get").mockResolvedValue({
      ...bookingType,
      durationMinutes: MAX_BOOKING_DURATION_MINUTES + 1,
    });
    const read = vi.spyOn(adapter.read.bookings, "findBlocking");
    await expect(client.availability.check(candidate)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "out_of_range", path: ["durationMinutes"] },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["SCHEMA_OUTDATED", "ADAPTER_ERROR", "CONCURRENCY_RETRY_EXHAUSTED"] as const)(
    "propagates %s unchanged",
    async (code) => {
      const { adapter, client } = await setup();
      const error = new BookingError(code, "Infrastructure failure");
      vi.spyOn(adapter.read.bookings, "findBlocking").mockRejectedValue(error);
      await expect(client.availability.check(candidate)).rejects.toBe(error);
    },
  );

  it("lets core configuration errors throw even for an unavailable start", async () => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter.read.schedules, "get").mockResolvedValue({
      ...schedule,
      timeZone: "bad-zone",
    });
    await expect(
      client.availability.check({ ...candidate, startsAt: "2026-11-16T09:05:00Z" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_time_zone" },
    });
  });
});
