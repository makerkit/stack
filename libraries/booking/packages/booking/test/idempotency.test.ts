import { BookingError, parseInstant } from "@makerkit/booking-core";
import type { JsonObject } from "@makerkit/booking-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { canonicalJsonBytes } from "../src/internal/canonical-json.ts";
import { createOperationContext, createServiceContext } from "../src/internal/context.ts";
import {
  createIdempotency,
  replayIdempotency,
  recheckIdempotency,
} from "../src/internal/idempotency.ts";
import { memoryAdapter } from "../src/memory.ts";

const now = "2026-11-17T00:00:00.000Z";
const candidate = {
  bookingTypeId: "type",
  startsAt: "2026-11-20T09:30:00.000Z",
  idempotencyKey: "retry",
};

async function setup() {
  const adapter = memoryAdapter();
  let sequence = 0;
  const config = {
    adapter,
    clock: { now: () => new Date(now) },
    generateId: (prefix: string) => `${prefix}_${++sequence}`,
  };
  const client = createBooking(config).forTenant("default");
  const context = createServiceContext(config);
  const operation = createOperationContext(context, "default");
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
  return { client, adapter, context, operation, config };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("US016 v1 idempotency (ADR-0011, I8/R4/N5; memory concurrency)", () => {
  it("pins canonical UTF-8 bytes including numeric keys, escaping, Unicode, arrays and negative zero", () => {
    const value = { z: [true, null, -0, { b: "é\n", a: false }], "2": 2, "10": 10, token: "data" };
    expect(new TextDecoder().decode(canonicalJsonBytes(value))).toBe(
      '{"10":10,"2":2,"token":"data","z":[true,null,0,{"a":false,"b":"é\\n"}]}',
    );
    expect(new TextDecoder().decode(canonicalJsonBytes({ token: { token: [] } }))).toBe(
      '{"token":{"token":[]}}',
    );
    let deep: JsonObject = {};
    for (let index = 0; index < 10000; index++) deep = { child: deep };
    expect(canonicalJsonBytes(deep).length).toBe(100002);
  });

  it("pins SHA-256, independent operation scopes, explicit versions and 24-hour expiry", async () => {
    const { operation } = await setup();
    for (const scope of ["bookings.create", "bookings.cancel", "bookings.reschedule"] as const) {
      expect(await createIdempotency(operation, scope, "key", {})).toEqual({
        scope,
        key: "key",
        requestHash: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
        expiresAt: "2026-11-18T00:00:00.000Z",
      });
    }
    const hash = await createIdempotency(operation, "bookings.cancel", "key", { id: "bk" });
    expect(
      await createIdempotency(operation, "bookings.cancel", "key", { id: "bk" }, 1),
    ).not.toEqual(hash);
    expect(await createIdempotency(operation, "bookings.create", undefined, {})).toBeNull();
    for (const key of ["", "x".repeat(256)])
      await expect(createIdempotency(operation, "bookings.create", key, {})).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    await expect(
      createIdempotency(operation, "bookings.cancel", "key", {}, 0),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("pins the complete create request digest and explicit-version digest", async () => {
    const { client, adapter, operation } = await setup();
    await client.bookings.create(candidate);
    expect(
      await adapter.read.idempotency.find({
        tenantId: "default",
        scope: "bookings.create",
        key: "retry",
      }),
    ).toMatchObject({
      requestHash: "0fa795b5c0c70ab391173ef69b4f1f3cdeaafa6d5a63879dd4c14b770f6cab1f",
    });
    expect(
      (await createIdempotency(operation, "bookings.cancel", "key", { id: "bk" }, 1))?.requestHash,
    ).toBe("de555f71f1d86108085b93ddbe515bb75a6b9f40845efd866d7e6776e03ad8d5");
  });

  it("omits absent attendee fields, defaults attendee metadata, and preserves attendee array order", async () => {
    const { client } = await setup();
    const first = { name: "First", email: "first@example.com" };
    const second = {
      name: "Second",
      email: "second@example.com",
      timeZone: "UTC",
      role: "host",
      externalId: "guest",
    };
    const booking = await client.bookings.create({ ...candidate, attendees: [first, second] });
    expect(
      await client.bookings.create({
        ...candidate,
        attendees: [{ ...first, metadata: {} }, second],
      }),
    ).toEqual(booking);
    for (const attendees of [
      [second, first],
      [{ ...first, role: "attendee" }, second],
    ]) {
      await expect(client.bookings.create({ ...candidate, attendees })).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
      });
    }
  });

  it("failed atomic writes leave no claim for the losing key", async () => {
    const { client, adapter } = await setup();
    const keys = ["one", "two"];
    const outcomes = await Promise.allSettled(
      keys.map((idempotencyKey) => client.bookings.create({ ...candidate, idempotencyKey })),
    );
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === "rejected") {
        expect(outcome.reason).toMatchObject({ code: "SLOT_UNAVAILABLE" });
        expect(
          await adapter.read.idempotency.find({
            tenantId: "default",
            scope: "bookings.create",
            key: keys[index]!,
          }),
        ).toBeNull();
      }
    }
  });

  it("normalizes offsets, object key order and omitted defaults, but retains explicit selections and array order", async () => {
    const { client } = await setup();
    const original = await client.bookings.create({ ...candidate, metadata: { b: 2, a: 1 } });
    expect(
      await client.bookings.create({
        ...candidate,
        startsAt: "2026-11-20T10:30:00+01:00",
        attendees: [],
        metadata: { a: 1, b: 2 },
      }),
    ).toEqual(original);
    for (const change of [
      { resourceId: "resource" },
      { durationMinutes: 30 },
      { metadata: { a: 2 } },
      { startsAt: "2026-11-20T10:00:00Z" },
    ]) {
      await expect(
        client.bookings.create({ ...candidate, metadata: { a: 1, b: 2 }, ...change }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    }
    const { operation } = await setup();
    expect(
      (await createIdempotency(operation, "bookings.create", "key", { list: [1, 2] }))?.requestHash,
    ).not.toBe(
      (await createIdempotency(operation, "bookings.create", "key", { list: [2, 1] }))?.requestHash,
    );
  });

  it("returns current state before archived configuration and elapsed notice checks, without schema reapplication", async () => {
    const { client, adapter, config } = await setup();
    const validate = vi.fn(() => ({ value: { transformed: true } }));
    const withSchema = createBooking({
      ...config,
      metadata: { booking: { "~standard": { version: 1, vendor: "test", validate } } },
    }).forTenant("default");
    const original = await withSchema.bookings.create({ ...candidate, metadata: { raw: true } });
    await adapter.execute({
      type: "booking.setStatus",
      tenantId: "default",
      idempotency: null,
      bookingId: original.id,
      expectedVersion: original.version,
      status: "cancelled",
      blocking: false,
      cancellation: { at: parseInstant(now), reason: "Cancelled" },
      event: {
        id: "cancel-event",
        tenantId: "default",
        bookingId: original.id,
        type: "cancelled",
        at: parseInstant(now),
        payload: { v: 1, reason: "Cancelled" },
      },
    });
    const stored = await adapter.read.bookings.get({ tenantId: "default", id: original.id });
    await client.bookingTypes.archive({ id: "type" });
    expect(await withSchema.bookings.create({ ...candidate, metadata: { raw: true } })).toEqual(
      stored,
    );
    expect(validate).toHaveBeenCalledTimes(1);

    expect(
      (await adapter.read.events.list({ tenantId: "default", bookingId: original.id })).events,
    ).toHaveLength(2);
  });

  it("twenty matching concurrent requests return one booking with one event", async () => {
    const { client, adapter } = await setup();
    const bookings = await Promise.all(
      Array.from({ length: 20 }, () => client.bookings.create(candidate)),
    );
    expect(new Set(bookings.map((booking) => booking.id)).size).toBe(1);
    expect(
      (await adapter.read.bookings.list({ tenantId: "default", limit: 100 })).items,
    ).toHaveLength(1);
    expect(
      (await adapter.read.events.list({ tenantId: "default", bookingId: bookings[0]!.id })).events,
    ).toHaveLength(1);
  });

  it("rechecks when a twin commits after the initial claim lookup but before mutable context rejection", async () => {
    const { client, adapter } = await setup();
    const find = adapter.read.idempotency.find.bind(adapter.read.idempotency);
    let first = true;
    vi.spyOn(adapter.read.idempotency, "find").mockImplementation(async (input, options) => {
      if (!first) return find(input, options);
      first = false;
      await client.bookings.create(candidate);
      await client.bookingTypes.archive({ id: "type" });
      return null;
    });
    expect((await client.bookings.create(candidate)).id).toBeTruthy();
  });

  it("rechecks when a twin commits before blocked-range validation", async () => {
    const { client, adapter } = await setup();
    const read = adapter.read.bookings.findBlocking.bind(adapter.read.bookings);
    let first = true;
    vi.spyOn(adapter.read.bookings, "findBlocking").mockImplementation(async (input, options) => {
      if (first) {
        first = false;
        await client.bookings.create(candidate);
      }
      return read(input, options);
    });
    expect((await client.bookings.create(candidate)).id).toBeTruthy();
  });

  it("failures leave no claim; expired claims are absent exactly at adapter-time cutoff", async () => {
    const { client, adapter } = await setup();
    await expect(
      client.bookings.create({ ...candidate, startsAt: "2026-11-20T12:00:00Z" }),
    ).rejects.toBeInstanceOf(BookingError);
    expect(
      await adapter.read.idempotency.find({
        tenantId: "default",
        scope: "bookings.create",
        key: "retry",
      }),
    ).toBeNull();
    await client.bookings.create(candidate);
    vi.setSystemTime("2026-11-18T00:00:00.000Z");
    expect(
      await adapter.read.idempotency.find({
        tenantId: "default",
        scope: "bookings.create",
        key: "retry",
      }),
    ).toBeNull();
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "SLOT_UNAVAILABLE",
    });
  });

  it("keeps claims tenant/transaction scoped and rolls back with the booking", async () => {
    const { client, adapter } = await setup();
    const find = vi.spyOn(adapter.read.idempotency, "find");
    const failure = new Error("rollback");
    await expect(
      adapter.transaction!(async (transaction) => {
        const booking = await client.bookings.create(candidate, { transaction });
        expect(await client.bookings.create(candidate, { transaction })).toEqual(booking);
        expect(
          find.mock.calls.every(
            ([input, options]) =>
              input.tenantId === "default" && options?.transaction === transaction,
          ),
        ).toBe(true);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(
      await adapter.read.idempotency.find({
        tenantId: "default",
        scope: "bookings.create",
        key: "retry",
      }),
    ).toBeNull();
    await client.bookings.create(candidate);
    await expect(client.forTenant("other").bookings.create(candidate)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("sanitizes missing replay references and preserves infrastructure failures", async () => {
    const { context, operation, adapter } = await setup();
    const claim = (await createIdempotency(operation, "bookings.cancel", "key", {}))!;
    for (const bookingId of [null, "missing"]) {
      vi.spyOn(adapter.read.idempotency, "find").mockResolvedValue({ ...claim, bookingId });
      await expect(replayIdempotency(context, "default", claim)).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "command_result_invalid" },
      });
    }
    const rawError = new Error("unbranded");
    await expect(recheckIdempotency(context, "default", claim, rawError)).rejects.toBe(rawError);
    const error = new BookingError("SCHEMA_OUTDATED", "schema");
    await expect(recheckIdempotency(context, "default", claim, error)).rejects.toBe(error);
    await expect(
      recheckIdempotency(
        context,
        "default",
        null,
        new BookingError("VALIDATION_FAILED", "invalid"),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
