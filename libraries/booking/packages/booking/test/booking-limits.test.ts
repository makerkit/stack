import { expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { CreateBookingTypeInput } from "../src/namespaces/booking-types.ts";

const sunday = "2099-01-04T23:00:00.000Z";
const crossing = "2099-01-04T23:30:00.000Z";
const monday = "2099-01-05T00:00:00.000Z";
const later = "2099-01-05T01:00:00.000Z";
const nextWeek = "2099-01-12T00:00:00.000Z";

async function setup(bookingLimits: NonNullable<CreateBookingTypeInput["bookingLimits"]>) {
  const adapter = memoryAdapter();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
  }).forTenant("default");
  const room = await client.resources.create({ kind: "room", name: "Room", capacity: 10 });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Always open",
    timeZone: "UTC",
    rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
      weekday,
      start: "00:00",
      end: "24:00",
    })),
  });
  const type = await client.bookingTypes.create({
    name: "Limited",
    durationMinutes: 60,
    slotIntervalMinutes: 30,
    assignments: [{ resourceId: room.id }],
    bookingLimits,
  });

  return { adapter, client, type };
}

it("counts booked overlap in every touched Monday-start week and releases the quota on cancellation", async () => {
  const { adapter, client, type } = await setup({ perDay: 4, perWeek: 1 });
  const bookingTypeId = type.id;
  const request = { bookingTypeId, startsAt: crossing, seats: 3, idempotencyKey: "crossing" };
  const booking = await client.bookings.create(request);
  expect(await client.bookings.create(request)).toEqual(booking);

  for (const startsAt of [sunday, later]) {
    expect(await client.availability.check({ bookingTypeId, startsAt })).toEqual({
      available: false,
      reason: "SLOT_UNAVAILABLE",
    });
    await expect(client.bookings.create({ bookingTypeId, startsAt })).rejects.toMatchObject({
      code: "SLOT_UNAVAILABLE",
      details: { reason: "booking_limit_reached" },
    });
  }

  expect(
    await client.availability.list({ bookingTypeId, range: { from: monday, to: later } }),
  ).toEqual({ slots: [] });
  expect(await client.availability.check({ bookingTypeId, startsAt: nextWeek })).toMatchObject({
    available: true,
  });
  const periods = [later, monday, sunday].map((from) => ({
    startMs: Date.parse(from),
    endMs: Date.parse(from) + 30 * 60_000,
  }));
  expect(
    await adapter.read.bookings.countForLimits!({
      tenantId: type.tenantId,
      bookingTypeId,
      periods,
    }),
  ).toEqual({ counts: [0, 1, 0] });
  await client.bookings.cancel({ id: booking.id });
  expect(await client.availability.check({ bookingTypeId, startsAt: later })).toMatchObject({
    available: true,
  });
});

it("ends exactly at midnight without consuming the next day and excludes itself on reschedule", async () => {
  const { client, type } = await setup({ perDay: 1 });
  const bookingTypeId = type.id;
  await client.bookingTypes.update({ id: type.id, bufferAfterMinutes: 30 });
  const first = await client.bookings.create({ bookingTypeId, startsAt: sunday });
  const second = await client.bookings.create({ bookingTypeId, startsAt: monday });
  const moved = await client.bookings.reschedule({
    id: first.id,
    startsAt: "2099-01-04T22:00:00.000Z",
  });
  expect(moved.id).toBe(first.id);
  await expect(client.bookings.reschedule({ id: first.id, startsAt: later })).rejects.toMatchObject(
    {
      details: { reason: "booking_limit_reached" },
    },
  );

  const renamed = await client.bookingTypes.update({ id: type.id, name: "Renamed" });
  expect(renamed.bookingLimits).toEqual({ perDay: 1 });
  const cleared = await client.bookingTypes.update({ id: type.id, bookingLimits: null });
  expect(cleared.bookingLimits).toBeUndefined();
  expect(await client.bookings.get({ id: second.id })).toEqual(second);
  expect(await client.bookings.create({ bookingTypeId, startsAt: later })).toMatchObject({
    startsAt: later,
  });
});

it("rejects malformed adapter commands before checking their version", async () => {
  const { adapter, type } = await setup({ perDay: 1 });
  const { version, ...bookingType } = type;
  await expect(
    adapter.execute({
      type: "bookingType.upsert",
      tenantId: type.tenantId,
      expectedVersion: version + 1,
      bookingType: { ...bookingType, bookingLimits: { perDay: 0 } },
    }),
  ).rejects.toMatchObject({
    code: "ADAPTER_ERROR",
    details: { reason: "command_invalid" },
  });
});

