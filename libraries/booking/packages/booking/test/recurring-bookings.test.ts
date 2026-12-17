import { expect, expectTypeOf, it, vi } from "vite-plus/test";
import type { BookingRecurrence, CreateRecurringBookingInput, JsonObject } from "../src/index.ts";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

const first = "2099-03-01T14:00:00.000Z";
const second = "2099-03-08T13:00:00.000Z";
const third = "2099-03-15T13:00:00.000Z";
const recurrence = { frequency: "weekly", count: 3, timeZone: "America/New_York" } as const;

async function setup(adapter = memoryAdapter()) {
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
  }).forTenant("default");
  const resource = await client.resources.create({ kind: "person", name: "Host" });
  const schedule = await client.schedules.create({
    resourceId: resource.id,
    isDefault: true,
    name: "Sunday appointments",
    timeZone: "America/New_York",
    rules: [{ weekday: 7, start: "09:00", end: "12:00" }],
  });
  const type = await client.bookingTypes.create({
    name: "Follow-up",
    durationMinutes: 30,
    assignments: [{ resourceId: resource.id }],
  });
  return { adapter, client, bookingTypeId: type.id, schedule };
}

it("bounds configuration reads for 52 occurrences and 32 resources sharing one schedule", async () => {
  const { adapter, client } = await setup();
  const schedule = await client.schedules.create({
    name: "Shared hours",
    timeZone: "UTC",
    rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
      weekday,
      start: "13:00",
      end: "15:00",
    })),
  });
  const assignments = [];
  for (let index = 0; index < 32; index++) {
    const resource = await client.resources.create({ kind: "person", name: `Host ${index}` });
    assignments.push({ resourceId: resource.id, scheduleId: schedule.id });
  }
  const type = await client.bookingTypes.create({
    name: "Collective",
    durationMinutes: 30,
    assignments: [assignments[0]!, ...assignments.slice(1)],
  });
  const schedules = vi.spyOn(adapter.read.schedules, "get");
  const resources = vi.spyOn(adapter.read.resources, "get");
  const types = vi.spyOn(adapter.read.bookingTypes, "get");
  const conflicts = vi.spyOn(adapter.read.bookings, "findBlocking");

  const series = await client.bookings.createRecurring({
    bookingTypeId: type.id,
    startsAt: first,
    recurrence: { frequency: "daily", count: 52, timeZone: "UTC" },
  });

  expect(series.bookings).toHaveLength(52);
  expect(series.bookings.every((booking) => booking.allocations.length === 32)).toBe(true);
  expect(types).toHaveBeenCalledTimes(2);
  expect(resources).toHaveBeenCalledTimes(64);
  expect(schedules).toHaveBeenCalledTimes(2);
  expect(conflicts).toHaveBeenCalledTimes(52);
});

it("rolls back every occurrence and the claim if a schedule changes during admission", async () => {
  const { adapter, client, bookingTypeId, schedule } = await setup();
  const request = { bookingTypeId, startsAt: first, recurrence, idempotencyKey: "schedule-edited" };
  const execute = adapter.execute.bind(adapter);
  const spy = vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
    const result = await execute(command, options);
    if (command.type === "booking.create" && command.booking.seriesIndex === 0) {
      await client.schedules.update({ id: schedule.id, rules: [] }, options);
    }
    return result;
  });

  await expect(client.bookings.createRecurring(request)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
  expect((await client.bookings.list({})).items).toEqual([]);
  spy.mockRestore();
  expect((await client.bookings.createRecurring(request)).bookings).toHaveLength(3);
});

it("names the occurrence whose local time is skipped by a clock change", async () => {
  const { client, bookingTypeId } = await setup();

  // 02:30 on Sunday 1 March 2099 exists in New York; 02:30 on 8 March does not.
  await expect(
    client.bookings.createRecurring({
      bookingTypeId,
      startsAt: "2099-03-01T07:30:00.000Z",
      recurrence: { frequency: "weekly", count: 2, timeZone: "America/New_York" },
    }),
  ).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: {
      reason: "nonexistent_local_time",
      value: "2099-03-08T02:30:00",
      seriesIndex: 1,
      timeZone: "America/New_York",
    },
  });
  expect((await client.bookings.list({})).items).toEqual([]);
});

it("creates the series through an unrelated edit committed after its configuration was read", async () => {
  const { adapter, client, bookingTypeId, schedule } = await setup();
  const transaction = adapter.transaction!.bind(adapter);
  const attempts = vi.spyOn(adapter, "transaction").mockImplementationOnce(async (fn, options) => {
    await client.schedules.update({ id: schedule.id, name: "Renamed" });
    return transaction(fn, options);
  });

  const series = await client.bookings.createRecurring({
    bookingTypeId,
    startsAt: first,
    recurrence,
    idempotencyKey: "renamed",
  });

  expect(series.bookings.map((booking) => booking.startsAt)).toEqual([first, second, third]);
  expect((await client.bookings.list({})).items).toHaveLength(3);
  expect(attempts).toHaveBeenCalledTimes(2);
});

