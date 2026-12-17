import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { createServiceContext } from "../src/internal/context.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { RescheduleBookingInput } from "../src/namespaces/bookings.ts";
import { createBookingReschedule } from "../src/services/bookings/reschedule.ts";

const tenantId = "tenant-a";
const now = "2026-11-17T00:00:00.000Z";
const originalStart = "2026-11-20T09:00:00.000Z";
const destination = "2026-11-20T09:15:00.000Z";

async function setup() {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(now));
  let sequence = 0;
  const config = {
    adapter,
    clock: { now: clock },
    generateId: (prefix: string) => `${prefix}_${++sequence}`,
  };
  const context = createServiceContext(config);
  const client = createBooking(config).forTenant(tenantId);
  await client.resources.create({ id: "resource", name: "Host", kind: "person" });
  await client.schedules.create({
    resourceId: "resource",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "12:00" }],
  });
  await client.bookingTypes.create({
    id: "type",
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 15,
    assignments: [{ resourceId: "resource" }],
  });
  const booking = await client.bookings.create({
    bookingTypeId: "type",
    startsAt: originalStart,
    attendees: [{ name: "Guest", email: "guest@example.com", metadata: { guest: true } }],
    metadata: { purpose: "Visit" },
  });
  const reschedule = createBookingReschedule(context, tenantId);
  const history = () => adapter.read.events.list({ tenantId, bookingId: booking.id });
  const stored = () => adapter.read.bookings.get({ tenantId, id: booking.id });
  clock.mockClear();
  return { adapter, client, context, clock, booking, reschedule, history, stored };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("US018 reschedule in place (ADR-0006/0010/0013; D8/N6, I2/I8)", () => {
  it("allows 15-minute self-overlap, keeps identity and data, and snapshots current buffers", async () => {
    const { client, adapter, clock, booking, reschedule, history } = await setup();
    await client.bookingTypes.update({
      id: "type",
      bufferBeforeMinutes: 10,
      bufferAfterMinutes: 20,
    });
    clock.mockClear();
    const execute = vi.spyOn(adapter, "execute");
    const moved = await reschedule({ id: booking.id, startsAt: destination });
    expect(clock).toHaveBeenCalledTimes(1);
    expect(moved).toEqual({
      ...booking,
      startsAt: destination,
      endsAt: "2026-11-20T09:45:00.000Z",
      version: 2,
      updatedAt: "2026-11-17T00:00:00.001Z",
      allocations: [
        {
          resourceId: "resource",
          startsAt: destination,
          endsAt: "2026-11-20T09:45:00.000Z",
          blockedStartsAt: "2026-11-20T09:05:00.000Z",
          blockedEndsAt: "2026-11-20T10:05:00.000Z",
        },
      ],
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      type: "booking.reschedule",
      tenantId,
      bookingId: booking.id,
      expectedVersion: 1,
      idempotency: null,
    });
    expect((await history()).events).toEqual([
      expect.objectContaining({ type: "created" }),
      expect.objectContaining({
        type: "rescheduled",
        at: "2026-11-17T00:00:00.001Z",
        payload: {
          v: 1,
          from: { startsAt: originalStart, endsAt: booking.endsAt },
          to: { startsAt: destination, endsAt: moved.endsAt },
        },
      }),
    ]);
  });

  it("rejects another booking's stored buffer without changing booking, events or claim", async () => {
    const { client, adapter, booking, reschedule, history, stored } = await setup();
    await client.bookingTypes.update({ id: "type", bufferBeforeMinutes: 15 });
    await client.bookings.create({ bookingTypeId: "type", startsAt: "2026-11-20T10:00:00Z" });
    await client.bookingTypes.update({ id: "type", bufferBeforeMinutes: 0 });
    const execute = vi.spyOn(adapter, "execute");
    const beforeHistory = await history();
    await expect(
      reschedule({
        id: booking.id,
        startsAt: "2026-11-20T09:30:00Z",
        idempotencyKey: "conflict",
      }),
    ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
    expect(execute).not.toHaveBeenCalled();
    expect(await stored()).toEqual(booking);
    expect(await history()).toEqual(beforeHistory);
    expect(
      await adapter.read.idempotency.find({
        tenantId,
        scope: "bookings.reschedule",
        key: "conflict",
      }),
    ).toBeNull();
  });

  it("rolls back an atomic destination conflict after the preflight read", async () => {
    const { client, adapter, booking, reschedule, stored, history } = await setup();
    const read = adapter.read.bookings.findBlocking.bind(adapter.read.bookings);
    vi.spyOn(adapter.read.bookings, "findBlocking").mockImplementationOnce(
      async (input, options) => {
        const result = await read(input, options);
        await client.bookings.create({ bookingTypeId: "type", startsAt: "2026-11-20T10:00:00Z" });
        return result;
      },
    );
    await expect(
      reschedule({ id: booking.id, startsAt: "2026-11-20T10:00:00Z", idempotencyKey: "race" }),
    ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
    expect(await stored()).toEqual(booking);
    expect((await history()).events).toHaveLength(1);
    expect(
      await adapter.read.idempotency.find({ tenantId, scope: "bookings.reschedule", key: "race" }),
    ).toBeNull();
  });

  it("replays normalized instants before stale version, archive and started checks; hashes explicit versions", async () => {
    const { client, adapter, booking, reschedule, clock, history } = await setup();
    const request = { id: booking.id, startsAt: destination, idempotencyKey: "move" };
    await reschedule(request, { expectedVersion: 1 });
    const current = await reschedule({ id: booking.id, startsAt: "2026-11-20T10:00:00Z" });
    await client.bookingTypes.archive({ id: "type" });
    clock.mockReturnValue(new Date("2026-11-21T00:00:00Z"));
    const execute = vi.spyOn(adapter, "execute");
    expect(
      await reschedule(
        { ...request, startsAt: "2026-11-20T10:15:00+01:00" },
        { expectedVersion: 1 },
      ),
    ).toEqual(current);
    await expect(reschedule(request)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    await expect(
      reschedule({ ...request, startsAt: originalStart }, { expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect(execute).not.toHaveBeenCalled();
    expect((await history()).events).toHaveLength(3);
  });

  it("rechecks a twin claim when its commit makes the loaded version stale", async () => {
    const { adapter, booking, reschedule, history } = await setup();
    const request = { id: booking.id, startsAt: destination, idempotencyKey: "twin" };
    const find = adapter.read.idempotency.find.bind(adapter.read.idempotency);
    vi.spyOn(adapter.read.idempotency, "find").mockImplementationOnce(async () => {
      await reschedule(request, { expectedVersion: 1 });
      return null;
    });
    expect(await reschedule(request, { expectedVersion: 1 })).toMatchObject({ version: 2 });
    expect(await find({ tenantId, scope: "bookings.reschedule", key: "twin" })).not.toBeNull();
    expect((await history()).events).toHaveLength(2);
  });

  it("lets concurrent identical requests replay the single committed move", async () => {
    const { booking, reschedule, history } = await setup();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        reschedule(
          { id: booking.id, startsAt: destination, idempotencyKey: "concurrent" },
          { expectedVersion: 1 },
        ),
      ),
    );
    for (const result of results) expect(result).toMatchObject({ id: booking.id, version: 2 });
    expect((await history()).events).toHaveLength(2);
  });

  it.each([
    ["2026-11-20T09:01:00Z", "OUTSIDE_AVAILABILITY"],
    ["2026-11-16T09:00:00Z", "MIN_NOTICE_VIOLATION"],
    ["2027-11-19T09:00:00Z", "OUTSIDE_BOOKING_WINDOW"],
  ])("validates destination %s with current engine rules", async (startsAt, code) => {
    const { booking, reschedule, stored, history } = await setup();
    await expect(reschedule({ id: booking.id, startsAt })).rejects.toMatchObject({ code });
    expect(await stored()).toEqual(booking);
    expect((await history()).events).toHaveLength(1);
  });

  it.each([45, 15])(
    "keeps the booked 30 minutes after the type duration changes to %s",
    async (durationMinutes) => {
      const { client, booking, reschedule, history } = await setup();
      await client.bookingTypes.update({ id: "type", durationMinutes, bufferAfterMinutes: 20 });

      const moved = await reschedule({ id: booking.id, startsAt: "2026-11-20T10:00:00Z" });

      expect(moved).toMatchObject({
        id: booking.id,
        version: 2,
        startsAt: "2026-11-20T10:00:00.000Z",
        endsAt: "2026-11-20T10:30:00.000Z",
      });
      // Buffers are still the current ones, snapshotted around the kept duration.
      expect(moved.allocations[0]).toMatchObject({
        endsAt: "2026-11-20T10:30:00.000Z",
        blockedEndsAt: "2026-11-20T10:50:00.000Z",
      });
      expect((await history()).events).toHaveLength(2);

      // New bookings use the edited duration.
      const fresh = await client.bookings.create({
        bookingTypeId: "type",
        startsAt: "2026-11-20T11:00:00Z",
      });
      const freshMinutes = (Date.parse(fresh.endsAt) - Date.parse(fresh.startsAt)) / 60_000;
      expect(freshMinutes).toBe(durationMinutes);
    },
  );

  it("checks the kept duration against availability and other bookings", async () => {
    const { client, booking, reschedule, stored } = await setup();
    await client.bookingTypes.update({ id: "type", durationMinutes: 15 });

    // 11:45 fits the new 15-minute duration but not the booked 30 minutes (hours end at 12:00).
    await expect(
      reschedule({ id: booking.id, startsAt: "2026-11-20T11:45:00Z" }),
    ).rejects.toMatchObject({ code: "OUTSIDE_AVAILABILITY" });

    // A 15-minute neighbour at 10:15 blocks a 30-minute move to 10:00.
    await client.bookings.create({ bookingTypeId: "type", startsAt: "2026-11-20T10:15:00Z" });
    await expect(
      reschedule({ id: booking.id, startsAt: "2026-11-20T10:00:00Z" }),
    ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });

    expect(await stored()).toEqual(booking);
  });

  it("rejects changed resource assignments instead of modifying the booking", async () => {
    const { client, booking, reschedule, stored } = await setup();
    await client.resources.create({ id: "other", kind: "person", name: "Other" });
    await client.schedules.create({
      resourceId: "other",
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [],
    });
    await client.bookingTypes.update({
      id: "type",
      assignments: [{ resourceId: "other" }],
    });
    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "resource_mismatch" },
    });
    expect(await stored()).toEqual(booking);
  });

  it("moves the booking through an unrelated edit made after admission", async () => {
    const { adapter, client, booking, reschedule, history } = await setup();
    const execute = adapter.execute.bind(adapter);
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await client.resources.update({ id: "resource", name: "Renamed" });
      return execute(command, options);
    });

    const moved = await reschedule({ id: booking.id, startsAt: destination });

    expect(moved).toMatchObject({ id: booking.id, startsAt: destination, version: 2 });
    expect((await history()).events).toHaveLength(2);
  });

  it("refuses with the current rule when edited hours stop admitting the move", async () => {
    const { adapter, client, booking, reschedule, stored } = await setup();
    const schedule = (await client.schedules.list({})).items[0]!;
    const execute = adapter.execute.bind(adapter);
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await client.schedules.update({ id: schedule.id, rules: [] });
      return execute(command, options);
    });

    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "OUTSIDE_AVAILABILITY",
    });
    expect(await stored()).toEqual(booking);
  });

  it("does not move a booking that itself changed after it was read", async () => {
    const { adapter, client, booking, reschedule, stored } = await setup();
    const execute = adapter.execute.bind(adapter);
    const later = "2026-11-20T10:00:00.000Z";
    let moves = 0;
    vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
      if (command.type === "booking.reschedule" && command.startsAt === destination) {
        moves++;
        if (moves === 1) await client.bookings.reschedule({ id: booking.id, startsAt: later });
      }
      return execute(command, options);
    });

    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(moves).toBe(1);
    expect(await stored()).toMatchObject({ startsAt: later, version: 2 });
  });

  it("rejects stale explicit versions before dispatch and loaded versions atomically", async () => {
    const { adapter, booking, reschedule, history } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      reschedule({ id: booking.id, startsAt: destination }, { expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(execute).not.toHaveBeenCalled();
    execute.mockResolvedValueOnce({ ok: false, reason: "version_mismatch" });
    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect((await history()).events).toHaveLength(1);
  });

  it("rejects exactly at original start and preserves cancelled-status precedence", async () => {
    const { adapter, booking, reschedule, clock } = await setup();
    clock.mockReturnValue(new Date(originalStart));
    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "booking_started" },
    });
    await adapter.execute({
      type: "booking.setStatus",
      tenantId,
      bookingId: booking.id,
      expectedVersion: 1,
      status: "cancelled",
      blocking: false,
      cancellation: { reason: null, at: now },
      idempotency: null,
      event: {
        id: "cancel-event",
        tenantId,
        bookingId: booking.id,
        type: "cancelled",
        at: now,
        payload: { v: 1, reason: null },
      },
    });
    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      details: { reason: "invalid_reschedule_status" },
    });
  });

  it.each([0, -1, 1.5, Number.NaN])(
    "validates expectedVersion %s even without a key",
    async (expectedVersion) => {
      const { booking, reschedule } = await setup();
      await expect(
        reschedule({ id: booking.id, startsAt: destination }, { expectedVersion }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { path: ["options", "expectedVersion"] },
      });
    },
  );

  it.each([null, { id: "", startsAt: destination }, { id: "id", startsAt: "bad" }])(
    "validates malformed input %#",
    async (input) => {
      const { reschedule } = await setup();
      await expect(reschedule(input as RescheduleBookingInput)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    },
  );

  it("keeps reads and commands in the tenant and joined transaction, and rolls back", async () => {
    const { adapter, context, booking, reschedule, stored, history } = await setup();
    const otherTenant = createBookingReschedule(context, "tenant-b");
    await expect(otherTenant({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const spies = [
      vi.spyOn(adapter.read.bookings, "get"),
      vi.spyOn(adapter.read.bookings, "findBlocking"),
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter, "execute"),
    ];
    const rollback = new Error("rollback");
    await expect(
      adapter.transaction!(async (transaction) => {
        await reschedule({ id: booking.id, startsAt: destination }, { transaction });
        for (const spy of spies) {
          for (const [input, options] of spy.mock.calls) {
            expect(input).toMatchObject({ tenantId });
            expect(options?.transaction).toBe(transaction);
          }
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await stored()).toEqual(booking);
    expect((await history()).events).toHaveLength(1);
  });

  it("rejects missing hydration after a reported success", async () => {
    const { adapter, booking, reschedule } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue({
      ok: true,
      replayed: false,
      bookingId: "missing",
      affected: 1,
    });
    await expect(reschedule({ id: booking.id, startsAt: destination })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });
});