it("fails closed for malformed adapter quota data", async () => {
  const { adapter, client, type } = await setup({ perDay: 1 });
  const input = { bookingTypeId: type.id, startsAt: sunday };
  const counts = vi
    .spyOn(adapter.read.bookings, "countForLimits")
    .mockResolvedValueOnce(null as never);
  await expect(client.bookings.create(input)).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  counts.mockRestore();

  vi.spyOn(adapter.read.bookingTypes, "get").mockResolvedValue({ ...type, bookingLimits: {} });
  await expect(client.bookings.create(input)).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
});

it("rejects a malformed booking command even when the destination quota is full", async () => {
  const { adapter, client, type } = await setup({ perDay: 1 });
  const bookingTypeId = type.id;
  const first = await client.bookings.create({ bookingTypeId, startsAt: sunday });
  const second = await client.bookings.create({ bookingTypeId, startsAt: monday });
  const badAllocation = { ...second.allocations[0]!, resourceId: "not-assigned" };
  await expect(
    adapter.execute({
      type: "booking.reschedule",
      tenantId: type.tenantId,
      bookingId: first.id,
      expectedVersion: first.version,
      startsAt: second.startsAt,
      endsAt: second.endsAt,
      allocations: [badAllocation],
      idempotency: null,
      event: {
        tenantId: type.tenantId,
        bookingId: first.id,
        id: "invalid-reschedule",
        type: "rescheduled",
        at: first.updatedAt,
        payload: {},
      },
    }),
  ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });

  const rotating = await client.bookingTypes.update({
    id: type.id,
    assignmentStrategy: "round-robin",
  });
  const invalid = { ...second, id: "invalid-booking", allocations: [badAllocation] };
  await expect(
    adapter.execute({
      type: "booking.createRoundRobin",
      tenantId: type.tenantId,
      expectedBookingTypeVersion: rotating.version,
      booking: invalid,
      idempotency: null,
      event: {
        tenantId: type.tenantId,
        bookingId: invalid.id,
        id: "invalid-create",
        type: "created",
        at: invalid.updatedAt,
        payload: {},
      },
    }),
  ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });
});

it("preserves existing bookings when a policy is replaced with a lower cap", async () => {
  const { client, type } = await setup({ perDay: 2, perWeek: 4 });
  const bookingTypeId = type.id;
  const first = await client.bookings.create({ bookingTypeId, startsAt: sunday });
  const second = await client.bookings.create({
    bookingTypeId,
    startsAt: "2099-01-04T22:00:00.000Z",
  });
  const updated = await client.bookingTypes.update({
    id: type.id,
    bookingLimits: { perDay: 1 },
  });
  expect(updated.bookingLimits).toEqual({ perDay: 1 });
  expect((await client.bookings.list({ bookingTypeId })).items).toHaveLength(2);
  const move = { id: first.id, startsAt: "2099-01-04T21:00:00.000Z" };
  await expect(client.bookings.reschedule(move)).rejects.toMatchObject({
    code: "SLOT_UNAVAILABLE",
    details: { reason: "booking_limit_reached" },
  });
  await client.bookings.cancel({ id: second.id });
  expect((await client.bookings.reschedule(move)).startsAt).toBe(move.startsAt);
});

it("batches quota reads for custom ranges longer than 512 daily periods", async () => {
  const adapter = memoryAdapter();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
    limits: { maxRangeDays: 550 },
  }).forTenant("default");
  const room = await client.resources.create({ name: "Room", kind: "room", capacity: 2 });
  const earlyDate = "2099-01-04";
  const lateDate = "2100-07-03";
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Two dates",
    timeZone: "UTC",
    rules: [],
    overrides: [earlyDate, lateDate].map((date) => ({
      date,
      intervals: [{ start: "09:00", end: "09:30" }],
    })),
  });
  const type = await client.bookingTypes.create({
    name: "Limited event",
    durationMinutes: 30,
    bookingWindow: { kind: "rolling", days: 550 },
    bookingLimits: { perDay: 1 },
    assignments: [{ resourceId: room.id }],
  });
  await client.bookings.create({
    bookingTypeId: type.id,
    startsAt: `${lateDate}T09:00:00.000Z`,
  });

  const count = vi.spyOn(adapter.read.bookings, "countForLimits");
  const { slots } = await client.availability.list({
    bookingTypeId: type.id,
    range: { from: `${earlyDate}T00:00:00.000Z`, to: `${lateDate}T10:00:00.000Z` },
  });
  expect(slots.map(({ startsAt }) => startsAt)).toEqual([`${earlyDate}T09:00:00.000Z`]);
  expect(count).toHaveBeenCalledTimes(2);
  expect(count.mock.calls[0]?.[0].periods).toHaveLength(512);
});