it("keeps the local appointment time across DST and replays in occurrence order after changes", async () => {
  const { client, bookingTypeId } = await setup();
  const request = { bookingTypeId, startsAt: first, recurrence, idempotencyKey: "weekly" };
  const original = await client.bookings.createRecurring(request);
  expect(original.seriesId).toBe(original.bookings[0]?.id);
  expect(original.bookings.map(({ startsAt }) => startsAt)).toEqual([first, second, third]);
  expect(original.bookings.map(({ seriesIndex }) => seriesIndex)).toEqual([0, 1, 2]);
  expect(original.bookings.every(({ seriesId }) => seriesId === original.seriesId)).toBe(true);

  const moved = await client.bookings.reschedule({
    id: original.bookings[0]!.id,
    startsAt: "2099-03-22T13:00:00.000Z",
  });
  const cancelled = await client.bookings.cancel({ id: original.bookings[1]!.id });
  const replay = await client.bookings.createRecurring(request);
  expect(replay.bookings).toEqual([moved, cancelled, original.bookings[2]]);
  await expect(
    client.bookings.createRecurring({ ...request, recurrence: { ...recurrence, count: 2 } }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
});

it("rolls back every occurrence and the claim when a later slot conflicts", async () => {
  const { client, bookingTypeId } = await setup();
  const blocker = await client.bookings.create({ bookingTypeId, startsAt: second });
  const request = { bookingTypeId, startsAt: first, recurrence, idempotencyKey: "retry-series" };

  await expect(client.bookings.createRecurring(request)).rejects.toMatchObject({
    code: "SLOT_UNAVAILABLE",
  });
  expect((await client.bookings.list({})).items).toEqual([blocker]);

  await client.bookings.cancel({ id: blocker.id });
  const result = await client.bookings.createRecurring(request);
  expect(result.bookings.map(({ startsAt }) => startsAt)).toEqual([first, second, third]);
});

it("rejects a joined call before any writes and allows the caller transaction to continue", async () => {
  const { client, bookingTypeId } = await setup();
  await client.transaction(async (scoped) => {
    await expect(
      scoped.bookings.createRecurring({ bookingTypeId, startsAt: first, recurrence }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "recurring_transaction_unsupported" },
    });
    expect((await scoped.bookings.list({})).items).toEqual([]);
    const single = await scoped.bookings.create({ bookingTypeId, startsAt: first });
    expect(single.seriesId).toBeUndefined();
  });
});

it("rejects malformed replay membership from an adapter", async () => {
  const { adapter, client, bookingTypeId } = await setup();
  const request = { bookingTypeId, startsAt: first, recurrence, idempotencyKey: "broken-replay" };
  const result = await client.bookings.createRecurring(request);
  const [anchor, member, last] = result.bookings;
  const reads = vi.spyOn(adapter.read.bookings, "listSeries");
  reads.mockResolvedValueOnce({
    bookings: [anchor!, member!, { ...last!, id: member!.id }],
  });
  await expect(client.bookings.createRecurring(request)).rejects.toMatchObject({
    code: "ADAPTER_ERROR",
  });
  expect((await client.bookings.list({})).items).toHaveLength(3);
});

it("rolls back if an adapter hydrates a different ID from the one it just reserved", async () => {
  const { adapter, client, bookingTypeId } = await setup();
  const get = adapter.read.bookings.get.bind(adapter.read.bookings);
  vi.spyOn(adapter.read.bookings, "get").mockImplementation(async (input, options) => {
    const booking = await get(input, options);
    return booking?.seriesIndex === 1 ? { ...booking, id: "wrong-id" } : booking;
  });
  await expect(
    client.bookings.createRecurring({ bookingTypeId, startsAt: first, recurrence }),
  ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  expect((await client.bookings.list({})).items).toEqual([]);
});

it("exports the recurrence type that CreateRecurringBookingInput references", () => {
  expectTypeOf<
    CreateRecurringBookingInput<JsonObject>["recurrence"]
  >().toEqualTypeOf<BookingRecurrence>();
});

it("rolls back a series when its first approval window closes during a later occurrence", async () => {
  let time = Date.parse(first) - 1;
  const adapter = memoryAdapter({ clock: { now: () => new Date(time) } });
  const { client, bookingTypeId } = await setup(adapter);
  await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
  const execute = adapter.execute.bind(adapter);
  vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
    if ("booking" in command && command.booking.seriesIndex === 1) time = Date.parse(first);
    return execute(command, options);
  });
  await expect(
    client.bookings.createRecurring({
      bookingTypeId,
      startsAt: first,
      recurrence,
    }),
  ).rejects.toMatchObject({ code: "MIN_NOTICE_VIOLATION" });
  expect((await client.bookings.list()).items).toEqual([]);
});
