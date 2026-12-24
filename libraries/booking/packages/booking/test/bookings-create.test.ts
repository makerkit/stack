import { BookingError } from "@makerkit/booking-core";
import type { JsonObject, SlotBookingRules } from "@makerkit/booking-core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BookingCommand, CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { CreateBookingInput } from "../src/namespaces/bookings.ts";

const now = "2026-11-17T00:00:00.000Z";
const startsAt = "2026-11-20T09:30:00.000Z";
const endsAt = "2026-11-20T10:00:00.000Z";
const candidate = { bookingTypeId: "type", startsAt };
const tenantId = "tenant-a";

async function setup(
  rules: Partial<SlotBookingRules> = {},
  schema?: StandardSchemaV1<JsonObject, JsonObject>,
) {
  const adapter = memoryAdapter({ clock: { now: () => new Date(now) } });
  const clock = vi.fn(() => new Date(now));
  let sequence = 0;
  const generateId = vi.fn((prefix: string) => `${prefix}_${++sequence}`);
  const client = createBooking({
    adapter,
    clock: { now: clock },
    generateId,
    ...(schema === undefined ? {} : { metadata: { booking: schema } }),
  }).forTenant(tenantId);
  await client.resources.create({ id: "resource", kind: "person", name: "Host" });
  const schedule = await client.schedules.create({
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
    slotIntervalMinutes: 30,
    ...rules,
    assignments: [{ resourceId: "resource" }],
  });
  clock.mockClear();
  generateId.mockClear();
  return { adapter, client, clock, generateId, schedule };
}

