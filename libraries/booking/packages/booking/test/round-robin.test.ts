import { expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

const start = "2099-01-02T09:00:00.000Z";
const next = "2099-01-02T09:30:00.000Z";
const end = "2099-01-02T10:00:00.000Z";

async function setup(adapter = memoryAdapter()) {
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
  }).forTenant("default");
  for (const [id, opens] of [
    ["a-host", "09:00"],
    ["b-host", "09:30"],
  ] as const) {
    await client.resources.create({ id, kind: "person", name: id });
    await client.schedules.create({
      name: id,
      timeZone: "UTC",
      isDefault: true,
      resourceId: id,
      rules: [],
      overrides: [{ date: "2099-01-02", intervals: [{ start: opens, end: "12:00" }] }],
    });
  }
  const fields = {
    id: "pool",
    name: "Pool",
    durationMinutes: 30,
    assignmentStrategy: "round-robin",
    assignments: [{ resourceId: "b-host" }, { resourceId: "a-host" }],
  } as const;
  return {
    client,
    fields: { ...fields, assignments: [...fields.assignments] as [...typeof fields.assignments] },
  };
}

it("unions slots, rotates successful bookings and pins the originally booked host on reschedule", async () => {
  const { client, fields } = await setup();
  const type = await client.bookingTypes.create(fields);
  expect(type.assignmentStrategy).toBe("round-robin");
  const input = { bookingTypeId: type.id };
  const { slots } = await client.availability.list({ ...input, range: { from: start, to: end } });
  expect(slots.map(({ startsAt, resourceIds }) => ({ startsAt, resourceIds }))).toEqual([
    { startsAt: start, resourceIds: ["a-host"] },
    { startsAt: next, resourceIds: ["a-host", "b-host"] },
  ]);
  expect(
    await client.availability.check({ ...input, startsAt: start, resourceId: "b-host" }),
  ).toMatchObject({ available: false });
  const pinned = { ...input, startsAt: next, resourceId: "a-host", idempotencyKey: "pin" };
  const first = await client.bookings.create(pinned);
  expect(first.allocations.map(({ resourceId }) => resourceId)).toEqual(["a-host"]);
  const second = await client.bookings.create({ ...input, startsAt: end });
  expect(second.allocations.map(({ resourceId }) => resourceId)).toEqual(["b-host"]);
  expect(await client.bookings.create(pinned)).toEqual(first);
  const third = await client.bookings.create({ ...input, startsAt: "2099-01-02T10:30:00.000Z" });
  expect(third.allocations.map(({ resourceId }) => resourceId)).toEqual(["a-host"]);
  const moved = await client.bookings.reschedule({
    id: second.id,
    startsAt: "2099-01-02T11:00:00.000Z",
  });
  expect(moved.allocations.map(({ resourceId }) => resourceId)).toEqual(["b-host"]);

  const after = await client.bookings.create({ ...input, startsAt: "2099-01-02T11:30:00.000Z" });
  expect(after.allocations.map(({ resourceId }) => resourceId)).toEqual(["b-host"]);
  await client.bookingTypes.update({ id: type.id, assignmentStrategy: "collective" });
  expect((await client.bookingTypes.get({ id: type.id })).assignmentStrategy).toBeUndefined();
});

it("skips archived alternatives but never silently replaces a required or booked host", async () => {
  const { client, fields } = await setup();
  const { id: bookingTypeId } = await client.bookingTypes.create(fields);
  const panel = await client.bookingTypes.create({
    ...fields,
    id: "panel",
    assignmentStrategy: "collective",
  });
  const original = await client.bookings.create({ bookingTypeId, startsAt: start });
  await client.resources.archive({ id: "a-host" });
  const range = { from: start, to: end };
  const candidate = { bookingTypeId, startsAt: next };
  const { slots } = await client.availability.list({ bookingTypeId, range });
  expect(slots).toMatchObject([{ startsAt: next, resourceIds: ["b-host"] }]);
  expect(await client.availability.check(candidate)).toEqual({ available: true, reason: null });
  const archived = { details: { reason: "entity_archived", path: ["resourceId"] } };
  await expect(
    client.bookings.create({ ...candidate, resourceId: "a-host" }),
  ).rejects.toMatchObject(archived);
  await expect(client.availability.list({ bookingTypeId: panel.id, range })).rejects.toMatchObject(
    archived,
  );
  await expect(
    client.bookings.reschedule({ id: original.id, startsAt: next }),
  ).rejects.toMatchObject(archived);
  const booking = await client.bookings.create(candidate);
  expect(booking.allocations).toMatchObject([{ resourceId: "b-host" }]);
  await client.resources.archive({ id: "b-host" });
  await expect(client.availability.check(candidate)).rejects.toMatchObject(archived);
});

it("rejects a round-robin type when the adapter has not advertised support", async () => {
  const adapter = { ...memoryAdapter(), capabilities: { joinTransaction: true } as const };
  const { client, fields } = await setup(adapter);
  await expect(client.bookingTypes.create(fields)).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { reason: "unsupported_assignment_strategy" },
  });
});

it("returns the awarded host and original allocation when a round-robin create races a move", async () => {
  const adapter = memoryAdapter();
  const { client, fields } = await setup(adapter);
  const { id: bookingTypeId } = await client.bookingTypes.create(fields);
  await client.bookings.create({ bookingTypeId, startsAt: start });
  const execute = adapter.execute.bind(adapter);
  vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
    const outcome = await execute(command, options);
    if (command.type === "booking.createRoundRobin" && outcome.ok && outcome.bookingId) {
      expect(command.booking.allocations).toHaveLength(2);
      await client.bookings.reschedule({ id: outcome.bookingId, startsAt: end });
    }
    return outcome;
  });
  const fresh = await client.bookings.create({ bookingTypeId, startsAt: next });
  expect(fresh.version).toBe(1);
  expect(fresh.allocations).toEqual([
    {
      resourceId: "b-host",
      startsAt: next,
      endsAt: end,
      blockedStartsAt: next,
      blockedEndsAt: end,
    },
  ]);
  const moved = await client.bookings.get({ id: fresh.id });
  expect(moved.version).toBe(2);
  expect(moved.allocations[0]).toMatchObject({ resourceId: "b-host", startsAt: end });
});

it("can rename an active pool with a retained archived host and identifies only newly archived assignments", async () => {
  const adapter = memoryAdapter();
  const { client, fields } = await setup(adapter);
  const pool = await client.bookingTypes.create({
    ...fields,
    assignments: [{ resourceId: "a-host" }],
  });
  await client.resources.archive({ id: "a-host" });
  await expect(client.bookingTypes.update({ id: pool.id, name: "Renamed" })).resolves.toMatchObject(
    { name: "Renamed" },
  );
  await client.bookingTypes.archive({ id: pool.id });
  const execute = adapter.execute.bind(adapter);
  vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
    await client.resources.archive({ id: "b-host" });
    return execute(command, options);
  });
  await expect(
    client.bookingTypes.update({
      id: pool.id,
      assignments: [{ resourceId: "a-host" }, { resourceId: "b-host" }],
    }),
  ).rejects.toMatchObject({
    details: { reason: "entity_archived", path: ["assignments", 1, "resourceId"] },
  });
  expect((await client.bookingTypes.get({ id: pool.id })).assignments).toEqual(pool.assignments);
});
