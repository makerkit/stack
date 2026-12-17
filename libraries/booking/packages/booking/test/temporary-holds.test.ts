import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

const now = "2099-01-02T08:55:00.000Z";
const start = "2099-01-02T09:00:00.000Z";
const later = "2099-01-02T10:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
});
afterEach(() => vi.useRealTimers());

async function setup() {
  const adapter = memoryAdapter();
  const client = createBooking({ adapter, clock: { now: () => new Date(now) } }).forTenant(
    "default",
  );
  const room = await client.resources.create({ kind: "room", name: "Studio", capacity: 3 });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  const type = await client.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: room.id }],
  });
  return { adapter, client, bookingTypeId: type.id, resourceId: room.id };
}

it("caps the deadline at the slot start and releases overdue capacity before the sweep records the expiry", async () => {
  const { client, bookingTypeId } = await setup();
  const request = { bookingTypeId, startsAt: start, ttlMinutes: 30, seats: 2 };
  const hold = await client.bookings.hold(request);
  expect(hold).toMatchObject({ status: "held", holdExpiresAt: start, version: 1 });
  expect(hold.allocations[0]?.seats).toBe(2);
  await expect(client.bookings.create(request)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });

  vi.setSystemTime(new Date(start));
  await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
    details: { reason: "hold_expired" },
  });
  // Two seats of three were held. The same request fits again once the hold is overdue.
  await expect(client.bookings.create(request)).resolves.toMatchObject({ status: "confirmed" });
  expect((await client.bookings.get({ id: hold.id }))?.status).toBe("held");

  const sweeps = await Promise.all(
    Array.from({ length: 4 }, () => client.maintenance.expireHolds()),
  );
  expect(sweeps.reduce((total, result) => total + result.expired, 0)).toBe(1);
  await expect(client.bookings.get({ id: hold.id })).resolves.toMatchObject({
    status: "expired",
    version: 2,
    holdExpiresAt: start,
  });
  const { events } = await client.bookings.history({ id: hold.id });
  expect(events.map(({ type, sequence }) => [type, sequence])).toEqual([
    ["created", 1],
    ["expired", 2],
  ]);
  await expect(client.bookings.create(request)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
});

it("frees an exclusive slot at the hold deadline and keeps the booking that takes it", async () => {
  const { client } = await setup();
  const desk = await client.resources.create({ kind: "room", name: "Desk" });
  await client.schedules.create({
    resourceId: desk.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  const type = await client.bookingTypes.create({
    name: "Desk visit",
    durationMinutes: 30,
    assignments: [{ resourceId: desk.id }],
  });
  const slot = { bookingTypeId: type.id, startsAt: later };
  const available = async () => (await client.availability.check(slot)).available;

  const hold = await client.bookings.hold({ ...slot, ttlMinutes: 1 });
  expect(await available()).toBe(false);
  await expect(client.bookings.create(slot)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });

  vi.setSystemTime(new Date("2099-01-02T08:56:00.000Z"));
  expect(await available()).toBe(true);
  const booking = await client.bookings.create(slot);
  expect(booking.status).toBe("confirmed");
  await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
    details: { reason: "hold_expired" },
  });

  // The sweep records the expiry of a hold whose slot now belongs to another booking.
  await expect(client.maintenance.expireHolds()).resolves.toEqual({ expired: 1 });
  expect((await client.bookings.get({ id: hold.id }))?.status).toBe("expired");
  expect(await available()).toBe(false);
  await expect(client.bookings.create(slot)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
});

