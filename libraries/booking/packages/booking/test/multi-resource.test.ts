import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AssignmentInput } from "../src/namespaces/booking-types.ts";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

const now = "2026-11-17T00:00:00.000Z";
const nine = "2026-11-20T09:00:00.000Z";
const nineThirty = "2026-11-20T09:30:00.000Z";
const ten = "2026-11-20T10:00:00.000Z";
const range = { from: nine, to: "2026-11-20T11:00:00.000Z" };

async function setup(roomStart = "10:30") {
  const client = createBooking({
    adapter: memoryAdapter(),
    clock: { now: () => new Date(now) },
  }).forTenant("default");
  await client.resources.create({ id: "host", kind: "person", name: "Host" });
  await client.resources.create({ id: "room", kind: "asset", name: "Room" });
  await client.schedules.create({
    resourceId: "host",
    isDefault: true,
    name: "Host hours",
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "12:00" }],
  });
  const roomHours = await client.schedules.create({
    resourceId: "room",
    name: "Room hours",
    timeZone: "Europe/Paris",
    rules: [{ weekday: 5, start: roomStart, end: "12:00" }],
  });
  const room = { resourceId: "room", scheduleId: roomHours.id };
  const host = { resourceId: "host" };
  await client.bookingTypes.create({
    id: "both",
    name: "Host and room",
    durationMinutes: 30,
    assignments: [room, host],
  });
  await client.bookingTypes.create({
    id: "room-only",
    name: "Room only",
    durationMinutes: 30,
    assignments: [room],
  });

  return { client, room };
}