const refusedByLimit = { code: "SLOT_UNAVAILABLE", details: { reason: "booking_limit_reached" } };

it("counts a daily limit by the calendar day of its time zone, not the UTC day", async () => {
  const { client, type } = await setup({ perDay: 1, timeZone: "America/New_York" });
  const bookingTypeId = type.id;
  expect(type.bookingLimits).toEqual({ perDay: 1, timeZone: "America/New_York" });

  // Monday 5 January in New York runs from 05:00Z to 05:00Z the next day.
  await client.bookings.create({ bookingTypeId, startsAt: "2099-01-05T23:00:00.000Z" });

  // 21:00 on the same New York day, although the UTC day is already Tuesday.
  const sameLocalDay = { bookingTypeId, startsAt: "2099-01-06T02:00:00.000Z" };
  expect(await client.availability.check(sameLocalDay)).toMatchObject({ available: false });
  await expect(client.bookings.create(sameLocalDay)).rejects.toMatchObject(refusedByLimit);

  // 22:00 on Sunday in New York, although the UTC day is the booked Monday.
  const previousLocalDay = { bookingTypeId, startsAt: "2099-01-05T03:00:00.000Z" };
  expect(await client.availability.check(previousLocalDay)).toMatchObject({ available: true });
  await expect(client.bookings.create(previousLocalDay)).resolves.toMatchObject({
    status: "confirmed",
  });

  const { slots } = await client.availability.list({
    bookingTypeId,
    range: { from: "2099-01-06T03:00:00.000Z", to: "2099-01-06T07:00:00.000Z" },
  });
  // Slots touching the booked New York day are gone, including 04:30Z, which ends in the next.
  expect(slots.map(({ startsAt }) => startsAt)).toEqual([
    "2099-01-06T05:00:00.000Z",
    "2099-01-06T05:30:00.000Z",
    "2099-01-06T06:00:00.000Z",
    "2099-01-06T06:30:00.000Z",
  ]);
});

it("ends a daily period at the local midnight of a 23-hour day", async () => {
  const { client, type } = await setup({ perDay: 1, timeZone: "America/New_York" });
  const bookingTypeId = type.id;

  // Clocks spring forward on Sunday 8 March 2099: the local day is 05:00Z to 04:00Z.
  await client.bookings.create({ bookingTypeId, startsAt: "2099-03-08T12:00:00.000Z" });

  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-03-09T02:30:00.000Z" }),
  ).rejects.toMatchObject(refusedByLimit);
  // The slot ending exactly at local midnight still belongs to Sunday.
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-03-09T03:00:00.000Z" }),
  ).rejects.toMatchObject(refusedByLimit);
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-03-09T04:00:00.000Z" }),
  ).resolves.toMatchObject({ status: "confirmed" });
});

it("starts a weekly limit on Monday in its time zone and excludes the moved booking", async () => {
  const { client, type } = await setup({ perWeek: 1, timeZone: "Pacific/Auckland" });
  const bookingTypeId = type.id;

  // Auckland is UTC+13 in January: its week starts on Sunday at 11:00Z.
  const booking = await client.bookings.create({
    bookingTypeId,
    startsAt: "2099-01-04T12:00:00.000Z",
  });

  // 23:00 on the Sunday that closes the same Auckland week; a later UTC week.
  const sameLocalWeek = "2099-01-11T10:00:00.000Z";
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: sameLocalWeek }),
  ).rejects.toMatchObject(refusedByLimit);
  // 23:00 on the Sunday before; the same UTC week as the booking.
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-01-04T10:00:00.000Z" }),
  ).resolves.toMatchObject({ status: "confirmed" });

  await expect(
    client.bookings.reschedule({ id: booking.id, startsAt: sameLocalWeek }),
  ).resolves.toMatchObject({ startsAt: sameLocalWeek, version: 2 });
});

it("changes and removes the limit time zone with the limits", async () => {
  const { client, type } = await setup({ perDay: 1, timeZone: "America/New_York" });
  const bookingTypeId = type.id;
  await client.bookings.create({ bookingTypeId, startsAt: "2099-01-05T23:00:00.000Z" });
  const sameLocalDay = { bookingTypeId, startsAt: "2099-01-06T02:00:00.000Z" };
  await expect(client.bookings.create(sameLocalDay)).rejects.toMatchObject(refusedByLimit);

  // An edit that leaves the limits alone keeps their zone.
  const renamed = await client.bookingTypes.update({ id: bookingTypeId, name: "Renamed" });
  expect(renamed.bookingLimits).toEqual({ perDay: 1, timeZone: "America/New_York" });

  // New limits replace the old ones whole: without a zone, days are UTC days again.
  const utc = await client.bookingTypes.update({ id: bookingTypeId, bookingLimits: { perDay: 1 } });
  expect(utc.bookingLimits).toEqual({ perDay: 1 });
  await expect(client.bookings.create(sameLocalDay)).resolves.toMatchObject({
    status: "confirmed",
  });
  expect((await client.bookingTypes.get({ id: bookingTypeId })).bookingLimits).toEqual({
    perDay: 1,
  });
});

