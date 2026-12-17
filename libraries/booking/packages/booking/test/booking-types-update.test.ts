import { BookingError } from "@makerkit/booking-core";
import type { Booking, Schedule } from "@makerkit/booking-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { UpdateBookingTypeInput } from "../src/namespaces/booking-types.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const createdAt = "2026-11-16T12:00:00.000Z";
const updatedAt = "2026-11-17T12:00:00.000Z";

async function setup() {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(createdAt));
  const client = createBooking({ adapter, clock: { now: clock } }).forTenant("default");
  await client.resources.create({ id: "r", name: "Host", kind: "person" });
  await client.schedules.create({
    resourceId: "r",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
  });
  const original = await client.bookingTypes.create({
    id: "bt",
    name: "Consultation",
    slug: "visit",
    durationMinutes: 30,
    assignments: [{ resourceId: "r" }],
    metadata: { original: true },
  });
  clock.mockImplementation(() => new Date(updatedAt));
  clock.mockClear();
  return { adapter, client, clock, original };
}

async function setupSchedule(owner: string | null = null) {
  const state = await setup();
  const schedule: Omit<Schedule, "version"> = {
    id: "s",
    tenantId: "default",
    resourceId: owner,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [],
    createdAt,
    updatedAt: createdAt,
  };
  await state.adapter.execute({ type: "schedule.upsert", tenantId: "default", schedule });
  return state;
}

afterEach(() => vi.restoreAllMocks());

