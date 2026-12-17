import { expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { capacityBlockedRanges } from "../src/internal/capacity.ts";
import { memoryAdapter } from "../src/memory.ts";

const start = "2099-01-02T09:00:00.000Z";
const middle = "2099-01-02T09:15:00.000Z";
const next = "2099-01-02T09:30:00.000Z";
const end = "2099-01-02T10:00:00.000Z";

it("validates occupancy before a shared sweep can discard it", () => {
  expect(() =>
    capacityBlockedRanges([{ startMs: -8_000_000_000_000_000, endMs: 0 }], 3, 1),
  ).toThrow(expect.objectContaining({ code: "VALIDATION_FAILED" }));
  expect(() => capacityBlockedRanges([{ startMs: 0, endMs: 1, seats: 2 }], 1, 1)).toThrow(
    expect.objectContaining({
      code: "VALIDATION_FAILED",
      details: expect.objectContaining({
        path: ["seats"],
      }),
    }),
  );
});

async function fixture() {
  const adapter = memoryAdapter();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
  }).forTenant("default");
  const hours = await client.schedules.create({
    name: "Shared hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  const room = await client.resources.create({
    id: "room",
    name: "Room",
    kind: "room",
    capacity: 3,
  });
  const host = await client.resources.create({ id: "host", name: "Host", kind: "person" });
  const roomAssignment = { resourceId: room.id, scheduleId: hours.id };
  const hostAssignment = { resourceId: host.id, scheduleId: hours.id };

  const visit = await client.bookingTypes.create({
    id: "visit",
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 15,
    assignments: [roomAssignment],
  });
  return { client, adapter, room, visit, roomAssignment, hostAssignment };
}

it("admits seats by peak occupancy and preserves the seat count on reschedule", async () => {
  const { client, room, visit } = await fixture();
  expect(room.capacity).toBe(3);
  expect((await client.resources.update({ id: room.id, name: "Renamed" })).capacity).toBe(3);

  const bookingTypeId = visit.id;
  const first = await client.bookings.create({ bookingTypeId, startsAt: start, seats: 2 });
  const second = await client.bookings.create({ bookingTypeId, startsAt: next, seats: 2 });
  const range = { from: middle, to: next };

  expect((await client.availability.list({ bookingTypeId, range, seats: 1 })).slots).toHaveLength(
    1,
  );
  expect((await client.availability.list({ bookingTypeId, range, seats: 2 })).slots).toEqual([]);
  expect(await client.availability.check({ bookingTypeId, startsAt: middle, seats: 2 })).toEqual({
    available: false,
    reason: "SLOT_UNAVAILABLE",
  });

  const request = { bookingTypeId, startsAt: middle, idempotencyKey: "remaining-seat" };
  const last = await client.bookings.create(request);
  expect(await client.bookings.create({ ...request, seats: 1 })).toEqual(last);
  await expect(client.bookings.create({ ...request, seats: 2 })).rejects.toMatchObject({
    code: "IDEMPOTENCY_KEY_REUSED",
  });

  const shifted = await client.bookings.reschedule({
    id: second.id,
    startsAt: "2099-01-02T09:45:00.000Z",
  });
  expect(shifted.allocations[0]?.seats).toBe(2);
  await client.bookings.cancel({ id: shifted.id });
  await client.bookings.cancel({ id: first.id });
  const replacement = await client.bookings.create({ bookingTypeId, startsAt: start, seats: 2 });
  const moved = await client.bookings.reschedule({ id: replacement.id, startsAt: end });
  expect(moved.allocations[0]).toMatchObject({ resourceId: room.id, seats: 2, startsAt: end });
  await expect(
    client.bookings.create({ bookingTypeId, startsAt: end, seats: 4 }),
  ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
});

it("requires seats on every collective resource and selects an eligible round-robin resource", async () => {
  const { client, adapter, roomAssignment, hostAssignment } = await fixture();
  const assignments = [hostAssignment, roomAssignment] as [
    typeof hostAssignment,
    typeof roomAssignment,
  ];
  const panel = await client.bookingTypes.create({
    name: "Panel",
    durationMinutes: 30,
    assignments,
  });
  const pool = await client.bookingTypes.create({
    name: "Pool",
    durationMinutes: 30,
    assignments,
    assignmentStrategy: "round-robin",
  });
  const range = { from: start, to: next };
  expect(await client.availability.list({ bookingTypeId: panel.id, range, seats: 2 })).toEqual({
    slots: [],
  });
  expect(
    (await client.availability.list({ bookingTypeId: pool.id, range, seats: 2 })).slots[0]
      ?.resourceIds,
  ).toEqual(["room"]);
  // An ineligible resource with a large history must never exhaust this request's read budget.
  const bookings = adapter.read.bookings;
  const read = bookings.findBlocking.bind(bookings);
  vi.spyOn(bookings, "findBlocking").mockImplementation(async (input, options) => {
    if (input.resourceIds.includes("host") || input.maxPerResource === undefined) {
      throw new Error("Read exceeds candidate conflict budget");
    }
    return read(input, options);
  });
  expect(
    await client.availability.check({ bookingTypeId: pool.id, startsAt: start, seats: 2 }),
  ).toEqual({
    available: true,
    reason: null,
  });
  const booking = await client.bookings.create({
    bookingTypeId: pool.id,
    startsAt: start,
    seats: 2,
  });
  expect(booking.allocations).toEqual([expect.objectContaining({ resourceId: "room", seats: 2 })]);
  await expect(
    client.bookings.create({ bookingTypeId: pool.id, startsAt: start, seats: 2 }),
  ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
});

it("bounds matching allocations per resource while preserving unrestricted raw reads", async () => {
  const { client, adapter, visit } = await fixture();
  await client.bookings.create({ bookingTypeId: visit.id, startsAt: start });
  await client.bookings.create({ bookingTypeId: visit.id, startsAt: start });
  const input = {
    tenantId: "default",
    resourceIds: ["host", "room"],
    range: { startMs: Date.parse(start), endMs: Date.parse(next) },
  };
  const bookings = adapter.read.bookings;
  const unbounded = await bookings.findBlocking(input);
  expect(unbounded.blocked).toHaveLength(2);
  expect(await bookings.findBlocking({ ...input, maxPerResource: 2 })).toEqual(unbounded);
  await expect(bookings.findBlocking({ ...input, maxPerResource: 1 })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { reason: "busy_ranges_too_large" },
  });
  await expect(bookings.findBlocking({ ...input, maxPerResource: 0 })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { reason: "invalid_limit" },
  });
});