async function expectEmpty(adapter: ReturnType<typeof memoryAdapter>) {
  expect(await adapter.read.bookings.list({ tenantId, limit: 100 })).toEqual({
    items: [],
    nextCursor: null,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("US015 confirmed create (ADR-0006/0010/0013/0017/0020, I1–I4/R3/R5)", () => {
  it.each(["type", "resource", "schedule"] as const)(
    "books through an unrelated %s edit made after admission",
    async (change) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(now));
      const { adapter, client, schedule } = await setup();
      const execute = adapter.execute.bind(adapter);
      vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
        if (change === "type") await client.bookingTypes.update({ id: "type", name: "Renamed" });
        if (change === "resource")
          await client.resources.update({ id: "resource", name: "Renamed" });
        if (change === "schedule")
          await client.schedules.update({ id: schedule.id, name: "Renamed" });
        return execute(command, options);
      });

      const request = { ...candidate, idempotencyKey: "racing" };
      const booking = await client.bookings.create(request);

      expect(booking).toMatchObject({ status: "confirmed", startsAt, endsAt, version: 1 });
      expect((await adapter.read.bookings.list({ tenantId, limit: 100 })).items).toEqual([booking]);
      expect(await client.bookings.create(request)).toEqual(booking);
    },
  );

  it("reapplies external hours and duration while refreshing the stored buffer after a concurrent edit", async () => {
    const { adapter, client } = await setup();
    const execute = adapter.execute.bind(adapter);
    const policy = {
      durationMinutes: 45,
      schedule: { timeZone: "UTC", rules: [{ weekday: 5 as const, start: "13:00", end: "15:00" }] },
    };
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await client.bookingTypes.update({ id: "type", durationMinutes: 60, bufferAfterMinutes: 15 });
      policy.durationMinutes = 10;
      policy.schedule.rules.length = 0;
      return execute(command, options);
    });

    const booking = await client
      .staff()
      .bookings.create({ bookingTypeId: "type", startsAt: "2026-11-20T13:00:00Z" }, { policy });
    expect(booking.endsAt).toBe("2026-11-20T13:45:00.000Z");
    expect(booking.allocations[0]?.blockedEndsAt).toBe("2026-11-20T14:00:00.000Z");
  });

  it("books the duration current at the write when the type is edited after admission", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    const { adapter, client } = await setup();
    const execute = adapter.execute.bind(adapter);
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await client.bookingTypes.update({ id: "type", durationMinutes: 60 });
      return execute(command, options);
    });

    await expect(client.bookings.create(candidate)).resolves.toMatchObject({
      startsAt,
      endsAt: "2026-11-20T10:30:00.000Z",
    });
  });

  it.each([
    ["resource", "VALIDATION_FAILED"],
    ["schedule", "OUTSIDE_AVAILABILITY"],
  ] as const)(
    "refuses with the current rule when an edited %s stops admitting the booking",
    async (change, code) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(now));
      const { adapter, client, schedule } = await setup();
      const execute = adapter.execute.bind(adapter);
      vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
        if (change === "resource") await client.resources.archive({ id: "resource" });
        if (change === "schedule") await client.schedules.update({ id: schedule.id, rules: [] });
        return execute(command, options);
      });

      await expect(
        client.bookings.create({ ...candidate, idempotencyKey: "racing" }),
      ).rejects.toMatchObject({ code });
      await expectEmpty(adapter);
      expect(
        await adapter.read.idempotency.find({ tenantId, scope: "bookings.create", key: "racing" }),
      ).toBeNull();
    },
  );

  it("stops with a retryable VERSION_CONFLICT while configuration keeps changing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    const { adapter, client } = await setup();
    const execute = adapter.execute.bind(adapter);
    let attempts = 0;
    vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
      if (command.type === "booking.create") {
        attempts++;
        await client.resources.update({ id: "resource", name: `Host ${attempts}` });
      }
      return execute(command, options);
    });

    await expect(
      client.bookings.create({ ...candidate, idempotencyKey: "racing" }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      retryable: true,
      details: { reason: "configuration_changed", value: startsAt },
    });
    expect(attempts).toBe(3);
    await expectEmpty(adapter);
    expect(
      await adapter.read.idempotency.find({ tenantId, scope: "bookings.create", key: "racing" }),
    ).toBeNull();
  });

  it("sends one complete command using one clock instant and hydrates persisted output", async () => {
    const { client, adapter, clock, generateId, schedule } = await setup({
      bufferBeforeMinutes: 10,
      bufferAfterMinutes: 20,
    });
    const execute = vi.spyOn(adapter, "execute");
    const booking = await client.bookings.create({
      ...candidate,
      startsAt: "2026-11-20T10:30:00+01:00",
      resourceId: "resource",
      durationMinutes: 30,
      attendees: [
        { name: "First", email: "first@example.com", metadata: { order: 1 } },
        {
          name: "Second",
          email: "second@example.com",
          timeZone: "Asia/Kolkata",
          externalId: "guest",
          role: "host",
        },
      ],
      metadata: { purpose: "Visit" },
    });
    expect(clock).toHaveBeenCalledTimes(1);
    expect(generateId.mock.calls).toEqual([["bk"], ["evt"]]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(booking).toEqual({
      id: expect.stringMatching(/^bk_/),
      tenantId,
      bookingTypeId: "type",
      status: "confirmed",
      startsAt,
      endsAt,
      version: 1,
      cancellation: null,
      createdAt: now,
      updatedAt: now,
      metadata: { purpose: "Visit" },
      attendees: [
        {
          name: "First",
          email: "first@example.com",
          metadata: { order: 1 },
          timeZone: null,
          externalId: null,
          role: "attendee",
        },
        {
          name: "Second",
          email: "second@example.com",
          metadata: {},
          timeZone: "Asia/Kolkata",
          externalId: "guest",
          role: "host",
        },
      ],
      allocations: [
        {
          resourceId: "resource",
          startsAt,
          endsAt,
          blockedStartsAt: "2026-11-20T09:20:00.000Z",
          blockedEndsAt: "2026-11-20T10:20:00.000Z",
        },
      ],
    });
    expect(execute.mock.calls[0]?.[0]).toEqual({
      type: "booking.create",
      admission: {
        bookingTypeVersion: 1,
        noticeThrough: startsAt,
        resources: [
          {
            resourceId: "resource",
            resourceVersion: 2,
            scheduleId: schedule.id,
            scheduleVersion: schedule.version,
          },
        ],
      },
      tenantId,
      idempotency: null,
      booking,
      event: {
        id: expect.stringMatching(/^evt_/),
        tenantId,
        bookingId: booking.id,
        type: "created",
        at: now,
        payload: { v: 1, status: "confirmed", startsAt, endsAt },
      },
    });
    const { events } = await adapter.read.events.list({ tenantId, bookingId: booking.id });
    expect(events).toEqual([
      expect.objectContaining({
        bookingId: booking.id,
        type: "created",
        at: now,
        payload: { v: 1, status: "confirmed", startsAt, endsAt },
      }),
    ]);
  });

  it("awaits metadata transformation once, defaults metadata to {}, and never transforms hydration", async () => {
    const validate = vi.fn(async (_input: unknown) => ({ value: { transformed: true } }));
    const { client } = await setup({}, { "~standard": { version: 1, vendor: "test", validate } });
    const booking = await client.bookings.create(candidate);
    expect(booking.metadata).toEqual({ transformed: true });
    expect(booking.attendees).toEqual([]);
    expect(validate).toHaveBeenCalledExactlyOnceWith({});
  });

  it("rejects schema issues before writing, with prefixed nested paths", async () => {
    const { client, adapter } = await setup(
      {},
      {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: async () => ({ issues: [{ message: "Invalid", path: ["nested", "id"] }] }),
        },
      },
    );
    const execute = vi.spyOn(adapter, "execute");
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "metadata_invalid", issues: [{ path: ["metadata", "nested", "id"] }] },
    });
    expect(execute).not.toHaveBeenCalled();
    await expectEmpty(adapter);
  });

  it.each([
    [null, "invalid_input", []],
    [{ ...candidate, startsAt: "bad" }, "invalid_instant", ["startsAt"]],
    [{ ...candidate, durationMinutes: 0 }, "invalid_field", ["durationMinutes"]],
    [{ ...candidate, durationMinutes: 15 }, "duration_mismatch", ["durationMinutes"]],
    [{ ...candidate, resourceId: "other" }, "resource_mismatch", ["resourceId"]],
    [{ ...candidate, attendees: {} }, "invalid_field", ["attendees"]],
    [{ ...candidate, attendees: [null] }, "invalid_input", ["attendees", 0]],
    [
      { ...candidate, attendees: [{ name: "", email: "mail" }] },
      "invalid_field",
      ["attendees", 0, "name"],
    ],
    [
      { ...candidate, attendees: [{ name: "Guest", email: "" }] },
      "invalid_field",
      ["attendees", 0, "email"],
    ],
    [
      { ...candidate, attendees: [{ name: "Guest", email: "mail", timeZone: "bad" }] },
      "invalid_time_zone",
      ["attendees", 0, "timeZone"],
    ],
    [
      { ...candidate, attendees: [{ name: "Guest", email: "mail", externalId: "" }] },
      "invalid_field",
      ["attendees", 0, "externalId"],
    ],
    [
      { ...candidate, attendees: [{ name: "Guest", email: "mail", role: 1 }] },
      "invalid_field",
      ["attendees", 0, "role"],
    ],
    [
      { ...candidate, attendees: [{ name: "Guest", email: "mail", metadata: { bad: undefined } }] },
      "invalid_metadata",
      ["attendees", 0, "metadata", "bad"],
    ],
    [{ ...candidate, metadata: [] }, "invalid_metadata", ["metadata"]],
  ])("rejects malformed caller input %# without dispatch", async (input, reason, path) => {
    const { client, adapter } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.bookings.create(input as CreateBookingInput<JsonObject>),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, path },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["2026-11-16T09:05:00Z", "MIN_NOTICE_VIOLATION", "min_notice"],
    ["2027-11-19T09:05:00Z", "OUTSIDE_BOOKING_WINDOW", "outside_booking_window"],
    ["2026-11-20T09:05:00Z", "OUTSIDE_AVAILABILITY", "off_grid"],
    // 11:00 is past the source interval's grid, so core reports off_grid first (PRD 06
    // precedence: notice, window, grid, availability).
    ["2026-11-20T11:00:00Z", "OUTSIDE_AVAILABILITY", "off_grid"],
  ])("preserves engine rejection details at %s (C38/C40)", async (start, code, reason) => {
    const { client, adapter } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(client.bookings.create({ ...candidate, startsAt: start })).rejects.toMatchObject({
      code,
      details: { reason, value: new Date(start).toISOString() },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps historical buffers and permits touching blocked bounds (C30/C31/C37/C41)", async () => {
    const { client } = await setup({ bufferBeforeMinutes: 10, bufferAfterMinutes: 20 });
    const first = await client.bookings.create({ ...candidate, startsAt: "2026-11-20T09:00:00Z" });
    expect(first.allocations[0]?.blockedStartsAt).toBe("2026-11-20T08:50:00.000Z");
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "SLOT_UNAVAILABLE",
      details: { reason: "blocked_range_overlap" },
    });
    await client.bookingTypes.update({ id: "type", bufferBeforeMinutes: 0, bufferAfterMinutes: 0 });
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "SLOT_UNAVAILABLE",
    });
    const last = await client.bookings.create({ ...candidate, startsAt: "2026-11-20T10:30:00Z" });
    expect(last.endsAt).toBe("2026-11-20T11:00:00.000Z");
  });

  it("allows exactly touching additive buffers", async () => {
    const { client } = await setup({ bufferBeforeMinutes: 10, bufferAfterMinutes: 20 });
    await client.bookings.create({ ...candidate, startsAt: "2026-11-20T09:00:00Z" });
    await expect(
      client.bookings.create({ ...candidate, startsAt: "2026-11-20T10:00:00Z" }),
    ).resolves.toMatchObject({ startsAt: "2026-11-20T10:00:00.000Z" });
  });

  it("accepts an exact midnight fit with buffers outside hours (C37/C41/D2)", async () => {
    const { client, schedule } = await setup({ bufferAfterMinutes: 20 });
    await client.schedules.setOverrides({
      id: schedule.id,
      overrides: [{ date: "2026-11-20", intervals: [{ start: "23:00", end: "24:00" }] }],
    });

    const booking = await client.bookings.create({
      ...candidate,
      startsAt: "2026-11-20T23:30:00Z",
    });
    expect(booking.endsAt).toBe("2026-11-21T00:00:00.000Z");
    expect(booking.allocations[0]?.blockedEndsAt).toBe("2026-11-21T00:20:00.000Z");
  });

  it.each(["09:00", "09:05", "09:30", "10:30", "11:00"])(
    "agrees with listed slots for %s using independent initial state (S1)",
    async (time) => {
      const { client } = await setup({ bufferBeforeMinutes: 10, bufferAfterMinutes: 20 });
      const start = `2026-11-20T${time}:00.000Z`;
      const { slots } = await client.availability.list({
        bookingTypeId: "type",
        range: { from: "2026-11-20T09:00:00Z", to: "2026-11-20T11:01:00Z" },
      });

      if (slots.some((slot) => slot.startsAt === start)) {
        await expect(
          client.bookings.create({ ...candidate, startsAt: start }),
        ).resolves.toMatchObject({
          startsAt: start,
        });
      } else {
        await expect(
          client.bookings.create({ ...candidate, startsAt: start }),
        ).rejects.toMatchObject({
          code: "OUTSIDE_AVAILABILITY",
        });
      }
    },
  );

  it.each([
    ["conflict", "SLOT_UNAVAILABLE"],
    ["version_mismatch", "VERSION_CONFLICT"],
    ["idempotency_mismatch", "IDEMPOTENCY_KEY_REUSED"],
    ["not_found", "NOT_FOUND"],
  ] as const)("maps command %s to %s without hydration", async (reason, code) => {
    const { client, adapter } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue({ ok: false, reason });
    const get = vi.spyOn(adapter.read.bookings, "get");
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({ code });
    expect(get).not.toHaveBeenCalled();
    await expectEmpty(adapter);
  });

  it.each([
    null,
    {},
    { ok: false, reason: "future" },
    { ok: false, reason: "slug_taken" },
    { ok: true, replayed: false, bookingId: null, affected: 1 },
    { ok: true, replayed: false, bookingId: "", affected: 1 },
    { ok: true, replayed: false, bookingId: "x".repeat(256), affected: 1 },
    { ok: true, replayed: false, bookingId: "id", affected: 0 },
    { ok: true, replayed: true, bookingId: "id", affected: 1 },
    { ok: true, replayed: "false", bookingId: "id", affected: 1 },
  ])("rejects malformed or unknown command outcome %#", async (outcome) => {
    const { client, adapter } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue(outcome as CommandResult);
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it.each([false, true])(
    "hydrates the returned ID even if it differs from the generated ID (replay=%s)",
    async (replayed) => {
      const { client, adapter } = await setup();
      const original = adapter.execute.bind(adapter);
      vi.spyOn(adapter, "execute").mockImplementation(async (command: BookingCommand, options) => {
        if (command.type !== "booking.create") throw new Error("Unexpected command");
        const id = "returned-booking";
        await original(
          {
            ...command,
            booking: { ...command.booking, id },
            event: { ...command.event, bookingId: id },
          },
          options,
        );
        return { ok: true, replayed, bookingId: id, affected: replayed ? 0 : 1 };
      });
      expect((await client.bookings.create(candidate)).id).toBe("returned-booking");
    },
  );

  it("rejects success when hydration finds no booking", async () => {
    const { client, adapter } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue({
      ok: true,
      replayed: false,
      bookingId: "missing",
      affected: 1,
    });
    await expect(client.bookings.create(candidate)).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it.each(["CONCURRENCY_RETRY_EXHAUSTED", "SCHEMA_OUTDATED", "ADAPTER_ERROR"] as const)(
    "preserves thrown adapter %s",
    async (code) => {
      const { client, adapter } = await setup();
      const error = new BookingError(code, "Adapter failure");
      vi.spyOn(adapter, "execute").mockRejectedValue(error);
      await expect(client.bookings.create(candidate)).rejects.toBe(error);
      await expectEmpty(adapter);
    },
  );

  it("has one atomic winner and leaves no failed aggregate/event (C39/D7; memory only)", async () => {
    const { client, adapter } = await setup();
    const outcomes = await Promise.allSettled(
      Array.from({ length: 20 }, () => client.bookings.create(candidate)),
    );
    const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
    expect(winners).toHaveLength(1);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected")
        expect(outcome.reason).toMatchObject({ code: "SLOT_UNAVAILABLE" });
    }
    const { items } = await adapter.read.bookings.list({ tenantId, limit: 100 });
    expect(items).toHaveLength(1);
    expect(await adapter.read.events.list({ tenantId, bookingId: items[0]!.id })).toMatchObject({
      events: [expect.objectContaining({ type: "created" })],
    });
  });

  it("forwards tenant and transaction through reads, command and hydration; rollback removes event", async () => {
    const { client, adapter } = await setup();
    const spies = [
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter.read.bookings, "findBlocking"),
      vi.spyOn(adapter.read.bookings, "get"),
      vi.spyOn(adapter, "execute"),
    ];
    let id = "";
    const rollback = new Error("Rollback");
    await expect(
      adapter.transaction!(async (transaction) => {
        id = (await client.bookings.create(candidate, { transaction })).id;
        for (const spy of spies) {
          expect(spy.mock.calls[0]?.[0]).toMatchObject({ tenantId });
          expect(spy.mock.calls[0]?.[1]?.transaction).toBe(transaction);
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    await expectEmpty(adapter);
    expect(await adapter.read.events.list({ tenantId, bookingId: id })).toEqual({ events: [] });
    await expect(
      client
        .forTenant("tenant-b")
        .bookings.create({ ...candidate, tenantId } as CreateBookingInput<JsonObject>),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
