import { expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { ListRescheduleAvailabilityInput } from "../src/index.ts";

const date = "2099-01-04";
const at = (time: string) => `${date}T${time}:00.000Z`;
const range = { from: at("10:00"), to: at("12:00") };

async function setup({
  capacity = 1,
  seats = 1,
  resourceIds = ["host"],
  assignmentStrategy = "collective",
}: {
  capacity?: number;
  seats?: number;
  resourceIds?: [string, ...string[]];
  assignmentStrategy?: "collective" | "round-robin";
} = {}) {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date("2099-01-01T00:00:00.000Z"));
  const client = createBooking({ adapter, clock: { now: clock } }).forTenant("default");
  const schedule = await client.schedules.create({
    name: "Shared hours",
    timeZone: "UTC",
    rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
      weekday,
      start: "00:00",
      end: "24:00",
    })),
  });
  for (const id of resourceIds) {
    await client.resources.create({ id, kind: "person", name: id, capacity });
  }
  const type = await client.bookingTypes.create({
    id: "visit",
    name: "Visit",
    durationMinutes: 60,
    slotIntervalMinutes: 30,
    assignmentStrategy,
    assignments: [
      { resourceId: resourceIds[0], scheduleId: schedule.id },
      ...resourceIds.slice(1).map((resourceId) => ({ resourceId, scheduleId: schedule.id })),
    ],
  });
  const booking = await client.bookings.create({
    bookingTypeId: type.id,
    startsAt: at("10:00"),
    seats,
  });
  const request = { bookingId: booking.id, range };
  clock.mockClear();
  return { adapter, client, clock, type, schedule, booking, request };
}

