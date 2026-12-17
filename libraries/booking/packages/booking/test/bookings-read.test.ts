import { BookingError } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BookingAdapter } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { GetBookingInput, ListBookingsInput } from "../src/namespaces/bookings.ts";

const now = "2026-11-17T00:00:00.000Z";
const startsAt = "2026-11-20T09:00:00.000Z";
const tenantId = "tenant-a";

async function setup() {
  const adapter = memoryAdapter({ clock: { now: () => new Date(now) } });
  let sequence = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(now) },
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant(tenantId);
  for (const resourceId of ["resource-a", "resource-b"]) {
    await client.resources.create({ id: resourceId, kind: "person", name: resourceId });
    await client.schedules.create({
      resourceId,
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [{ weekday: 5, start: "09:00", end: "12:00" }],
    });
    await client.bookingTypes.create({
      id: `type-${resourceId}`,
      name: "Visit",
      durationMinutes: 30,
      assignments: [{ resourceId }],
    });
  }

  const create = (start = startsAt, resourceId = "resource-a") =>
    client.bookings.create({
      bookingTypeId: `type-${resourceId}`,
      startsAt: start,
      attendees: [{ name: "Guest", email: "guest@example.com", metadata: { saved: true } }],
      metadata: { nested: { saved: true } },
    });

  return { adapter, client, create };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("US019 booking reads (ADR-0010, R5/R6)", () => {
  it("gets tenant-local bookings and rejects missing/cross-tenant history before reading events", async () => {
    const { adapter, client, create } = await setup();
    const booking = await create();
    expect(await client.bookings.get({ id: booking.id })).toEqual(booking);
    const events = vi.spyOn(adapter.read.events, "list");

    for (const scoped of [client, client.forTenant("other")]) {
      const id = scoped === client ? "missing" : booking.id;
      await expect(scoped.bookings.get({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(scoped.bookings.history({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(events).not.toHaveBeenCalled();
    expect(await client.forTenant("other").bookings.list({})).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it("paginates by start then PostgreSQL C-collated ID, regardless of insertion order", async () => {
    const { client, create } = await setup();
    const later = await create("2026-11-20T11:00:00Z");
    const first = await create();
    const tied = await create(startsAt, "resource-b");
    const expected = [first, tied].sort((left, right) => (left.id < right.id ? -1 : 1));
    expected.push(later);

    const all: Booking[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.bookings.list({
        limit: 1,
        ...(cursor === undefined ? {} : { cursor }),
      });
      all.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(all).toEqual(expected);
    expect((await client.bookings.list({ limit: 100 })).items).toEqual(expected);
    expect((await client.bookings.list({ resourceId: "missing" })).items).toEqual([]);
  });

  it("combines filters and selects half-open booked overlap rather than containment", async () => {
    const { client, create } = await setup();
    const booking = await create();
    await create(startsAt, "resource-b");
    await create("2026-11-20T09:30:00Z");
    const filters: ListBookingsInput = {
      resourceId: "resource-a",
      bookingTypeId: "type-resource-a",
      status: "confirmed",
      range: { from: "2026-11-20T09:15:00Z", to: "2026-11-20T09:30:00Z" },
    };
    expect((await client.bookings.list(filters)).items).toEqual([booking]);
    await client.bookings.cancel({ id: booking.id });
    expect((await client.bookings.list(filters)).items).toEqual([]);
    expect((await client.bookings.list({ ...filters, status: "cancelled" })).items[0]?.id).toBe(
      booking.id,
    );
    expect((await client.bookings.list({ bookingTypeId: "missing" })).items).toEqual([]);
  });

  it("forwards opaque cursors unchanged, binds every filter/tenant, and normalizes equivalent ranges", async () => {
    const { adapter, client, create } = await setup();
    await create();
    await create("2026-11-20T10:00:00Z");
    const filters: ListBookingsInput = {
      resourceId: "resource-a",
      bookingTypeId: "type-resource-a",
      status: "confirmed",
      range: { from: "2026-11-20T09:00:00Z", to: "2026-11-20T11:00:00Z" },
    };
    const first = await client.bookings.list({ ...filters, limit: 1 });
    expect(first.nextCursor).toEqual(expect.any(String));
    const cursor = first.nextCursor!;
    const list = vi.spyOn(adapter.read.bookings, "list");
    const next = await client.bookings.list({
      ...filters,
      cursor,
      limit: 100,
      range: { from: "2026-11-20T10:00:00+01:00", to: new Date("2026-11-20T11:00:00Z") },
    });
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    expect(list).toHaveBeenLastCalledWith(
      {
        tenantId,
        resourceId: "resource-a",
        bookingTypeId: "type-resource-a",
        status: "confirmed",
        range: { startsAt, endsAt: "2026-11-20T11:00:00.000Z" },
        cursor,
        limit: 100,
      },
      undefined,
    );

    for (const changed of [
      { resourceId: "resource-b" },
      { bookingTypeId: "other" },
      { status: "cancelled" as const },
      { range: { from: startsAt, to: "2026-11-20T12:00:00Z" } },
    ]) {
      await expect(client.bookings.list({ ...filters, ...changed, cursor })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_cursor" },
      });
    }
    await expect(
      client.forTenant("other").bookings.list({ ...filters, cursor }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_cursor" },
    });
  });

  it("defaults limits to 50 and rejects malformed filters, ranges, cursors and limits before reads", async () => {
    const { adapter, client } = await setup();
    const list = vi.spyOn(adapter.read.bookings, "list");
    await client.bookings.list({});
    expect(list).toHaveBeenCalledExactlyOnceWith({ tenantId, limit: 50 }, undefined);
    list.mockClear();

    const malformed: unknown[] = [
      null,
      [],
      { resourceId: "" },
      { bookingTypeId: 3 },
      { status: "unknown" },
      { range: null },
      { range: { from: startsAt, to: startsAt } },
      { range: { from: "invalid", to: startsAt } },
      { range: { from: startsAt, to: "invalid" } },
      { range: { from: "2026-11-21T09:00:00Z", to: startsAt } },
      ...[0, -1, 101, 1.5, Number.NaN, Infinity, "10", null].map((limit) => ({ limit })),
      ...["", "x".repeat(16385), 2, null].map((cursor) => ({ cursor })),
    ];
    for (const input of malformed) {
      await expect(client.bookings.list(input as ListBookingsInput)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: expect.any(String), value: expect.any(String) },
      });
    }
    expect(list).not.toHaveBeenCalled();
    await expect(client.bookings.list({ cursor: "malformed" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_cursor" },
    });
  });

  it("validates get/history inputs and operation options before adapter reads", async () => {
    const { adapter, client } = await setup();
    const get = vi.spyOn(adapter.read.bookings, "get");
    for (const read of [
      (input: GetBookingInput) => client.bookings.get(input),
      (input: GetBookingInput) => client.bookings.history(input),
    ]) {
      for (const input of [null, {}, { id: "" }, { id: "x".repeat(256) }]) {
        await expect(read(input as GetBookingInput)).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
        });
      }
    }
    expect(get).not.toHaveBeenCalled();

    const unsupported = createBooking({
      adapter: {
        ...adapter,
        capabilities: { joinTransaction: false },
      } as unknown as BookingAdapter,
    }).forTenant("default");
    for (const invoke of [
      () => unsupported.bookings.get({ id: "booking" }, { transaction: {} as never }),
      () => unsupported.bookings.list({}, { transaction: {} as never }),
      () => unsupported.bookings.history({ id: "booking" }, { transaction: {} as never }),
    ]) {
      await expect(invoke()).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "transaction_unsupported" },
      });
    }
  });

  it("returns stored transformed metadata without reapplying a changed schema", async () => {
    const { adapter, client, create } = await setup();
    const booking = await create();
    const validate = vi.fn(() => ({ value: { transformed: "stored" } }));
    const schema: StandardSchemaV1<JsonObject, { transformed: string }> = {
      "~standard": { version: 1, vendor: "test", validate },
    };
    const reader = createBooking({
      adapter,
      clock: { now: () => new Date(now) },
      metadata: { booking: schema },
    }).forTenant(tenantId);
    const transformed = await reader.bookings.create({
      bookingTypeId: "type-resource-a",
      startsAt: "2026-11-20T11:00:00Z",
      metadata: { raw: true },
    });
    expect(validate).toHaveBeenCalledTimes(1);
    validate.mockImplementation(() => {
      throw new Error("schema must not run on read");
    });
    expect((await reader.bookings.get({ id: transformed.id })).metadata).toEqual({
      transformed: "stored",
    });
    expect((await reader.bookings.get({ id: booking.id })).metadata).toEqual(booking.metadata);
    expect((await reader.bookings.list({})).items.map((item) => item.metadata)).toEqual([
      booking.metadata,
      { transformed: "stored" },
    ]);
    await client.resources.archive({ id: "resource-a" });
    await client.bookingTypes.archive({ id: "type-resource-a" });
    expect(await reader.bookings.get({ id: transformed.id })).toEqual(transformed);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it("returns exactly committed lifecycle events, without failed mutations or replay events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { client, create } = await setup();
    const booking = await create();
    const destination = "2026-11-20T10:00:00.000Z";
    await client.bookings.reschedule({
      id: booking.id,
      startsAt: destination,
      idempotencyKey: "move",
    });
    await client.bookings.reschedule({
      id: booking.id,
      startsAt: destination,
      idempotencyKey: "move",
    });
    await expect(
      client.bookings.cancel({ id: booking.id }, { expectedVersion: 1 }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    await client.bookings.cancel({ id: booking.id, reason: "Cancelled", idempotencyKey: "cancel" });
    await client.bookings.cancel({ id: booking.id, reason: "Cancelled", idempotencyKey: "cancel" });
    const { events } = await client.bookings.history({ id: booking.id });
    expect(events.map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "created", payload: { v: 1, status: "confirmed", startsAt, endsAt: booking.endsAt } },
      {
        type: "rescheduled",
        payload: {
          v: 1,
          from: { startsAt, endsAt: booking.endsAt },
          to: { startsAt: destination, endsAt: "2026-11-20T10:30:00.000Z" },
        },
      },
      { type: "cancelled", payload: { v: 1, reason: "Cancelled" } },
    ]);
    expect(events.every((event) => event.tenantId === tenantId)).toBe(true);
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(events.map((event) => event.at)).toEqual([
      now,
      "2026-11-17T00:00:00.001Z",
      "2026-11-17T00:00:00.002Z",
    ]);
    expect(events.map((event) => event.id)).toEqual(events.map((event) => event.id).sort());
  });

  it("detaches nested get/list/history results from storage", async () => {
    const { client, create } = await setup();
    const booking = await create();
    const history = await client.bookings.history({ id: booking.id });
    const expectedHistory = structuredClone(history);
    const got = await client.bookings.get({ id: booking.id });
    const page = await client.bookings.list({});
    for (const returned of [got, page.items[0]!]) {
      Reflect.set(returned.metadata, "nested", { saved: false });
      Reflect.set(returned.attendees[0]!.metadata, "saved", false);
      returned.attendees[0]!.name = "Changed";
      returned.allocations[0]!.resourceId = "Changed";
      returned.status = "cancelled";
    }
    Reflect.set(history.events[0]!.payload, "v", 99);
    history.events.length = 0;
    page.items.length = 0;
    expect(await client.bookings.get({ id: booking.id })).toEqual(booking);
    expect((await client.bookings.list({})).items).toEqual([booking]);
    expect(await client.bookings.history({ id: booking.id })).toEqual(expectedHistory);
  });

  it("forwards the same transaction to reads and excludes rolled-back changes from history", async () => {
    const { adapter, client, create } = await setup();
    const booking = await create();
    const get = vi.spyOn(adapter.read.bookings, "get");
    const list = vi.spyOn(adapter.read.bookings, "list");
    const events = vi.spyOn(adapter.read.events, "list");
    const failure = new Error("rollback");
    await expect(
      adapter.transaction!(async (transaction) => {
        await client.bookings.cancel({ id: booking.id }, { transaction });
        expect((await client.bookings.get({ id: booking.id }, { transaction })).status).toBe(
          "cancelled",
        );
        expect(
          (await client.bookings.list({ status: "cancelled" }, { transaction })).items,
        ).toHaveLength(1);
        expect(
          (await client.bookings.history({ id: booking.id }, { transaction })).events,
        ).toHaveLength(2);
        for (const [query, options] of [
          ...get.mock.calls,
          ...list.mock.calls,
          ...events.mock.calls,
        ]) {
          expect(query.tenantId).toBe(tenantId);
          expect(options?.transaction).toBe(transaction);
        }
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect((await client.bookings.get({ id: booking.id })).status).toBe("confirmed");
    expect((await client.bookings.history({ id: booking.id })).events).toHaveLength(1);
  });

  it("preserves adapter errors", async () => {
    const { adapter, client, create } = await setup();
    const booking = await create();
    const failure = new BookingError("SCHEMA_OUTDATED", "Schema outdated");
    vi.spyOn(adapter.read.bookings, "get").mockRejectedValueOnce(failure);
    await expect(client.bookings.get({ id: booking.id })).rejects.toBe(failure);
    vi.spyOn(adapter.read.bookings, "list").mockRejectedValueOnce(failure);
    await expect(client.bookings.list({})).rejects.toBe(failure);
    vi.spyOn(adapter.read.events, "list").mockRejectedValueOnce(failure);
    await expect(client.bookings.history({ id: booking.id })).rejects.toBe(failure);
  });
});