describe("fixed resource-set bookings", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it("intersects each resource's grid and uses every resource even with a matching resourceId", async () => {
    const { client } = await setup();
    const input = { bookingTypeId: "both", resourceId: "host", bookedResourceIds: ["host"] };
    const { slots } = await client.availability.list({ ...input, range });
    expect(slots.map(({ startsAt, resourceIds }) => ({ startsAt, resourceIds }))).toEqual([
      { startsAt: nineThirty, resourceIds: ["host", "room"] },
      { startsAt: ten, resourceIds: ["host", "room"] },
      { startsAt: "2026-11-20T10:30:00.000Z", resourceIds: ["host", "room"] },
    ]);
    expect(await client.availability.check({ ...input, startsAt: nine })).toMatchObject({
      available: false,
    });
    await expect(client.bookings.create({ ...input, startsAt: nine })).rejects.toMatchObject({
      code: "OUTSIDE_AVAILABILITY",
    });

    const blocker = await client.bookings.create({
      bookingTypeId: "room-only",
      startsAt: nineThirty,
    });
    expect(await client.availability.check({ ...input, startsAt: nineThirty })).toEqual({
      available: false,
      reason: "SLOT_UNAVAILABLE",
    });
    const { slots: remaining } = await client.availability.list({ ...input, range });
    expect(remaining.map(({ startsAt }) => startsAt)).toEqual([ten, "2026-11-20T10:30:00.000Z"]);
    const request = { ...input, startsAt: nineThirty, idempotencyKey: "visit" };
    await expect(client.bookings.create(request)).rejects.toMatchObject({
      code: "SLOT_UNAVAILABLE",
    });
    await client.bookings.cancel({ id: blocker.id });

    const booked = await client.bookings.create(request);
    expect(booked.allocations.map(({ resourceId }) => resourceId)).toEqual(["host", "room"]);
    expect((await client.bookings.create(request)).id).toBe(booked.id);
    const moved = await client.bookings.reschedule({ id: booked.id, startsAt: ten });
    expect(moved.allocations.map(({ resourceId, startsAt }) => ({ resourceId, startsAt }))).toEqual(
      [
        { resourceId: "host", startsAt: ten },
        { resourceId: "room", startsAt: ten },
      ],
    );
    await client.bookings.cancel({ id: booked.id });
    expect(await client.availability.check({ ...input, startsAt: ten })).toEqual({
      available: true,
      reason: null,
    });
  });

  it("returns no slots for overlapping schedules with incompatible grids", async () => {
    const { client } = await setup("10:15");
    const input = { bookingTypeId: "both" };
    expect(await client.availability.list({ ...input, range })).toEqual({ slots: [] });
    expect(await client.availability.check({ ...input, startsAt: nineThirty })).toEqual({
      available: false,
      reason: "OUTSIDE_AVAILABILITY",
    });
  });

  it("limits assignment count and aggregate slot generation", async () => {
    const client = createBooking({
      adapter: memoryAdapter(),
      clock: { now: () => new Date(now) },
    }).forTenant("default");
    const schedule = await client.schedules.create({
      name: "Always open",
      timeZone: "UTC",
      rules: Array.from({ length: 7 }, (_, index) => ({
        weekday: (index + 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7,
        start: "00:00",
        end: "24:00",
      })),
    });
    const assignments = [];
    for (let index = 0; index < 32; index++) {
      const resourceId = `resource-${index}`;
      await client.resources.create({ id: resourceId, kind: "room", name: resourceId });
      assignments.push({ resourceId, scheduleId: schedule.id });
    }

    const [first, ...rest] = assignments;
    const fields = {
      id: "large",
      name: "Large resource set",
      durationMinutes: 1,
      assignments: [first!, ...rest] satisfies [AssignmentInput, ...AssignmentInput[]],
    };
    await expect(
      client.bookingTypes.create({
        ...fields,
        assignments: [...fields.assignments, { resourceId: "missing" }],
      }),
    ).rejects.toMatchObject({
      details: { reason: "invalid_assignment_count", path: ["assignments"] },
    });
    await client.bookingTypes.create(fields);
    await expect(
      client.bookingTypes.update({
        id: fields.id,
        assignments: [...fields.assignments, { resourceId: "missing" }],
      }),
    ).rejects.toMatchObject({ details: { reason: "invalid_assignment_count" } });

    expect(
      (
        await client.availability.list({
          bookingTypeId: fields.id,
          range: {
            from: nine,
            to: new Date(Date.parse(nine) + 60_000).toISOString(),
          },
        })
      ).slots[0]?.resourceIds,
    ).toHaveLength(32);
    await expect(
      client.availability.list({
        bookingTypeId: fields.id,
        range: { from: nine, to: "2026-11-25T09:00:00.000Z" },
      }),
    ).rejects.toMatchObject({ details: { reason: "candidates_too_large" } });
  });

  it("orders slot resources and persisted allocations by the same Unicode collation", async () => {
    const client = createBooking({
      adapter: memoryAdapter(),
      clock: { now: () => new Date(now) },
    }).forTenant("default");
    const ids = ["\uE000", "\u{10000}"] as const;
    const schedule = await client.schedules.create({
      name: "Shared hours",
      timeZone: "UTC",
      rules: [{ weekday: 5, start: "09:00", end: "11:00" }],
    });
    for (const id of ids) {
      await client.resources.create({ id, kind: "room", name: "Room" });
    }
    await client.bookingTypes.create({
      id: "unicode",
      name: "Unicode resources",
      durationMinutes: 30,
      assignments: [
        { resourceId: ids[1], scheduleId: schedule.id },
        { resourceId: ids[0], scheduleId: schedule.id },
      ],
    });

    const { slots } = await client.availability.list({ bookingTypeId: "unicode", range });
    const booking = await client.bookings.create({ bookingTypeId: "unicode", startsAt: nine });
    expect(slots[0]?.resourceIds).toEqual(ids);
    expect(booking.allocations.map(({ resourceId }) => resourceId)).toEqual(ids);
  });

  it("keeps the original allocation set after assignment edits", async () => {
    const { client, room } = await setup();
    await expect(
      client.bookingTypes.update({ id: "both", assignments: [room, room] }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { path: ["assignments", 1, "resourceId"] },
    });

    const booking = await client.bookings.create({ bookingTypeId: "both", startsAt: nineThirty });
    await client.resources.create({ id: "new", kind: "person", name: "New assignment" });
    await client.schedules.create({
      resourceId: "new",
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [],
    });
    await client.bookingTypes.update({
      id: "both",
      assignments: [{ resourceId: "new" }, room, { resourceId: "host" }],
    });
    const moved = await client.bookings.reschedule({ id: booking.id, startsAt: ten });
    expect(moved.allocations.map(({ resourceId }) => resourceId)).toEqual(["host", "room"]);

    await client.bookingTypes.update({ id: "both", assignments: [room] });
    await expect(
      client.bookings.reschedule({ id: booking.id, startsAt: "2026-11-20T10:30:00.000Z" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "resource_mismatch" },
    });
    expect(await client.bookings.get({ id: booking.id })).toEqual(moved);
  });
});