it("N6/D8 and C30–C31 list exactly the moves admitted with booked duration, current grid and buffers", async () => {
  const { client, booking, type, request, clock } = await setup();
  await client.bookings.create({ bookingTypeId: type.id, startsAt: at("12:00") });
  await client.bookingTypes.update({
    id: type.id,
    durationMinutes: 30,
    slotIntervalMinutes: 15,
    bufferAfterMinutes: 15,
  });
  clock.mockClear();
  const { slots, bookingVersion } = await client.availability.listForReschedule(request);
  expect(clock).toHaveBeenCalledTimes(1);
  expect(bookingVersion).toBe(booking.version);
  expect(slots.map((slot) => slot.startsAt)).toEqual(["10:00", "10:15", "10:30", "10:45"].map(at));
  expect(slots.map((slot) => slot.endsAt)).toEqual(["11:00", "11:15", "11:30", "11:45"].map(at));

  const rollback = new Error("discard trial");
  for (const slot of slots) {
    await expect(
      client.transaction(async (tx) => {
        const moved = await tx.bookings.reschedule(
          { id: booking.id, startsAt: slot.startsAt },
          { expectedVersion: bookingVersion },
        );
        expect(moved).toMatchObject({
          id: booking.id,
          startsAt: slot.startsAt,
          endsAt: slot.endsAt,
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }
  for (const time of ["11:00", "11:15", "11:30", "11:45"]) {
    await expect(
      client.bookings.reschedule({ id: booking.id, startsAt: at(time) }),
    ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
  }
});

it("preserves shared seats, admits self-overlap, and charges another booking through its exclusive end", async () => {
  const { client, booking, type, request } = await setup({ capacity: 3, seats: 2 });
  await client.bookings.create({ bookingTypeId: type.id, startsAt: at("11:00"), seats: 2 });
  const preview = await client.availability.listForReschedule(request);
  expect(preview.slots.map((slot) => slot.startsAt)).toEqual([at("10:00")]);
  const moved = await client.bookings.reschedule(
    { id: booking.id, startsAt: at("10:00") },
    { expectedVersion: preview.bookingVersion },
  );
  expect(moved.allocations[0]?.seats).toBe(2);
  await expect(
    client.bookings.reschedule(
      { id: booking.id, startsAt: at("10:00") },
      { expectedVersion: preview.bookingVersion },
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
});

it("intersects only the originally booked resources and fails if an original assignment disappears", async () => {
  const { client, type, schedule, request } = await setup({ resourceIds: ["z", "a"] });
  const existing = type.assignments.map(({ resourceId }) => ({
    resourceId,
    scheduleId: schedule.id,
  }));
  const added = await client.resources.create({ id: "new", kind: "person", name: "New host" });
  await client.schedules.create({
    resourceId: "new",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
  });
  await client.bookingTypes.update({
    id: type.id,
    assignments: [{ resourceId: added.id }, ...existing],
  });
  const preview = await client.availability.listForReschedule(request);
  expect(preview.slots.length).toBeGreaterThan(0);
  expect(preview.slots.every((slot) => slot.resourceIds.join(",") === "a,z")).toBe(true);
  await client.bookingTypes.update({ id: type.id, assignments: [existing[0]!] });
  await expect(client.availability.listForReschedule(request)).rejects.toMatchObject({
    details: { reason: "resource_mismatch" },
  });
});

it("keeps the round-robin award when another host is free and leaves rotation untouched", async () => {
  const { client, booking, type, request } = await setup({
    resourceIds: ["a", "b"],
    assignmentStrategy: "round-robin",
  });
  expect(booking.allocations[0]?.resourceId).toBe("a");
  await client.bookings.create({ bookingTypeId: type.id, startsAt: at("11:00"), resourceId: "a" });
  const preview = await client.availability.listForReschedule(request);
  expect(preview.slots).toEqual([
    { startsAt: at("10:00"), endsAt: at("11:00"), resourceIds: ["a"] },
  ]);
  const next = await client.bookings.create({ bookingTypeId: type.id, startsAt: at("13:00") });
  expect(next.allocations[0]?.resourceId).toBe("b");
});

it("validates tenant, lifecycle, IDs, date forms and transaction scope before offering a move", async () => {
  const { adapter, client, booking, request, clock, type } = await setup();
  await expect(
    client.forTenant("other").availability.listForReschedule(request),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    client.availability.listForReschedule({ ...request, bookingId: "missing" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    client.availability.listForReschedule({ ...request, bookingId: "" }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  for (const fields of [{}, { range, dates: { from: date, to: date, timeZone: "UTC" } }]) {
    await expect(
      client.availability.listForReschedule({
        bookingId: booking.id,
        ...fields,
      } as ListRescheduleAvailabilityInput),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  }
  for (const status of ["held", "pending", "cancelled", "expired", "rejected"] as const) {
    vi.spyOn(adapter.read.bookings, "get").mockResolvedValueOnce({ ...booking, status });
    await expect(client.availability.listForReschedule(request)).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "invalid_reschedule_status" },
    });
  }
  const conflicts = vi.spyOn(adapter.read.bookings, "findBlocking");
  for (const wrongScope of [{ id: "wrong" }, { tenantId: "other" }]) {
    vi.spyOn(adapter.read.bookings, "get").mockResolvedValueOnce({ ...booking, ...wrongScope });
    await expect(client.availability.listForReschedule(request)).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
    });
  }
  expect(conflicts).not.toHaveBeenCalled();
  clock.mockReturnValueOnce(new Date(booking.startsAt));
  await expect(client.availability.listForReschedule(request)).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
    details: { reason: "booking_started" },
  });
  await client.transaction(async (tx) => {
    await tx.bookingTypes.update({ id: type.id, minNoticeMinutes: 10_000 });
    expect(await tx.availability.listForReschedule(request)).toEqual({
      bookingVersion: booking.version,
      slots: [],
    });
  });
});

it("passes the source ID through every quota count and keeps sibling bookings in capped days", async () => {
  const { client, adapter, booking, type } = await setup();
  await client.bookings.cancel({ id: booking.id });
  await client.bookingTypes.update({ id: type.id, bookingLimits: { perDay: 1, perWeek: 2 } });
  const {
    bookings: [first, second],
  } = await client.bookings.createRecurring({
    bookingTypeId: type.id,
    startsAt: at("10:00"),
    recurrence: { frequency: "daily", count: 2, timeZone: "UTC" },
  });
  const counts = vi.spyOn(adapter.read.bookings, "countForLimits");
  const preview = await client.availability.listForReschedule({
    bookingId: first!.id,
    dates: { from: date, to: "2099-01-05", timeZone: "UTC" },
  });
  expect(preview.slots.map((slot) => slot.startsAt)).toContain(first!.startsAt);
  expect(preview.slots.every((slot) => slot.endsAt <= "2099-01-05T00:00:00.000Z")).toBe(true);
  expect(second!.startsAt).toBe("2099-01-05T10:00:00.000Z");
  expect(counts.mock.calls.every(([input]) => input.excludeBookingId === first!.id)).toBe(true);
});

it("uses the extra bounded row only for the moving allocation", async () => {
  const { client, adapter, booking, request } = await setup();
  const read = vi.spyOn(adapter.read.bookings, "findBlocking");
  const other = {
    resourceId: "host",
    bookingId: "other",
    startMs: Date.parse(at("11:40")),
    endMs: Date.parse(at("11:45")),
  };
  const unrelated = Array.from({ length: 100_000 }, () => other);
  read.mockResolvedValueOnce({ blocked: [...unrelated, { ...other, bookingId: booking.id }] });
  const preview = await client.availability.listForReschedule(request);
  expect(preview.slots.map((slot) => slot.startsAt)).toContain(at("10:00"));
  expect(read.mock.calls[0]?.[0].maxPerResource).toBe(100_001);
  for (const additional of [[other], [other, { ...other, bookingId: booking.id }]]) {
    read.mockResolvedValueOnce({ blocked: [...unrelated, ...additional] });
    await expect(client.availability.listForReschedule(request)).rejects.toMatchObject({
      details: { reason: "busy_ranges_too_large" },
    });
  }
});

it("keeps the viewer date separate from schedule zones and preserves skipped dates and DST day lengths", async () => {
  const { client, booking, clock } = await setup();
  clock.mockReturnValue(new Date("2098-01-01T00:00:00Z"));
  for (const [day, expected] of [
    ["2098-03-09", 46],
    ["2098-11-02", 50],
  ] as const) {
    const preview = await client.availability.listForReschedule({
      bookingId: booking.id,
      dates: { from: day, to: day, timeZone: "America/New_York" },
    });
    expect(preview.slots).toHaveLength(expected);
  }
  const skipped = await client.availability.listForReschedule({
    bookingId: booking.id,
    dates: { from: "2011-12-30", to: "2011-12-30", timeZone: "Pacific/Apia" },
  });
  expect(skipped).toEqual({ bookingVersion: booking.version, slots: [] });
});

it("assigns reschedule starts to the correct viewer date across a midnight rollback", async () => {
  const { client, booking, clock } = await setup();
  clock.mockReturnValue(new Date("2010-01-01T00:00:00Z"));
  const listStarts = async (day: string) => {
    const { slots } = await client.availability.listForReschedule({
      bookingId: booking.id,
      dates: { from: day, to: day, timeZone: "America/St_Johns" },
    });
    return slots.map((slot) => slot.startsAt);
  };

  expect((await listStarts("2010-11-06")).slice(-2)).toEqual([
    "2010-11-07T02:00:00.000Z",
    "2010-11-07T03:00:00.000Z",
  ]);
  expect((await listStarts("2010-11-07")).slice(0, 2)).toEqual([
    "2010-11-07T02:30:00.000Z",
    "2010-11-07T03:30:00.000Z",
  ]);
});

it("defers host policy to the mutation", async () => {
  const { client, adapter, booking, request } = await setup();
  const veto = new Error("approval required");
  const policy = vi.fn(() => {
    throw veto;
  });
  const guarded = createBooking({
    adapter,
    clock: { now: () => new Date("2099-01-01T00:00:00Z") },
    hooks: { before: { "booking.reschedule": policy } },
  }).forTenant("default");
  const preview = await guarded.availability.listForReschedule(request);
  expect(policy).not.toHaveBeenCalled();
  expect((await client.bookings.history({ id: booking.id })).events).toHaveLength(1);
  await expect(
    guarded.bookings.reschedule({ id: booking.id, startsAt: preview.slots[0]!.startsAt }),
  ).rejects.toBe(veto);
  expect(policy).toHaveBeenCalledOnce();
});

it("transfers onto a shared resource while preserving occupancy, duration and seats", async () => {
  const { client, booking, schedule, request } = await setup({ capacity: 3, seats: 2 });
  const destination = await client.bookingTypes.create({
    id: "inspection",
    name: "Inspection",
    durationMinutes: 30,
    assignments: [{ resourceId: "host", scheduleId: schedule.id }],
  });
  const destinationBookingTypeId = destination.id;
  const preview = await client.availability.listForReschedule({
    ...request,
    destinationBookingTypeId,
  });
  expect(preview.slots[0]).toEqual({
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    resourceIds: ["host"],
  });
  const input = { id: booking.id, startsAt: booking.startsAt, destinationBookingTypeId };
  const options = { expectedVersion: preview.bookingVersion };
  await expect(client.forTenant("other").bookings.reschedule(input, options)).rejects.toMatchObject(
    {
      code: "NOT_FOUND",
    },
  );
  await expect(client.bookings.reschedule(input, options)).resolves.toMatchObject({
    id: booking.id,
    bookingTypeId: destination.id,
    endsAt: booking.endsAt,
    allocations: [{ resourceId: "host", seats: 2 }],
  });
  await expect(client.bookings.reschedule(input, options)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
  await expect(
    client.bookings.create({
      bookingTypeId: destination.id,
      startsAt: booking.startsAt,
      seats: 2,
    }),
  ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
});
