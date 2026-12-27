import * as fc from "fast-check";
import { projectSeats } from "../src/internal/capacity.ts";
import { assertProperty } from "./helpers/property-config.ts";
import { it, expect } from "vite-plus/test";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";

const at = (hhmm: string) => "2027-01-11T" + hhmm + ":00.000Z";
const range = { from: at("09:00"), to: at("12:00") };
const query = { bookingTypeId: "joint", range, includeRemainingSeats: true };
const start = { bookingTypeId: "joint", startsAt: range.from };
const busy = { externalBusy: { a: [{ startsAt: at("09:15"), endsAt: at("09:30") }], b: [] } };
async function setup() {
  let now = Date.parse("2027-01-10T07:00:00Z");
  const clock = { now: () => new Date(now) };
  const adapter = memoryAdapter({ clock });
  const client = createBooking({ clock, adapter }).forTenant("tenant");
  for (const id of ["a", "b"]) {
    await client.resources.create({ id, name: id, kind: "room", capacity: id === "a" ? 5 : 3 });
    await client.schedules.create({
      resourceId: id,
      name: id,
      timeZone: "UTC",
      isDefault: true,
      rules: [{ weekday: 1, start: "09:00", end: "12:00" }],
    });
  }
  for (const id of ["joint", "pool", "single"]) {
    await client.bookingTypes.create({
      id,
      name: id,
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      assignmentStrategy: id === "pool" ? "round-robin" : "collective",
      assignments:
        id === "single" ? [{ resourceId: "a" }] : [{ resourceId: "a" }, { resourceId: "b" }],
    });
  }
  return {
    client,
    adapter,
    staff: client.staff(),
    advance: (minutes: number) => {
      now += minutes * 60000;
    },
  };
}
it("applies host busy periods to reads, holds, creates, moves and every series occurrence", async () => {
  const { client, staff } = await setup();
  expect((await staff.availability.list(query, busy)).slots[0]?.startsAt).toBe(at("09:30"));
  expect(
    (await staff.availability.list({ ...query, bookingTypeId: "pool" }, busy)).slots[0],
  ).toMatchObject({ resourceIds: ["b"], remainingSeats: 3 });
  expect(await staff.availability.check(start, busy)).toMatchObject({ available: false });
  await expect(staff.bookings.hold({ ...start, ttlMinutes: 5 }, busy)).rejects.toMatchObject({
    code: "SLOT_UNAVAILABLE",
  });
  await expect(staff.bookings.create(start, busy)).rejects.toMatchObject({
    code: "SLOT_UNAVAILABLE",
  });
  await expect(
    staff.bookings.createRecurring(
      { ...start, recurrence: { frequency: "weekly", count: 2, timeZone: "UTC" } },
      {
        externalBusy: {
          a: [],
          b: [{ startsAt: "2027-01-18T09:00:00Z", endsAt: "2027-01-18T10:00:00Z" }],
        },
      },
    ),
  ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
  expect((await client.bookings.list()).items).toHaveLength(0);
  const b = await staff.bookings.create({ ...start, startsAt: at("09:30") }, busy);
  const moves = await staff.availability.listForReschedule(
    { bookingId: b.id, range, includeRemainingSeats: true },
    busy,
  );
  expect(moves.slots[0]).toMatchObject({ startsAt: at("09:30"), remainingSeats: 3 });
  await expect(
    staff.bookings.reschedule({ id: b.id, startsAt: start.startsAt }, busy),
  ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
  await expect(staff.availability.list(query, { externalBusy: { a: [] } })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
  await expect(
    staff.availability.list(query, {
      externalBusy: { a: [{ startsAt: range.to, endsAt: range.from }], b: [] },
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});
it("projects peak buffered occupancy, adjacent intervals, active holds and pool maxima", async () => {
  const { client, staff, advance } = await setup();
  const single = { ...start, bookingTypeId: "single" };
  await client.bookings.create({ ...single, seats: 2 });
  await client.bookings.hold({ ...single, startsAt: at("09:30"), seats: 4, ttlMinutes: 5 });
  expect(
    (await client.availability.list({ ...query, bookingTypeId: "pool" })).slots
      .slice(0, 3)
      .map((s) => s.remainingSeats),
  ).toEqual([3, 3, 5]);
  expect(
    (await staff.availability.list(query, { draft: { bufferAfterMinutes: 15 } })).slots
      .slice(0, 3)
      .map((s) => s.remainingSeats),
  ).toEqual([1, 1, 3]);
  advance(5);
  expect(
    (await staff.availability.list(query, { draft: { durationMinutes: 60 } })).slots[0]
      ?.remainingSeats,
  ).toBe(3);
  expect(
    (await client.availability.list({ bookingTypeId: "joint", range })).slots[0],
  ).not.toHaveProperty("remainingSeats");
});
it("matches a minute-by-minute occupancy count for overlapping and adjacent buffered slots", () => {
  const minute = 60_000;
  const small = fc.integer({ min: 0, max: 8 });
  const length = fc.integer({ min: 1, max: 20 });
  const allocation = fc.record({
    start: fc.integer({ min: -12, max: 40 }),
    duration: length,
    seats: fc.integer({ min: 1, max: 4 }),
  });
  assertProperty(
    fc.property(
      fc.array(allocation, { maxLength: 20 }),
      small,
      small,
      length,
      (rows, before, after, duration) => {
        const ranges = rows.map(({ start, duration, seats }) => ({
          startMs: start * minute,
          endMs: (start + duration) * minute,
          seats,
        }));
        const starts = [0, 1, 3, 7, 10, 16, 23, 37, 64];
        const slots: { startsAt: string; endsAt: string; remainingSeats?: number }[] = starts.map(
          (t) => ({
            startsAt: new Date(t * minute).toISOString(),
            endsAt: new Date((t + duration) * minute).toISOString(),
          }),
        );
        projectSeats(slots, ranges, 100, {
          bufferBeforeMinutes: before,
          bufferAfterMinutes: after,
        });
        const expected = starts.map((t) => {
          let peak = 0;
          for (let m = t - before; m < t + duration + after; m++) {
            let occupied = 0;
            for (const row of rows)
              if (row.start <= m && m < row.start + row.duration) occupied += row.seats;
            peak = Math.max(peak, occupied);
          }
          return 100 - peak;
        });
        expect(slots.map((slot) => slot.remainingSeats)).toEqual(expected);
      },
    ),
  );
});
it("simulates limits and grid changes without persisting or permitting draft writes", async () => {
  const { client, staff } = await setup();
  const current = await client.bookingTypes.update({ id: "joint", bookingLimits: { perDay: 1 } });
  await client.bookings.create(start);
  expect((await staff.availability.list(query)).slots).toHaveLength(0);
  const options = { draft: { bookingLimits: null, slotIntervalMinutes: 60, durationMinutes: 45 } };
  const slots = (await staff.availability.list(query, options)).slots;
  expect(slots.map((s) => s.startsAt)).toEqual([at("09:00"), at("10:00"), at("11:00")]);
  expect(await client.bookingTypes.get({ id: "joint" })).toEqual(current);
  await expect(
    staff.bookings.create(start, { ...options, placement: "scheduled" }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});
it("scopes active claims and never reports a pending transaction as committed", async () => {
  const { client, advance } = await setup();
  const key = { idempotencyKey: "lost" };
  const lookup = { ...key, operation: "create" } as const;
  const b = await client.bookings.create({ ...start, ...key });
  expect(await client.bookings.reconcile(lookup)).toEqual({ status: "committed", bookingId: b.id });
  expect(await client.forTenant("other").bookings.reconcile(lookup)).toEqual({ status: "unknown" });
  expect(await client.bookings.reconcile({ ...lookup, operation: "hold" })).toEqual({
    status: "unknown",
  });
  await expect(client.transaction((tx) => tx.bookings.reconcile(lookup))).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
  advance(1440);
  expect(await client.bookings.reconcile(lookup)).toEqual({ status: "unknown" });
});
it("looks up every series member in occurrence order without writing", async () => {
  const { client } = await setup();
  const series = await client.bookings.createRecurring({
    ...start,
    idempotencyKey: "meet",
    recurrence: { frequency: "weekly", count: 2, timeZone: "UTC" },
  });
  const claim = await client.bookings.reconcile({
    operation: "createRecurring",
    idempotencyKey: "meet",
  });
  expect(claim).toEqual({
    status: "committed",
    bookingId: series.seriesId,
    seriesBookingIds: series.bookings.map((b) => b.id),
  });
  expect((await client.bookings.list()).items).toHaveLength(2);
});

it("binds pages to a resource set before pagination and preserves whole allocations", async () => {
  const { client } = await setup();
  await client.bookings.create({ ...start, bookingTypeId: "single" });
  const first = await client.bookings.create({ ...start, startsAt: at("10:00") });
  const last = await client.bookings.create({ ...start, startsAt: at("11:00") });
  const page = await client.bookings.list({ resourceIds: ["b", "missing", "b"], range, limit: 1 });
  expect(page.items).toEqual([first]);
  expect(page.nextCursor).toBeTruthy();
  const cursor = page.nextCursor!;
  const next = await client.bookings.list({ resourceIds: ["missing", "b"], range, cursor });
  expect(next.items).toEqual([last]);
  await expect(client.bookings.list({ resourceIds: ["a"], range, cursor })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
  await expect(client.bookings.list({ resourceIds: [] })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
  await expect(client.bookings.list({ resourceIds: Array(101).fill("a") })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
});

it("guards editor revisions even for archives or overrides", async () => {
  const { client } = await setup();
  const [schedule] = (await client.schedules.list({ resourceId: "a" })).items;
  const stale = { expectedVersion: schedule!.version };
  const id = schedule!.id;
  await client.schedules.update({ id, name: "new" }, stale);
  await expect(
    client.schedules.setOverrides(
      { id, overrides: [{ date: "2027-01-11", intervals: [] }] },
      stale,
    ),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(
    client.schedules.removeOverrides({ id, dates: ["2027-01-11"] }, stale),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(client.schedules.delete({ id }, stale)).rejects.toMatchObject({
    code: "VERSION_CONFLICT",
  });
  await expect(
    client.resources.archive({ id: "a" }, { expectedVersion: 99 }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(
    client.resources.update({ id: "a", name: "old" }, { expectedVersion: 0 }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(
    client.bookingTypes.archive({ id: "joint" }, { expectedVersion: 99 }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
});

it("detaches tenant and filters before hashing a set of resources", async () => {
  const { client, adapter } = await setup();
  const b = await client.bookings.create(start);
  const input = {
    tenantId: "tenant",
    resourceIds: ["a", "b"],
    range: { startsAt: range.from, endsAt: range.to },
    limit: 1,
  };
  const result = adapter.read.bookings.list(input);
  input.tenantId = "other";
  input.range.startsAt = range.to;
  input.resourceIds.length = 0;
  expect((await result).items).toEqual([b]);
});
it("rejects a missing snapshot when the caller explicitly supplied a busy source", async () => {
  const { client, staff } = await setup();
  const missing = { externalBusy: undefined } as unknown as typeof busy;
  await expect(staff.bookings.create(start, missing)).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
  expect((await client.bookings.list()).items).toEqual([]);
});
it("rejects mismatched adapter claims before reporting a successful recovery", async () => {
  const { client, adapter } = await setup();
  const key = "claim";
  await client.bookings.create({ ...start, idempotencyKey: key });
  const original = await adapter.read.idempotency.find({
    tenantId: "tenant",
    scope: "bookings.create",
    key,
  });
  expect(original).toBeTruthy();
  for (const changed of [
    { scope: "bookings.hold" },
    { key: "different" },
    { bookingId: "" },
    { blockId: "other" },
  ]) {
    const broken = createBooking({
      adapter: {
        ...adapter,
        read: {
          ...adapter.read,
          idempotency: { find: async () => ({ ...original!, ...changed }) },
        },
      },
    }).forTenant("tenant");
    await expect(
      broken.bookings.reconcile({ operation: "create", idempotencyKey: key }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    await expect(broken.bookings.create({ ...start, idempotencyKey: key })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
    });
  }
});
it("refuses a resource filter unless the adapter explicitly implements it", async () => {
  const { adapter } = await setup();
  const legacy = createBooking({
    adapter: {
      ...adapter,
      capabilities: { ...adapter.capabilities, multiResourceList: "yes" as unknown as true },
    },
  }).forTenant("tenant");
  await expect(legacy.bookings.list({ resourceIds: ["a"] })).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
  });
});
it("keeps busy snapshots private and immutable across asynchronous hooks and retries", async () => {
  const { adapter } = await setup();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2027-01-10T07:00:00Z") },
    hooks: {
      before: {
        "booking.create": (_request, context) => {
          expect(context).not.toHaveProperty("externalBusy");
        },
      },
    },
  })
    .forTenant("tenant")
    .staff();
  const spans = [{ startsAt: new Date(at("09:10")), endsAt: new Date(at("09:15")) }];
  const pending = client.bookings.create(start, { externalBusy: { a: spans, b: [] } });
  spans[0]!.startsAt.setTime(Date.parse(at("10:00")));
  spans[0]!.endsAt.setTime(Date.parse(at("11:00")));
  spans.length = 0;
  await expect(pending).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
  const request = { ...start, idempotencyKey: "already" };
  const created = await client.bookings.create(request, { externalBusy: { a: [], b: [] } });
  expect(await client.bookings.create(request, busy)).toEqual(created);
  expect((await client.bookings.history({ id: created.id })).events).toHaveLength(1);
});
