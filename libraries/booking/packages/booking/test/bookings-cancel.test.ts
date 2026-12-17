import { BookingError } from "@makerkit/booking-core";
import type { BookingStatus } from "@makerkit/booking-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { CancelBookingInput } from "../src/namespaces/bookings.ts";

const now = "2026-11-17T00:00:00.000Z";
const startsAt = "2026-11-20T09:30:00.000Z";
const tenantId = "tenant-a";
const candidate = { bookingTypeId: "type", startsAt };

async function setup() {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(now));
  let sequence = 0;
  const generateId = vi.fn((prefix: string) => `${prefix}_${++sequence}`);
  const client = createBooking({ adapter, clock: { now: clock }, generateId }).forTenant(tenantId);
  await client.resources.create({ id: "resource", kind: "person", name: "Host" });
  await client.schedules.create({
    resourceId: "resource",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "11:00" }],
  });
  await client.bookingTypes.create({
    id: "type",
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: "resource" }],
  });
  const booking = await client.bookings.create({
    ...candidate,
    attendees: [{ name: "Guest", email: "guest@example.com" }],
    metadata: { saved: true },
  });
  clock.mockClear();
  generateId.mockClear();
  const history = () => adapter.read.events.list({ tenantId, bookingId: booking.id });
  return { adapter, client, clock, generateId, booking, history };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("US017 atomic cancellation (ADR-0010/0011, I4/I8, N7)", () => {
  it("reports a concurrent move before applying the original booking cutoff", async () => {
    const { client, adapter, booking } = await setup();
    const execute = adapter.execute.bind(adapter);
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await client.bookings.reschedule({ id: booking.id, startsAt: "2026-11-20T10:00:00Z" });
      vi.setSystemTime(startsAt);
      return execute(command, options);
    });
    await expect(client.bookings.cancel({ id: booking.id })).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(await client.bookings.get({ id: booking.id })).toMatchObject({
      status: "confirmed",
      version: 2,
    });
  });

  it("sends one nonblocking command, preserves booking data, appends one v1 event and permits rebooking (N7)", async () => {
    const { adapter, client, clock, generateId, booking, history } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    const cancelled = await client.bookings.cancel({ id: booking.id, reason: "Plans changed" });
    expect(cancelled).toEqual({
      ...booking,
      version: 2,
      status: "cancelled",
      cancellation: { at: "2026-11-17T00:00:00.001Z", reason: "Plans changed" },
      updatedAt: "2026-11-17T00:00:00.001Z",
    });
    expect(clock).toHaveBeenCalledTimes(1);
    expect(generateId).toHaveBeenCalledExactlyOnceWith("evt");
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        type: "booking.setStatus",
        tenantId,
        bookingId: booking.id,
        expectedVersion: 1,
        originalStartsAt: startsAt,
        status: "cancelled",
        blocking: false,
        idempotency: null,
        cancellation: { at: now, reason: "Plans changed" },
        event: {
          id: expect.any(String),
          tenantId,
          bookingId: booking.id,
          at: now,
          type: "cancelled",
          payload: { v: 1, reason: "Plans changed" },
        },
      },
      undefined,
    );
    expect((await history()).events.map((event) => event.type)).toEqual(["created", "cancelled"]);
    expect((await client.bookings.create(candidate)).id).not.toBe(booking.id);
  });

  it.each([undefined, ""])(
    "stores nullable/empty reasons without changing their meaning: %s",
    async (reason) => {
      const { client, booking, history } = await setup();
      const input = { id: booking.id, ...(reason === undefined ? {} : { reason }) };
      const cancelled = await client.bookings.cancel(input, { expectedVersion: 1 });
      expect(cancelled.cancellation).toEqual({
        at: "2026-11-17T00:00:00.001Z",
        reason: reason ?? null,
      });
      expect((await history()).events[1]?.payload).toEqual({ v: 1, reason: reason ?? null });
    },
  );

  it.each([startsAt, "2026-11-20T10:00:00.000Z"])(
    "rejects at/after original start %s",
    async (instant) => {
      const { client, adapter, clock, booking, history } = await setup();
      clock.mockReturnValue(new Date(instant));
      const execute = vi.spyOn(adapter, "execute");
      await expect(client.bookings.cancel({ id: booking.id })).rejects.toMatchObject({
        code: "INVALID_TRANSITION",
        details: { reason: "booking_started" },
      });
      expect(execute).not.toHaveBeenCalled();
      expect((await history()).events).toHaveLength(1);
    },
  );

  it.each<BookingStatus>(["rejected", "expired", "cancelled"])(
    "retains core status precedence for %s",
    async (status) => {
      const { client, adapter, clock, booking, history } = await setup();
      vi.spyOn(adapter.read.bookings, "get").mockResolvedValue({ ...booking, status });
      clock.mockReturnValue(new Date(startsAt));
      const execute = vi.spyOn(adapter, "execute");
      await expect(client.bookings.cancel({ id: booking.id })).rejects.toMatchObject({
        code: "INVALID_TRANSITION",
        details: { reason: "invalid_status_transition" },
      });
      expect(execute).not.toHaveBeenCalled();
      expect((await history()).events).toHaveLength(1);
    },
  );

  it("accepts pending bookings through the core guard", async () => {
    const { client, adapter, booking } = await setup();
    vi.spyOn(adapter.read.bookings, "get").mockResolvedValueOnce({ ...booking, status: "pending" });
    expect((await client.bookings.cancel({ id: booking.id })).status).toBe("cancelled");
  });

  it("rejects a stale explicit version before dispatch with no claim or event", async () => {
    const { client, adapter, booking, history } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.bookings.cancel({ id: booking.id, idempotencyKey: "cancel" }, { expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(execute).not.toHaveBeenCalled();
    expect((await history()).events).toHaveLength(1);
    expect(
      await adapter.read.idempotency.find({ tenantId, scope: "bookings.cancel", key: "cancel" }),
    ).toBeNull();
  });

  it("does not resolve archived configuration and keeps tenant scope on reads and writes", async () => {
    const { client, adapter, booking } = await setup();
    await client.resources.archive({ id: "resource" });
    await client.bookingTypes.archive({ id: "type" });
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.forTenant("other").bookings.cancel({ id: booking.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.bookings.cancel({ id: "missing" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(execute).not.toHaveBeenCalled();
    expect((await client.bookings.cancel({ id: booking.id })).status).toBe("cancelled");
  });

  it("replays before status, start and stale-version checks; changed requests fail", async () => {
    const { client, adapter, clock, booking, history } = await setup();
    const input = { id: booking.id, reason: "Request", idempotencyKey: "cancel" };
    const cancelled = await client.bookings.cancel(input, { expectedVersion: 1 });
    clock.mockReturnValue(new Date("2026-11-21T00:00:00Z"));
    const execute = vi.spyOn(adapter, "execute");
    expect(await client.bookings.cancel(input, { expectedVersion: 1 })).toEqual(cancelled);
    for (const changed of [
      { ...input, reason: "Different" },
      { ...input, id: "other" },
    ]) {
      await expect(client.bookings.cancel(changed, { expectedVersion: 1 })).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
      });
    }
    await expect(client.bookings.cancel(input)).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(execute).not.toHaveBeenCalled();
    expect((await history()).events).toHaveLength(2);
  });

  it("twenty matching memory requests append exactly one cancellation event", async () => {
    const { client, booking, history } = await setup();
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () =>
        client.bookings.cancel(
          { id: booking.id, idempotencyKey: "cancel" },
          { expectedVersion: 1 },
        ),
      ),
    );
    expect(outcomes.every((outcome) => outcome.version === 2 && outcome.id === booking.id)).toBe(
      true,
    );
    expect((await history()).events).toHaveLength(2);
  });

  it("atomically rejects a competing cancellation read at the same version without leaving its claim", async () => {
    const { client, adapter, booking, history } = await setup();
    const get = adapter.read.bookings.get.bind(adapter.read.bookings);
    let releaseReads = () => {};
    const bothLoaded = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    let reads = 0;
    vi.spyOn(adapter.read.bookings, "get").mockImplementation(async (query, options) => {
      const loaded = await get(query, options);
      reads += 1;
      if (reads <= 2) {
        if (reads === 2) releaseReads();
        await bothLoaded;
      }

      return loaded;
    });

    const keys = ["first", "second"];
    const outcomes = await Promise.allSettled(
      keys.map((idempotencyKey) => client.bookings.cancel({ id: booking.id, idempotencyKey })),
    );
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === "rejected") {
        expect(outcome.reason).toMatchObject({ code: "VERSION_CONFLICT" });
        expect(
          await adapter.read.idempotency.find({
            tenantId,
            scope: "bookings.cancel",
            key: keys[index]!,
          }),
        ).toBeNull();
      }
    }
    expect((await history()).events).toHaveLength(2);
  });

  it("rechecks a twin committed between the claim lookup and booking guard", async () => {
    const { client, adapter, booking, history } = await setup();
    const input = { id: booking.id, idempotencyKey: "cancel" };
    const find = adapter.read.idempotency.find.bind(adapter.read.idempotency);
    let first = true;
    vi.spyOn(adapter.read.idempotency, "find").mockImplementation(async (query, options) => {
      if (!first) return find(query, options);
      first = false;
      await client.bookings.cancel(input);
      return null;
    });
    expect((await client.bookings.cancel(input)).version).toBe(2);
    expect((await history()).events).toHaveLength(2);
  });

  it("passes the same transaction to every read/write and rolls back status, event and claim", async () => {
    const { client, adapter, booking, history } = await setup();
    const get = vi.spyOn(adapter.read.bookings, "get");
    const find = vi.spyOn(adapter.read.idempotency, "find");
    const execute = vi.spyOn(adapter, "execute");
    const failure = new Error("rollback");
    await expect(
      adapter.transaction!(async (transaction) => {
        const input = { id: booking.id, idempotencyKey: "cancel" };
        const cancelled = await client.bookings.cancel(input, { transaction, expectedVersion: 1 });
        expect(await client.bookings.cancel(input, { transaction, expectedVersion: 1 })).toEqual(
          cancelled,
        );
        for (const [query, options] of [...get.mock.calls, ...find.mock.calls]) {
          expect(query.tenantId).toBe(tenantId);
          expect(options?.transaction).toBe(transaction);
        }
        expect(execute.mock.calls[0]?.[1]?.transaction).toBe(transaction);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect((await adapter.read.bookings.get({ tenantId, id: booking.id }))?.status).toBe(
      "confirmed",
    );
    expect((await history()).events).toHaveLength(1);
    expect(
      await adapter.read.idempotency.find({ tenantId, scope: "bookings.cancel", key: "cancel" }),
    ).toBeNull();
  });

  it.each<CommandResult>([
    { ok: false, reason: "version_mismatch" },
    { ok: false, reason: "not_found" },
    { ok: false, reason: "idempotency_mismatch" },
  ])("maps atomic rejection $reason without changing storage", async (result) => {
    const { client, adapter, booking, history } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue(result);
    const code = result.ok
      ? ""
      : {
          version_mismatch: "VERSION_CONFLICT",
          not_found: "NOT_FOUND",
          idempotency_mismatch: "IDEMPOTENCY_KEY_REUSED",
          conflict: "SLOT_UNAVAILABLE",
          booking_limit_reached: "SLOT_UNAVAILABLE",
          hold_expired: "INVALID_TRANSITION",
          hold_not_due: "INVALID_TRANSITION",
          hold_invalid_state: "INVALID_TRANSITION",
          approval_policy_changed: "VERSION_CONFLICT",
          approval_invalid_state: "INVALID_TRANSITION",
          approval_hold_unsupported: "VALIDATION_FAILED",
          approval_expired: "INVALID_TRANSITION",
          booking_started: "INVALID_TRANSITION",
          min_notice: "MIN_NOTICE_VIOLATION",
          slug_taken: "VALIDATION_FAILED",
        }[result.reason];
    await expect(client.bookings.cancel({ id: booking.id })).rejects.toMatchObject({ code });
    expect((await history()).events).toHaveLength(1);
  });

  it("rejects malformed success and missing hydration and preserves branded adapter failures", async () => {
    const { client, adapter, booking } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    for (const result of [
      { ok: true, replayed: false, bookingId: null, affected: 1 },
      { ok: true, replayed: false, bookingId: "missing", affected: 1 },
    ] as const) {
      execute.mockResolvedValueOnce(result);
      await expect(client.bookings.cancel({ id: booking.id })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "command_result_invalid" },
      });
    }
    const failure = new BookingError("SCHEMA_OUTDATED", "schema");
    execute.mockRejectedValueOnce(failure);
    await expect(client.bookings.cancel({ id: booking.id })).rejects.toBe(failure);
  });

  it("validates malformed callers before any command, including versions without a key", async () => {
    const { client, adapter, booking } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    for (const input of [
      null,
      {},
      { id: "" },
      { id: booking.id, reason: null },
      { id: booking.id, idempotencyKey: "" },
    ]) {
      await expect(client.bookings.cancel(input as CancelBookingInput)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: expect.any(String), value: expect.any(String) },
      });
    }
    for (const expectedVersion of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      await expect(
        client.bookings.cancel({ id: booking.id }, { expectedVersion } as Parameters<
          typeof client.bookings.cancel
        >[1]),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { path: ["options", "expectedVersion"] },
      });
    }
    expect(execute).not.toHaveBeenCalled();
  });
});
