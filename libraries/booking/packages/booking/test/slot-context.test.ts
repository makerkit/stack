import { BookingError } from "@makerkit/booking-core";
import type { Booking } from "@makerkit/booking-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { createServiceContext } from "../src/internal/context.ts";
import { readSlotBlockedRanges, resolveSlotContext } from "../src/internal/slot-context.ts";
import { memoryAdapter } from "../src/memory.ts";

const now = "2026-11-17T00:00:00.000Z";
const from = "2026-11-20T09:00:00.000Z";
const to = "2026-11-20T10:00:00.000Z";

async function setup() {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(now));
  const context = createServiceContext({ adapter, clock: { now: clock } });
  const client = createBooking({ adapter, clock: { now: clock } }).forTenant("default");
  await client.resources.create({ id: "r", kind: "person", name: "Host" });
  const schedule = await client.schedules.create({
    resourceId: "r",
    isDefault: true,
    name: "Personal hours",
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "10:00" }],
    overrides: [{ date: "2026-11-20", intervals: [{ start: "08:00", end: "12:00" }] }],
  });
  const shared = await client.schedules.create({ name: "Shared", timeZone: "UTC", rules: [] });
  const bookingType = await client.bookingTypes.create({
    id: "bt",
    name: "Visit",
    durationMinutes: 30,
    bufferBeforeMinutes: 10,
    bufferAfterMinutes: 20,
    assignments: [{ resourceId: "r" }],
  });
  clock.mockClear();
  return { adapter, context, client, clock, schedule, shared, bookingType };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function storeBooking(
  fixture: Fixture,
  id: string,
  startsAt: string,
  endsAt: string,
  blockedStartsAt = startsAt,
  blockedEndsAt = endsAt,
  tenantId = "default",
) {
  const booking: Booking = {
    id,
    tenantId,
    bookingTypeId: "bt",
    startsAt,
    endsAt,
    status: "confirmed",
    allocations: [{ resourceId: "r", startsAt, endsAt, blockedStartsAt, blockedEndsAt }],
    attendees: [],
    metadata: {},
    version: 1,
    cancellation: null,
    createdAt: now,
    updatedAt: now,
  };
  const result = await fixture.adapter.execute({
    type: "booking.create",
    tenantId,
    booking,
    event: {
      id: `evt-${id}`,
      tenantId,
      bookingId: id,
      type: "created",
      at: now,
      payload: { v: 1 },
    },
    idempotency: null,
  });
  expect(result.ok).toBe(true);
}

afterEach(() => vi.restoreAllMocks());