describe("US010 booking-type update/archive (ADR-0006/0020)", () => {
  it("patches only supplied fields, clears slug and uses one clock snapshot", async () => {
    const { adapter, client, clock, original } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    const updated = await client.bookingTypes.update({
      id: "bt",
      name: "Renamed",
      slug: null,
      durationMinutes: 45,
    });
    expect(updated).toEqual({
      ...original,
      name: "Renamed",
      slug: null,
      durationMinutes: 45,
      version: 2,
      updatedAt,
    });
    expect(clock).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ type: "bookingType.upsert", expectedVersion: 1 }),
      undefined,
    );
    expect((await client.bookingTypes.update({ id: "bt", metadata: {} })).metadata).toEqual({});
    expect(await client.bookingTypes.update({ id: "bt" })).toMatchObject({
      slotIntervalMinutes: 30,
      createdAt,
      version: 4,
    });
  });

  it("updates every configurable field without applying creation defaults", async () => {
    const { client } = await setup();
    const patch: UpdateBookingTypeInput = {
      id: "bt",
      slug: "new",
      slotIntervalMinutes: 15,
      bufferBeforeMinutes: 5,
      bufferAfterMinutes: 10,
      minNoticeMinutes: 60,
      bookingWindow: { kind: "rolling", days: 0 },
      metadata: { replacement: [1, null] },
      assignments: [{ resourceId: "r" }],
    };
    expect(await client.bookingTypes.update(patch)).toMatchObject({
      ...patch,
      assignments: [{ resourceId: "r", scheduleId: null }],
    });
  });

  it.each([null, "r"])(
    "accepts shared or same-resource replacement schedules (%s)",
    async (owner) => {
      const { client } = await setupSchedule(owner);
      expect(
        (
          await client.bookingTypes.update({
            id: "bt",
            assignments: [{ resourceId: "r", scheduleId: "s" }],
          })
        ).assignments,
      ).toEqual([{ resourceId: "r", scheduleId: "s" }]);
    },
  );

  it("validates replacement resource, schedule and inherited schedule ownership", async () => {
    const { adapter, client } = await setup();
    const other = await client.resources.create({ id: "other", name: "Other", kind: "person" });
    await adapter.execute({
      type: "schedule.upsert",
      tenantId: "default",
      schedule: {
        id: "s",
        tenantId: "default",
        resourceId: "other",
        name: "Personal",
        timeZone: "UTC",
        rules: [],
        overrides: [],
        createdAt,
        updatedAt: createdAt,
      },
    });
    const execute = vi.spyOn(adapter, "execute");
    for (const assignments of [
      [{ resourceId: "absent" }],
      [{ resourceId: "r", scheduleId: "absent" }],
    ]) {
      await expect(
        client.bookingTypes.update({
          id: "bt",
          assignments: assignments as NonNullable<UpdateBookingTypeInput["assignments"]>,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await expect(
      client.bookingTypes.update({ id: "bt", assignments: [{ resourceId: "r", scheduleId: "s" }] }),
    ).rejects.toMatchObject({ details: { reason: "schedule_resource_mismatch" } });
    const resourceRead = vi.spyOn(adapter.read.resources, "get").mockResolvedValue({
      ...other,
      id: "r",
      defaultScheduleId: "s",
    });
    await expect(
      client.bookingTypes.update({ id: "bt", assignments: [{ resourceId: "r" }] }),
    ).rejects.toMatchObject({ details: { reason: "schedule_resource_mismatch" } });
    resourceRead.mockResolvedValue({ ...other, archivedAt: createdAt });
    await expect(
      client.bookingTypes.update({ id: "bt", assignments: [{ resourceId: "other" }] }),
    ).rejects.toMatchObject({ details: { reason: "entity_archived" } });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["update", "archive"] as const)(
    "rejects stale %s without overwriting the winner (edge 6)",
    async (method) => {
      const { adapter, client, original } = await setup();
      const get = adapter.read.bookingTypes.get.bind(adapter.read.bookingTypes);
      let reads = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(adapter.read.bookingTypes, "get").mockImplementation(async (input, options) => {
        if (reads < 2) {
          reads += 1;
          if (reads === 2) release();
          await barrier;
          return structuredClone(original);
        }
        return get(input, options);
      });
      const results = await Promise.allSettled([
        client.bookingTypes.update({ id: "bt", name: "Winner" }),
        client.bookingTypes[method]({ id: "bt" }),
      ]);
      const successes = results.filter((result) => result.status === "fulfilled");
      const failures = results.filter((result) => result.status === "rejected");
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.reason).toMatchObject({ code: "VERSION_CONFLICT" });
      expect(await get({ tenantId: "default", id: "bt" })).toEqual(successes[0]!.value);
    },
  );

  it("preserves booking allocations and history after buffer edits and archive (edge 12)", async () => {
    const { adapter, client, original } = await setup();
    const startsAt = "2026-11-20T09:00:00.000Z";
    const endsAt = "2026-11-20T09:30:00.000Z";
    const booking: Booking = {
      id: "b",
      tenantId: "default",
      bookingTypeId: "bt",
      status: "confirmed",
      startsAt,
      endsAt,
      allocations: [
        {
          resourceId: "r",
          startsAt,
          endsAt,
          blockedStartsAt: "2026-11-20T08:55:00.000Z",
          blockedEndsAt: "2026-11-20T09:40:00.000Z",
        },
      ],
      attendees: [],
      metadata: {},
      version: 1,
      cancellation: null,
      createdAt,
      updatedAt: createdAt,
    };
    await adapter.execute({
      type: "booking.create",
      tenantId: "default",
      booking,
      event: {
        id: "event",
        tenantId: "default",
        bookingId: "b",
        type: "created",
        at: createdAt,
        payload: { v: 1 },
      },
      idempotency: null,
    });
    const history = await adapter.read.events.list({ tenantId: "default", bookingId: "b" });
    await client.bookingTypes.update({
      id: "bt",
      bufferBeforeMinutes: 90,
      bufferAfterMinutes: 120,
    });
    const archived = await client.bookingTypes.archive({ id: "bt" });
    expect(archived).toEqual({
      ...original,
      bufferBeforeMinutes: 90,
      bufferAfterMinutes: 120,
      archivedAt: updatedAt,
      updatedAt,
      version: 3,
    });
    expect(await adapter.read.bookings.get({ tenantId: "default", id: "b" })).toEqual(booking);
    expect(await adapter.read.events.list({ tenantId: "default", bookingId: "b" })).toEqual(
      history,
    );
    expect((await client.bookingTypes.list({})).items).toEqual([archived]);
    expect(await client.bookingTypes.get({ id: "bt" })).toEqual(archived);
    expect((await client.bookingTypes.update({ id: "bt", name: "Archived edit" })).archivedAt).toBe(
      updatedAt,
    );
  });

  it("keeps tenant scope and forwards transaction options to all reads and writes", async () => {
    const { adapter, client, original } = await setupSchedule();
    const get = vi.spyOn(adapter.read.bookingTypes, "get");
    const resources = vi.spyOn(adapter.read.resources, "get");
    const schedules = vi.spyOn(adapter.read.schedules, "get");
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      adapter.transaction!(async (transaction) => {
        const options = { transaction };
        const input = {
          id: "bt",
          tenantId: "other",
          assignments: [{ resourceId: "r", scheduleId: "s" }],
        };
        await client.bookingTypes.update(input as unknown as UpdateBookingTypeInput, options);
        await client.bookingTypes.archive({ id: "bt" }, options);
        for (const spy of [get, resources, schedules, execute]) {
          for (const call of spy.mock.calls) {
            expect(call[0]).toMatchObject({ tenantId: "default" });
            expect(call[1]).toEqual({ transaction: options.transaction });
          }
        }
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await client.bookingTypes.get({ id: "bt" })).toEqual(original);
    for (const method of ["update", "archive"] as const) {
      await expect(
        client.forTenant("other").bookingTypes[method]({ id: "bt" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });

  it.each([
    { name: null },
    { name: "" },
    { slug: "" },
    { slug: 2 },
    { durationMinutes: 0 },
    { durationMinutes: Number.MAX_SAFE_INTEGER + 1 },
    { slotIntervalMinutes: 1.5 },
    { bufferBeforeMinutes: -1 },
    { bufferAfterMinutes: null },
    { minNoticeMinutes: Infinity },
    { bookingWindow: null },
    { bookingWindow: { kind: "fixed" } },
    { bookingWindow: { kind: "rolling", days: -1 } },
    { assignments: [] },
    { assignments: [{ resourceId: "r" }, { resourceId: "r" }] },
    { assignments: [{ resourceId: "r", scheduleId: null }] },
    { metadata: null },
    { metadata: { invalid: undefined } },
  ])("rejects malformed patch %j without writes", async (patch) => {
    const { adapter, client } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.bookingTypes.update({ id: "bt", ...patch } as unknown as UpdateBookingTypeInput),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: expect.any(String), value: expect.any(String) },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["update", "archive"] as const)(
    "validates %s input and options before adapter access",
    async (method) => {
      const { adapter, client } = await setup();
      const get = vi.spyOn(adapter.read.bookingTypes, "get");
      await expect(client.bookingTypes[method](null as never)).rejects.toMatchObject({
        details: { reason: "invalid_input" },
      });
      await expect(client.bookingTypes[method]({ id: "" })).rejects.toMatchObject({
        details: { path: ["id"] },
      });
      await expect(client.bookingTypes[method]({ id: "bt" }, null as never)).rejects.toMatchObject({
        details: { path: ["options"] },
      });
      expect(get).not.toHaveBeenCalled();
      const unsupported = createBooking({ adapter: fakeAdapter }).forTenant("default");
      await expect(
        unsupported.bookingTypes[method]({ id: "bt" }, { transaction: {} } as never),
      ).rejects.toMatchObject({ details: { reason: "transaction_unsupported" } });
      await client.bookingTypes[method]({ id: "bt" }, {});
    },
  );

  it.each([
    null,
    {},
    { ok: "yes" },
    { ok: true },
    { ok: true, replayed: true, bookingId: null, affected: 1 },
    { ok: true, replayed: false, bookingId: "b", affected: 1 },
    { ok: true, replayed: false, bookingId: null, affected: 0 },
    { ok: false, reason: "future_reason" },
  ])("rejects malformed mutation outcome %j", async (result) => {
    const { adapter, client } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue(
      result as Awaited<ReturnType<typeof adapter.execute>>,
    );
    await expect(client.bookingTypes.update({ id: "bt" })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it("maps a conflict to schedule_required for an active type relying on a default", async () => {
    const { adapter, client } = await setupSchedule();
    const execute = vi
      .spyOn(adapter, "execute")
      .mockResolvedValue({ ok: false, reason: "conflict" });
    await expect(client.bookingTypes.update({ id: "bt", name: "Renamed" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "schedule_required", path: ["assignments", 0, "scheduleId"] },
    });
    // Archiving or giving every assignment its own schedule cannot conflict.
    await expect(client.bookingTypes.archive({ id: "bt" })).rejects.toMatchObject({
      details: { reason: "command_result_invalid" },
    });
    await expect(
      client.bookingTypes.update({ id: "bt", assignments: [{ resourceId: "r", scheduleId: "s" }] }),
    ).rejects.toMatchObject({ details: { reason: "command_result_invalid" } });
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("maps a disappearing reference, detects missing hydration and preserves branded errors", async () => {
    const { adapter, client, original } = await setup();
    const execute = vi
      .spyOn(adapter, "execute")
      .mockResolvedValue({ ok: false, reason: "not_found" });
    await expect(client.bookingTypes.archive({ id: "bt" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const error = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Retries exhausted");
    execute.mockRejectedValueOnce(error);
    await expect(client.bookingTypes.update({ id: "bt" })).rejects.toBe(error);
    execute.mockResolvedValue({ ok: true, replayed: false, bookingId: null, affected: 1 });
    vi.spyOn(adapter.read.bookingTypes, "get")
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(null);
    await expect(client.bookingTypes.archive({ id: "bt" })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });
});
