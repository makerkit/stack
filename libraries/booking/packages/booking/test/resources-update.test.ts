import { BookingError } from "@makerkit/booking-core";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import type { ArchiveResourceInput, UpdateResourceInput } from "../src/namespaces/resources.ts";
import type { OperationOptions } from "../src/options.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const createdAt = "2026-02-01T00:00:00.000Z";
const updatedAt = "2026-02-02T12:00:00.000Z";
const fields = { kind: "room", name: "Meeting room", metadata: { nested: [1] } };

async function setup() {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(createdAt));
  const client = createBooking({ adapter, clock: { now: clock } }).forTenant("a");
  const resource = await client.resources.create({ id: "r", ...fields });
  clock.mockImplementation(() => new Date(updatedAt));
  clock.mockClear();

  return { adapter, clock, client, resource };
}

describe("US005 resource update/archive (ADR-0007/0017/0020; R3/R5; edges 6/12)", () => {
  it("patches supplied fields, preserves creation data and sends the loaded version", async () => {
    const { adapter, client, clock, resource } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    const input = { id: "r", name: "Renamed", tenantId: "intruder", archivedAt: updatedAt };
    const updated = await client.resources.update(input);

    expect(updated).toEqual({ ...resource, name: "Renamed", updatedAt, version: 2 });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        type: "resource.upsert",
        tenantId: "a",
        expectedVersion: 1,
        resource: {
          id: "r",
          tenantId: "a",
          ...fields,
          name: "Renamed",
          defaultScheduleId: null,
          archivedAt: null,
          createdAt,
          updatedAt,
        },
      },
      undefined,
    );
    expect(clock).toHaveBeenCalledTimes(1);

    const metadata = { changed: [2] };
    const replaced = await client.resources.update({ id: "r", kind: "desk", metadata });
    metadata.changed.push(3);
    expect(replaced).toMatchObject({ name: "Renamed", kind: "desk", metadata: { changed: [2] } });
    expect((await client.resources.get({ id: "r" })).metadata).toEqual({ changed: [2] });
    expect(await client.resources.update({ id: "r" })).toEqual({ ...replaced, version: 4 });
  });

  it("accepts shared and same-resource defaults and clears with null", async () => {
    const { client, adapter } = await setup();
    const shared = await client.schedules.create({ name: "Shared", timeZone: "UTC", rules: [] });
    const personal = await client.schedules.create({
      resourceId: "r",
      name: "Personal",
      timeZone: "UTC",
      rules: [],
    });
    const read = vi.spyOn(adapter.read.schedules, "get");
    expect(await client.resources.update({ id: "r", defaultScheduleId: shared.id })).toMatchObject({
      defaultScheduleId: shared.id,
    });
    expect(
      await client.resources.update({ id: "r", defaultScheduleId: personal.id }),
    ).toMatchObject({
      defaultScheduleId: personal.id,
    });
    expect(read).toHaveBeenLastCalledWith({ tenantId: "a", id: personal.id }, undefined);
    read.mockClear();
    expect(await client.resources.update({ id: "r", defaultScheduleId: null })).toMatchObject({
      defaultScheduleId: null,
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects another resource's personal schedule and absent/cross-tenant defaults before writes", async () => {
    const { adapter, client, resource } = await setup();
    await client.resources.create({ id: "other", ...fields });
    const personal = await client.schedules.create({
      resourceId: "other",
      name: "Other",
      timeZone: "UTC",
      rules: [],
    });
    const foreign = await client.forTenant("b").schedules.create({
      name: "Foreign",
      timeZone: "UTC",
      rules: [],
    });
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.resources.update({ id: "r", defaultScheduleId: personal.id }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: {
        reason: "schedule_resource_mismatch",
        value: "string",
        path: ["defaultScheduleId"],
      },
    });
    for (const defaultScheduleId of ["missing", foreign.id]) {
      await expect(client.resources.update({ id: "r", defaultScheduleId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
    expect(execute).not.toHaveBeenCalled();
    expect(await client.resources.get({ id: "r" })).toEqual(resource);
  });

  it("archives referenced resources without removing configuration or clearing archive on later patches", async () => {
    const { client, adapter, clock } = await setup();
    const schedule = await client.schedules.create({
      resourceId: "r",
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [],
    });
    const bookingType = await client.bookingTypes.create({
      name: "Meeting",
      durationMinutes: 30,
      assignments: [{ resourceId: "r" }],
    });
    const before = await client.resources.get({ id: "r" });
    const execute = vi.spyOn(adapter, "execute");
    clock.mockClear();
    const archived = await client.resources.archive({ id: "r" });
    expect(archived).toEqual({
      ...before,
      archivedAt: updatedAt,
      updatedAt,
      version: before.version + 1,
    });
    expect(clock).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "resource.upsert", expectedVersion: before.version }),
      undefined,
    );
    expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
    expect(await client.bookingTypes.get({ id: bookingType.id })).toEqual(bookingType);
    expect((await client.resources.list({})).items).toEqual([archived]);
    expect(await client.resources.update({ id: "r", name: "Archived room" })).toMatchObject({
      archivedAt: updatedAt,
      defaultScheduleId: schedule.id,
      metadata: fields.metadata,
    });
  });

  it.each(["update", "archive"] as const)(
    "rejects a racing stale %s without retrying (edge 6)",
    async (method) => {
      const { adapter, client } = await setup();
      const originalGet = adapter.read.resources.get.bind(adapter.read.resources);
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      vi.spyOn(adapter.read.resources, "get").mockImplementation(async (input, options) => {
        const snapshot = await originalGet(input, options);
        reads += 1;
        if (reads <= 2) {
          if (reads === 2) {
            release();
          }
          await barrier;
        }
        return snapshot;
      });
      const execute = vi.spyOn(adapter, "execute");
      const results = await Promise.allSettled([
        client.resources.update({ id: "r", name: "Winner candidate" }),
        client.resources[method]({ id: "r", kind: "desk" }),
      ]);
      const winners = results.filter((result) => result.status === "fulfilled");
      const losers = results.filter((result) => result.status === "rejected");
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]?.reason).toMatchObject({ code: "VERSION_CONFLICT" });
      expect(execute).toHaveBeenCalledTimes(2);
      for (const [command] of execute.mock.calls) {
        expect(command).toMatchObject({ type: "resource.upsert", expectedVersion: 1 });
      }
      expect(await client.resources.get({ id: "r" })).toEqual(winners[0]?.value);
    },
  );

  it("uses one transaction for resource/schedule reads, writes and hydration, with owner rollback", async () => {
    const { adapter, client, resource } = await setup();
    const get = vi.spyOn(adapter.read.resources, "get");
    const scheduleGet = vi.spyOn(adapter.read.schedules, "get");
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      adapter.transaction!(async (transaction) => {
        const options = { transaction };
        const schedule = await client.schedules.create(
          { name: "Tx hours", timeZone: "UTC", rules: [] },
          options,
        );
        await client.resources.update({ id: "r", defaultScheduleId: schedule.id }, options);
        expect(scheduleGet).toHaveBeenLastCalledWith({ tenantId: "a", id: schedule.id }, options);
        const archived = await client.resources.archive({ id: "r" }, options);
        expect(archived).toMatchObject({
          version: 3,
          defaultScheduleId: schedule.id,
          archivedAt: updatedAt,
        });
        expect(get).toHaveBeenLastCalledWith({ tenantId: "a", id: "r" }, options);
        expect(execute).toHaveBeenLastCalledWith(
          expect.objectContaining({ expectedVersion: 2 }),
          options,
        );
        expect(await client.resources.get({ id: "r" })).toEqual(resource);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await client.resources.get({ id: "r" })).toEqual(resource);
  });

  it.each(["update", "archive"] as const)(
    "keeps %s tenant-scoped and returns NOT_FOUND for absent resources",
    async (method) => {
      const { client, adapter } = await setup();
      const execute = vi.spyOn(adapter, "execute");
      await expect(client.resources[method]({ id: "missing" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(client.forTenant("b").resources[method]({ id: "r" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    [],
    { id: "" },
    { id: "r", name: null },
    { id: "r", name: "" },
    { id: "r", kind: 2 },
    { id: "r", kind: "" },
    { id: "r", defaultScheduleId: "" },
    { id: "r", defaultScheduleId: 2 },
    { id: "r", metadata: null },
    { id: "r", metadata: { invalid: undefined } },
  ])("rejects invalid patches before dispatch: %j", async (input) => {
    const { client, adapter } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(client.resources.update(input as UpdateResourceInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([null, [], { id: "" }])("rejects invalid archive inputs: %j", async (input) => {
    const { client } = await setup();
    await expect(client.resources.archive(input as ArchiveResourceInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it.each(["update", "archive"] as const)(
    "validates %s options and clock before writes",
    async (method) => {
      const { adapter, client } = await setup();
      await expect(
        client.resources[method](
          { id: "r" },
          null as unknown as OperationOptions<MemoryTransaction>,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      const unsupported = createBooking({ adapter: fakeAdapter }).forTenant("default");
      await expect(
        unsupported.resources[method]({ id: "r" }, { transaction: {} } as OperationOptions<never>),
      ).rejects.toMatchObject({
        details: { reason: "transaction_unsupported" },
      });
      const badClock = createBooking({ adapter, clock: { now: () => new Date(NaN) } }).forTenant(
        "default",
      );
      await expect(badClock.resources[method]({ id: "r" })).rejects.toMatchObject({
        details: { reason: "invalid_clock" },
      });
      expect(await client.resources[method]({ id: "r" }, {})).toMatchObject({ version: 2 });
    },
  );

  it.each([
    null,
    { ok: false, reason: "unknown" },
    { ok: false, reason: "conflict" },
    { ok: "yes" },
    { ok: true, replayed: true, bookingId: null, affected: 1 },
    { ok: true, replayed: false, bookingId: "unexpected", affected: 1 },
    { ok: true, replayed: false, bookingId: null, affected: 0 },
  ])("rejects malformed update command results: %j", async (result) => {
    const { adapter, client } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValueOnce(result as CommandResult);
    await expect(client.resources.update({ id: "r" })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it("rejects missing hydration, maps missing references and preserves adapter errors", async () => {
    const { adapter, client, resource } = await setup();
    const get = vi.spyOn(adapter.read.resources, "get");
    get.mockResolvedValueOnce(resource).mockResolvedValueOnce(null);
    await expect(client.resources.archive({ id: "r" })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
    const execute = vi.spyOn(adapter, "execute");
    execute.mockResolvedValueOnce({ ok: false, reason: "not_found" });
    await expect(client.resources.update({ id: "r" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const failure = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "No retry remains");
    execute.mockRejectedValueOnce(failure);
    await expect(client.resources.update({ id: "r" })).rejects.toBe(failure);
  });
});

/** A resource whose default schedule a booking type uses through a schedule-less assignment. */
async function setupDependentType() {
  const adapter = memoryAdapter();
  const client = createBooking({ adapter }).forTenant("tenant");
  const room = await client.resources.create({ kind: "room", name: "Studio" });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
  });
  const type = await client.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: room.id }],
  });
  return { adapter, client, room, type };
}

const scheduleRequired = () => ({
  code: "VALIDATION_FAILED",
  details: { reason: "schedule_required", path: ["defaultScheduleId"] },
});

describe("schedule_required when clearing a resource's default schedule", () => {
  it("reports a duplicate id even when an active type uses the resource default", async () => {
    const { client, room } = await setupDependentType();
    const before = await client.resources.get({ id: room.id });
    await expect(
      client.resources.create({ id: room.id, kind: "room", name: "Retry" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { reason: "entity_exists" } });
    expect(await client.resources.get({ id: room.id })).toEqual(before);
  });

  it("lets an archived type release its explicit schedule without a replacement default", async () => {
    const { client, room, type } = await setupDependentType();
    const id = (await client.resources.get({ id: room.id })).defaultScheduleId!;
    await client.bookingTypes.update({
      id: type.id,
      assignments: [{ resourceId: room.id, scheduleId: id }],
    });
    await client.resources.update({ id: room.id, defaultScheduleId: null });
    await client.bookingTypes.archive({ id: type.id });
    await expect(
      client.bookingTypes.update({
        id: type.id,
        assignments: [{ resourceId: room.id, scheduleId: "missing" }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await client.bookingTypes.update({ id: type.id, assignments: [{ resourceId: room.id }] });
    expect(await client.schedules.delete({ id })).toMatchObject({ id });
  });

  it("releases one archived schedule while keeping another and rejects new archived assignments", async () => {
    const { client, room, type } = await setupDependentType();
    const id = (await client.resources.get({ id: room.id })).defaultScheduleId!;
    const retained = await client.resources.create({ kind: "room", name: "Retained" });
    const schedule = await client.schedules.create({
      name: "Retained hours",
      timeZone: "UTC",
      rules: [],
    });
    const unchanged = { resourceId: retained.id, scheduleId: schedule.id };
    await client.bookingTypes.update({
      id: type.id,
      assignments: [{ resourceId: room.id, scheduleId: id }, unchanged],
    });
    await client.resources.update({ id: room.id, defaultScheduleId: null });
    await client.bookingTypes.archive({ id: type.id });
    await client.resources.archive({ id: room.id });
    await client.resources.archive({ id: retained.id });
    const other = await client.resources.create({ kind: "room", name: "Other" });
    await client.resources.archive({ id: other.id });
    await expect(
      client.bookingTypes.update({ id: type.id, assignments: [{ resourceId: other.id }] }),
    ).rejects.toMatchObject({ details: { reason: "entity_archived" } });
    const updated = await client.bookingTypes.update({
      id: type.id,
      assignments: [{ resourceId: room.id }, unchanged],
    });
    expect(updated.assignments).toContainEqual(unchanged);
    expect(await client.schedules.delete({ id })).toMatchObject({ id });
  });

  it("refuses to clear a default schedule an active assignment depends on", async () => {
    const { adapter, client, room } = await setupDependentType();
    vi.spyOn(adapter.read.bookingTypes, "list").mockRejectedValue(
      new Error("unrelated listing unavailable"),
    );

    await expect(
      client.resources.update({ id: room.id, defaultScheduleId: null }),
    ).rejects.toMatchObject(scheduleRequired());
    expect((await client.resources.get({ id: room.id })).defaultScheduleId).not.toBeNull();
  });

  it("clears it once the dependent type is archived or has its own schedule", async () => {
    const archived = await setupDependentType();
    await archived.client.bookingTypes.archive({ id: archived.type.id });
    await expect(
      archived.client.resources.update({ id: archived.room.id, defaultScheduleId: null }),
    ).resolves.toMatchObject({ defaultScheduleId: null });

    const own = await setupDependentType();
    const schedule = await own.client.schedules.create({
      resourceId: own.room.id,
      name: "Own",
      timeZone: "UTC",
      rules: [],
    });
    await own.client.bookingTypes.update({
      id: own.type.id,
      assignments: [{ resourceId: own.room.id, scheduleId: schedule.id }],
    });
    await expect(
      own.client.resources.update({ id: own.room.id, defaultScheduleId: null }),
    ).resolves.toMatchObject({ defaultScheduleId: null });
  });

  it("refuses a booking type created concurrently with clearing the default it relies on", async () => {
    const adapter = memoryAdapter();
    const client = createBooking({ adapter }).forTenant("a");
    const room = await client.resources.create({ kind: "room", name: "Studio" });
    await client.schedules.create({
      resourceId: room.id,
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    });

    // Both services pass their checks before either write lands; the type's write is last.
    const [clear, create] = await Promise.allSettled([
      client.resources.update({ id: room.id, defaultScheduleId: null }),
      client.bookingTypes.create({
        name: "Visit",
        durationMinutes: 30,
        assignments: [{ resourceId: room.id }],
      }),
    ]);

    expect(clear).toMatchObject({ status: "fulfilled", value: { defaultScheduleId: null } });
    expect(create).toMatchObject({
      status: "rejected",
      reason: {
        code: "VALIDATION_FAILED",
        details: { reason: "schedule_required", path: ["assignments", 0, "scheduleId"] },
      },
    });
    await expect(client.bookingTypes.list()).resolves.toMatchObject({ items: [] });
  });

  it("refuses inside the booking type write when its resource has no default schedule", async () => {
    const adapter = memoryAdapter();
    const client = createBooking({ adapter }).forTenant("a");
    const room = await client.resources.create({ kind: "room", name: "Studio" });
    // The service's read sees a default, as if it were cleared concurrently.
    vi.spyOn(adapter.read.resources, "get").mockResolvedValueOnce({
      ...room,
      defaultScheduleId: "s",
    });
    vi.spyOn(adapter.read.schedules, "get").mockResolvedValueOnce({
      id: "s",
      tenantId: "a",
      resourceId: null,
      name: "Hours",
      timeZone: "UTC",
      rules: [],
      overrides: [],
      createdAt,
      updatedAt: createdAt,
      version: 1,
    });
    const execute = vi.spyOn(adapter, "execute");

    await expect(
      client.bookingTypes.create({
        name: "Visit",
        durationMinutes: 30,
        assignments: [{ resourceId: room.id }],
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "schedule_required", path: ["assignments", 0, "scheduleId"] },
    });
    expect(await execute.mock.results[0]?.value).toEqual({ ok: false, reason: "conflict" });
  });
});