it.each([
  ["an unknown zone", { perDay: 1, timeZone: "Mars/Olympus_Mons" }],
  ["a fixed offset", { perDay: 1, timeZone: "+02:00" }],
  ["a zone that is not a string", { perDay: 1, timeZone: 5 as unknown as string }],
])("rejects %s as the limit time zone", async (_label, bookingLimits) => {
  await expect(setup(bookingLimits)).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { path: ["bookingLimits", "timeZone"] },
  });
});

it("rejects a time zone without a limit to apply it to", async () => {
  await expect(setup({ timeZone: "America/New_York" })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { reason: "invalid_field", path: ["bookingLimits"] },
  });
});

it("requires an adapter that counts limits in a time zone", async () => {
  const complete = memoryAdapter();
  const { bookingLimitTimeZones: _unsupported, ...capabilities } = complete.capabilities;
  const adapter = { ...complete, capabilities };
  const client = createBooking({ adapter }).forTenant("default");
  const room = await client.resources.create({ kind: "room", name: "Room" });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
  });

  await expect(
    client.bookingTypes.create({
      name: "Limited",
      durationMinutes: 60,
      assignments: [{ resourceId: room.id }],
      bookingLimits: { perDay: 1, timeZone: "America/New_York" },
    }),
  ).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { reason: "unsupported_booking_limits" },
  });
  await expect(
    client.bookingTypes.create({
      name: "Limited",
      durationMinutes: 60,
      assignments: [{ resourceId: room.id }],
      bookingLimits: { perDay: 1 },
    }),
  ).resolves.toMatchObject({ bookingLimits: { perDay: 1 } });
});

it("counts every occurrence of a series in the limit time zone", async () => {
  const { client, type } = await setup({ perDay: 1, timeZone: "America/New_York" });
  const bookingTypeId = type.id;

  // 23:00Z is 18:00 in New York: three consecutive New York days.
  const series = await client.bookings.createRecurring({
    bookingTypeId,
    startsAt: "2099-01-05T23:00:00.000Z",
    recurrence: { frequency: "daily", count: 3, timeZone: "America/New_York" },
  });
  expect(series.bookings.map(({ startsAt }) => startsAt)).toEqual([
    "2099-01-05T23:00:00.000Z",
    "2099-01-06T23:00:00.000Z",
    "2099-01-07T23:00:00.000Z",
  ]);

  // 21:00 on the second New York day, which is the third UTC day.
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-01-07T02:00:00.000Z" }),
  ).rejects.toMatchObject(refusedByLimit);
  // A second series is refused whole when one occurrence lands on a full day.
  await expect(
    client.bookings.createRecurring({
      bookingTypeId,
      startsAt: "2099-01-04T23:00:00.000Z",
      recurrence: { frequency: "daily", count: 2, timeZone: "America/New_York" },
    }),
  ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
  expect((await client.bookings.list({})).items).toHaveLength(3);
});

it("counts round-robin bookings across hosts in the limit time zone", async () => {
  const adapter = memoryAdapter();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
  }).forTenant("default");
  const openHost = async (name: string) => {
    const host = await client.resources.create({ kind: "person", name });
    await client.schedules.create({
      resourceId: host.id,
      isDefault: true,
      name: "Always open",
      timeZone: "UTC",
      rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
        weekday,
        start: "00:00",
        end: "24:00",
      })),
    });
    return host;
  };
  const ada = await openHost("Ada");
  const grace = await openHost("Grace");
  const type = await client.bookingTypes.create({
    name: "Intro call",
    durationMinutes: 60,
    assignmentStrategy: "round-robin",
    assignments: [{ resourceId: ada.id }, { resourceId: grace.id }],
    bookingLimits: { perDay: 1, timeZone: "Pacific/Auckland" },
  });
  const bookingTypeId = type.id;

  // Auckland is UTC+13 in January: Monday 5 January there starts on Sunday at 11:00Z.
  await client.bookings.create({ bookingTypeId, startsAt: "2099-01-04T12:00:00.000Z" });

  // The other host is free, but the type has had its one booking of that Auckland day.
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-01-05T09:00:00.000Z" }),
  ).rejects.toMatchObject(refusedByLimit);
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-01-04T09:00:00.000Z" }),
  ).resolves.toMatchObject({ status: "confirmed" });
});