it("releases a hold when it is cancelled", async () => {
  const { client, bookingTypeId } = await setup();
  const request = { bookingTypeId, startsAt: later, seats: 2 };
  const hold = await client.bookings.hold({ ...request, ttlMinutes: 30 });
  await expect(client.bookings.create(request)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });

  const cancelled = await client.bookings.cancel({ id: hold.id, reason: "Checkout abandoned" });

  expect(cancelled).toMatchObject({
    status: "cancelled",
    version: 2,
    holdExpiresAt: hold.holdExpiresAt,
    cancellation: { reason: "Checkout abandoned" },
  });
  const { events } = await client.bookings.history({ id: hold.id });
  expect(events.map(({ type }) => type)).toEqual(["created", "cancelled"]);
  await expect(client.bookings.create(request)).resolves.toMatchObject({ status: "confirmed" });
  await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
  });

  vi.setSystemTime(new Date("2099-01-02T09:30:00.000Z"));
  await expect(client.maintenance.expireHolds()).resolves.toEqual({ expired: 0 });
});

it("replays a confirmed hold after the deadline and preserves its deadline and allocated seats", async () => {
  const { client, bookingTypeId } = await setup();
  const request = {
    bookingTypeId,
    startsAt: later,
    ttlMinutes: 2,
    seats: 2,
    idempotencyKey: "hold",
  };
  const hold = await client.bookings.hold(request);
  expect(hold.holdExpiresAt).toBe("2099-01-02T08:57:00.000Z");
  await expect(client.bookings.hold({ ...request, ttlMinutes: 3 })).rejects.toMatchObject({
    code: "IDEMPOTENCY_KEY_REUSED",
  });
  await expect(
    client.bookings.confirm({ id: hold.id }, { expectedVersion: 2 }),
  ).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
  const confirm = { id: hold.id, idempotencyKey: "confirm" };
  const confirmed = await client.bookings.confirm(confirm, { expectedVersion: 1 });
  expect(confirmed).toMatchObject({
    status: "confirmed",
    version: 2,
    holdExpiresAt: hold.holdExpiresAt,
    allocations: hold.allocations,
  });
  vi.setSystemTime(new Date("2099-01-02T08:58:00.000Z"));
  await expect(client.bookings.confirm(confirm, { expectedVersion: 1 })).resolves.toEqual(
    confirmed,
  );
  await expect(client.bookings.hold(request)).resolves.toEqual(confirmed);
  await expect(client.maintenance.expireHolds()).resolves.toEqual({ expired: 0 });
  const { events } = await client.bookings.history({ id: hold.id });
  expect(events.map(({ type }) => type)).toEqual(["created", "confirmed"]);
});

it("counts a hold toward the daily booking limit only until its deadline", async () => {
  const { client, bookingTypeId } = await setup();
  await client.bookingTypes.update({ id: bookingTypeId, bookingLimits: { perDay: 1 } });
  const hold = await client.bookings.hold({ bookingTypeId, startsAt: start, ttlMinutes: 1 });
  const next = { bookingTypeId, startsAt: later };
  vi.setSystemTime(new Date("2099-01-02T08:55:59.999Z"));
  await expect(client.bookings.create(next)).rejects.toMatchObject({
    details: { reason: "booking_limit_reached" },
  });
  expect((await client.availability.check(next)).available).toBe(false);

  vi.setSystemTime(new Date("2099-01-02T08:56:00.000Z"));
  expect((await client.availability.check(next)).available).toBe(true);
  await expect(
    client.transaction(async (scoped) => {
      await expect(scoped.maintenance.expireHolds({ limit: 1 })).resolves.toEqual({ expired: 1 });
      expect((await scoped.bookings.get({ id: hold.id }))?.status).toBe("expired");
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect((await client.bookings.get({ id: hold.id }))?.status).toBe("held");

  await expect(client.bookings.create(next)).resolves.toMatchObject({ status: "confirmed" });
  await expect(client.maintenance.expireHolds()).resolves.toEqual({ expired: 1 });
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: "2099-01-02T11:00:00.000Z" }),
  ).rejects.toMatchObject({ details: { reason: "booking_limit_reached" } });
});