describe("US011 scoped engine context (ADR-0013/0017, R5)", () => {
  it("inherits the default schedule with complete overrides and does not read the clock", async () => {
    const { context, schedule, bookingType, clock } = await setup();
    const result = await resolveSlotContext(context, "default", { bookingTypeId: "bt" });
    expect(result.bookingType).toEqual(bookingType);
    expect(result.resources).toEqual([{ resourceId: "r", resourceVersion: 2, schedule }]);
    expect(clock).not.toHaveBeenCalled();
  });

  it("uses the explicit assignment schedule ahead of the default and accepts shared hours", async () => {
    const { context, client, shared } = await setup();
    await client.bookingTypes.update({
      id: "bt",
      assignments: [{ resourceId: "r", scheduleId: shared.id }],
    });
    expect(
      await resolveSlotContext(context, "default", { bookingTypeId: "bt", resourceId: "r" }),
    ).toMatchObject({ resources: [{ resourceId: "r", schedule: shared }] });
  });

  it("rejects resource selection that differs from the single assignment", async () => {
    const { context, adapter } = await setup();
    const resources = vi.spyOn(adapter.read.resources, "get");
    await expect(
      resolveSlotContext(context, "default", { bookingTypeId: "bt", resourceId: "other" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "resource_mismatch", value: "string", path: ["resourceId"] },
    });
    expect(resources).not.toHaveBeenCalled();
  });

  it.each(["type", "resource"])("rejects archived %s (edge 12)", async (entity) => {
    const { context, client } = await setup();
    if (entity === "type") {
      await client.bookingTypes.archive({ id: "bt" });
    } else {
      await client.resources.archive({ id: "r" });
    }
    await expect(
      resolveSlotContext(context, "default", { bookingTypeId: "bt" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: {
        reason: "entity_archived",
        path: [entity === "type" ? "bookingTypeId" : "resourceId"],
      },
    });
  });

  it.each([
    { assignments: [] },
    {
      assignments: Array.from({ length: 33 }, (_, index) => ({
        resourceId: String(index),
        scheduleId: null,
      })),
    },
    {
      assignments: [
        { resourceId: "r", scheduleId: null },
        { resourceId: "r", scheduleId: null },
      ],
    },
  ])("rejects invalid stored assignment cardinality %j", async ({ assignments }) => {
    const { context, adapter, bookingType } = await setup();
    vi.spyOn(adapter.read.bookingTypes, "get").mockResolvedValue({ ...bookingType, assignments });
    await expect(
      resolveSlotContext(context, "default", { bookingTypeId: "bt" }),
    ).rejects.toMatchObject({
      details: { reason: "invalid_assignment_count", path: ["assignments"] },
    });
  });

  it("requires an effective schedule for a type stored before schedule_required existed", async () => {
    const { context, adapter } = await setup();
    // The service now refuses to clear a default that an active type depends on, so read
    // the state that earlier installs may still hold.
    const read = adapter.read.resources.get.bind(adapter.read.resources);
    vi.spyOn(adapter.read.resources, "get").mockImplementation(async (input, options) => {
      const resource = await read(input, options);
      return resource === null ? null : { ...resource, defaultScheduleId: null };
    });
    await expect(
      resolveSlotContext(context, "default", { bookingTypeId: "bt" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "schedule_required", path: ["assignments", 0, "scheduleId"] },
    });
  });

  it.each(["assignment", "default"])(
    "rejects another resource's personal %s schedule (edge 9)",
    async (source) => {
      const { context, adapter, schedule, bookingType } = await setup();
      vi.spyOn(adapter.read.schedules, "get").mockResolvedValue({
        ...schedule,
        resourceId: "other",
      });
      if (source === "assignment") {
        vi.spyOn(adapter.read.bookingTypes, "get").mockResolvedValue({
          ...bookingType,
          assignments: [{ resourceId: "r", scheduleId: schedule.id }],
        });
      }
      await expect(
        resolveSlotContext(context, "default", { bookingTypeId: "bt" }),
      ).rejects.toMatchObject({
        details: { reason: "schedule_resource_mismatch", path: ["assignments", 0, "scheduleId"] },
      });
    },
  );

  it.each(["bookingTypes", "resources", "schedules"] as const)(
    "reports missing %s as NOT_FOUND",
    async (entity) => {
      const { context, adapter } = await setup();
      vi.spyOn(adapter.read[entity], "get").mockResolvedValue(null);
      await expect(
        resolveSlotContext(context, "default", { bookingTypeId: "bt" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    },
  );

  it("does not resolve another tenant's records", async () => {
    const { context } = await setup();
    await expect(
      resolveSlotContext(context, "other", { bookingTypeId: "bt" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("forwards the same transaction to all reads and observes uncommitted configuration", async () => {
    const { context, adapter, client, shared } = await setup();
    const spies = [
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter.read.bookings, "findBlocking"),
    ];
    await adapter.transaction!(async (transaction) => {
      const options = { transaction };
      await client.resources.update({ id: "r", defaultScheduleId: shared.id }, options);
      for (const spy of spies) spy.mockClear();
      const resolved = await resolveSlotContext(
        context,
        "default",
        { bookingTypeId: "bt" },
        options,
      );
      expect(resolved.resources).toEqual([
        { resourceId: "r", resourceVersion: 3, schedule: shared },
      ]);
      await readSlotBlockedRanges(context, "default", resolved, { startsAt: from }, options);
      for (const spy of spies) {
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]![0]).toMatchObject({ tenantId: "default" });
        expect(spy.mock.calls[0]![1]).toEqual(options);
      }
    });
  });

  it("preserves branded infrastructure failures", async () => {
    const { context, adapter } = await setup();
    const error = new BookingError("SCHEMA_OUTDATED", "Upgrade required");
    vi.spyOn(adapter.read.bookingTypes, "get").mockRejectedValue(error);
    await expect(resolveSlotContext(context, "default", { bookingTypeId: "bt" })).rejects.toBe(
      error,
    );
  });
});

describe("US011 stored blocked ranges (ADR-0006, I3/I6, C29–C31)", () => {
  it("queries complete buffered list bounds and retains historical ranges outside schedule hours", async () => {
    const fixture = await setup();
    // Booked time is outside the query; its historical buffer overlaps the query's leading buffer.
    await storeBooking(
      fixture,
      "before",
      "2026-11-20T08:00:00.000Z",
      "2026-11-20T08:30:00.000Z",
      "2026-11-20T07:00:00.000Z",
      "2026-11-20T08:55:00.000Z",
    );
    await storeBooking(fixture, "after", "2026-11-20T10:45:00.000Z", "2026-11-20T11:00:00.000Z");
    const resolved = await resolveSlotContext(fixture.context, "default", { bookingTypeId: "bt" });
    const find = vi.spyOn(fixture.adapter.read.bookings, "findBlocking");
    const result = await readSlotBlockedRanges(fixture.context, "default", resolved, {
      range: { from, to },
    });
    expect(find).toHaveBeenCalledWith(
      {
        tenantId: "default",
        maxPerResource: 100_000,
        resourceIds: ["r"],
        range: {
          startMs: Date.parse("2026-11-20T08:50:00.000Z"),
          endMs: Date.parse("2026-11-20T10:50:00.000Z"),
        },
      },
      undefined,
    );
    expect(result.get("r")!).toEqual([
      {
        resourceId: "r",
        bookingId: "before",
        startMs: Date.parse("2026-11-20T07:00:00.000Z"),
        endMs: Date.parse("2026-11-20T08:55:00.000Z"),
      },
      {
        resourceId: "r",
        bookingId: "after",
        startMs: Date.parse("2026-11-20T10:45:00.000Z"),
        endMs: Date.parse("2026-11-20T11:00:00.000Z"),
      },
    ]);
  });

  it("uses exact candidate bounds and excludes only the specified booking (D8)", async () => {
    const fixture = await setup();
    await storeBooking(fixture, "self", from, "2026-11-20T09:15:00.000Z");
    await storeBooking(fixture, "other", "2026-11-20T09:20:00.000Z", "2026-11-20T09:30:00.000Z");
    await storeBooking(fixture, "touching", "2026-11-20T09:50:00.000Z", to);
    const resolved = await resolveSlotContext(fixture.context, "default", { bookingTypeId: "bt" });
    const find = vi.spyOn(fixture.adapter.read.bookings, "findBlocking");
    const result = await readSlotBlockedRanges(fixture.context, "default", resolved, {
      startsAt: "2026-11-20T10:00:00+01:00",
      excludeBookingId: "self",
    });
    expect(find.mock.calls[0]![0].maxPerResource).toBe(100_001);
    expect(find.mock.calls[0]![0].range).toEqual({
      startMs: Date.parse("2026-11-20T08:50:00.000Z"),
      endMs: Date.parse("2026-11-20T09:50:00.000Z"),
    });
    expect(result.get("r")!.map((range) => range.bookingId)).toEqual(["other"]);
    const all = await readSlotBlockedRanges(fixture.context, "default", resolved, {
      startsAt: new Date(from),
    });
    expect(all.get("r")!.map((range) => range.bookingId)).toEqual(["self", "other"]);
    const absent = await readSlotBlockedRanges(fixture.context, "default", resolved, {
      startsAt: from,
      excludeBookingId: "absent",
    });
    expect(absent).toEqual(all);
  });

  it("isolates same-ID resources and bookings in different tenants", async () => {
    const fixture = await setup();
    const other = fixture.client.forTenant("other");
    await other.resources.create({ id: "r", kind: "person", name: "Other" });
    await other.schedules.create({
      resourceId: "r",
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [],
    });
    await other.bookingTypes.create({
      id: "bt",
      name: "Other",
      durationMinutes: 30,
      assignments: [{ resourceId: "r" }],
    });
    await storeBooking(fixture, "foreign", from, to, from, to, "other");
    const resolved = await resolveSlotContext(fixture.context, "default", { bookingTypeId: "bt" });
    expect(
      await readSlotBlockedRanges(fixture.context, "default", resolved, { startsAt: from }),
    ).toEqual(new Map());
  });

  it.each([
    { startsAt: "bad" },
    { range: { from: to, to: from } },
    { range: { from, to: from } },
    { startsAt: "0001-01-01T00:00:00.000Z" },
    { startsAt: "9999-12-31T23:59:59.999Z" },
    { startsAt: from, excludeBookingId: "" },
  ])("rejects invalid windows before reading conflicts %j", async (input) => {
    const fixture = await setup();
    const resolved = await resolveSlotContext(fixture.context, "default", { bookingTypeId: "bt" });
    const find = vi.spyOn(fixture.adapter.read.bookings, "findBlocking");
    await expect(
      readSlotBlockedRanges(fixture.context, "default", resolved, input),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: expect.any(String), value: expect.any(String), path: expect.any(Array) },
    });
    expect(find).not.toHaveBeenCalled();
  });
});