it("validates bounds and refuses to write holds through an adapter with no due scan", async () => {
  const { adapter, client, bookingTypeId } = await setup();
  for (const ttlMinutes of [0, 1.5, 1441, Number.NaN]) {
    await expect(
      client.bookings.hold({ bookingTypeId, startsAt: start, ttlMinutes }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { reason: "out_of_range" } });
  }
  await expect(client.maintenance.expireHolds({ limit: 101 })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
  delete adapter.read.bookings.listDueHolds;
  await expect(
    client.bookings.hold({ bookingTypeId, startsAt: start, ttlMinutes: 1 }),
  ).rejects.toMatchObject({ details: { reason: "unsupported_holds" } });
  expect((await client.bookings.list({})).items).toEqual([]);
});

it("rejects confirmation before dispatch when an adapter returns the wrong booking", async () => {
  const { adapter, client, bookingTypeId } = await setup();
  const hold = await client.bookings.hold({ bookingTypeId, startsAt: start, ttlMinutes: 1 });
  vi.spyOn(adapter.read.bookings, "get").mockResolvedValueOnce({ ...hold, id: "wrong" });
  const execute = vi.spyOn(adapter, "execute");
  await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
    code: "ADAPTER_ERROR",
  });
  expect(execute).not.toHaveBeenCalled();
});

it("expires the earliest deadline first, limits each batch, and isolates tenants", async () => {
  const { client, bookingTypeId } = await setup();
  const late = await client.bookings.hold({ bookingTypeId, startsAt: start, ttlMinutes: 2 });
  const early = await client.bookings.hold({ bookingTypeId, startsAt: later, ttlMinutes: 1 });
  vi.setSystemTime(new Date("2099-01-02T08:57:00.000Z"));
  await expect(client.forTenant("other").maintenance.expireHolds()).resolves.toEqual({
    expired: 0,
  });
  await expect(client.maintenance.expireHolds({ limit: 1 })).resolves.toEqual({ expired: 1 });
  expect((await client.bookings.get({ id: early.id }))?.status).toBe("expired");
  expect((await client.bookings.get({ id: late.id }))?.status).toBe("held");
  await expect(client.maintenance.expireHolds({ limit: 1 })).resolves.toEqual({ expired: 1 });
});

it("rejects hold-specific events on regular raw memory commands", async () => {
  const { adapter, client, bookingTypeId } = await setup();
  const execute = vi.spyOn(adapter, "execute");
  const normal = await client.bookings.create({ bookingTypeId, startsAt: start });
  const command = execute.mock.calls[0]?.[0];
  if (command?.type !== "booking.create") throw new Error("Expected booking.create");
  await expect(
    adapter.execute({ ...command, event: { ...command.event, type: "expired" } }),
  ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });
  expect((await client.bookings.get({ id: normal.id }))?.status).toBe("confirmed");
});

it("advances the round-robin cursor at reservation and leaves it in place on confirmation", async () => {
  const { client, resourceId } = await setup();
  const room = await client.resources.create({ id: "a-room", kind: "room", name: "Annex" });
  const schedule = await client.schedules.create({
    name: "Shared hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  const type = await client.bookingTypes.create({
    name: "Any studio",
    durationMinutes: 30,
    assignmentStrategy: "round-robin",
    assignments: [
      { resourceId: room.id, scheduleId: schedule.id },
      { resourceId, scheduleId: schedule.id },
    ],
  });
  const first = await client.bookings.hold({
    bookingTypeId: type.id,
    startsAt: start,
    ttlMinutes: 1,
  });
  const second = await client.bookings.hold({
    bookingTypeId: type.id,
    startsAt: later,
    ttlMinutes: 1,
  });
  expect(first.allocations.map(({ resourceId }) => resourceId)).toEqual([room.id]);
  expect(second.allocations.map((allocation) => allocation.resourceId)).toEqual([resourceId]);
  await client.bookings.confirm({ id: first.id });
  const third = await client.bookings.create({
    bookingTypeId: type.id,
    startsAt: "2099-01-02T11:00:00Z",
  });
  expect(third.allocations.map(({ resourceId }) => resourceId)).toEqual([room.id]);
});
