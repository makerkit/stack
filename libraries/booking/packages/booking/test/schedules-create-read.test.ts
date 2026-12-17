import { describe, expect, it, vi } from "vite-plus/test";
import type { BookingAdapter } from "../src/adapter.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";
import type { CreateScheduleInput } from "../src/namespaces/schedules.ts";

const now = "2026-02-01T00:00:00.000Z";
const input: CreateScheduleInput = {
  name: "Hours",
  timeZone: "Asia/Kolkata",
  rules: [{ weekday: 1, start: "09:00", end: "24:00" }],
};

function setup() {
  const adapter = memoryAdapter();
  let sequence = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(now) },
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant("a");
  return { adapter, client };
}

async function seedResource(adapter: BookingAdapter<MemoryTransaction>, tenantId = "a") {
  await adapter.execute({
    type: "resource.upsert",
    tenantId,
    resource: {
      id: "r",
      tenantId,
      kind: "room",
      name: "Room",
      metadata: {},
      archivedAt: null,
      defaultScheduleId: null,
      createdAt: now,
      updatedAt: now,
    },
  });
}

describe("US006 shared and atomic default schedules (ADR-0017/0020, R3/R5)", () => {
  it("creates and reads a detached shared schedule with defaults and one clock snapshot", async () => {
    const { client } = setup();
    const schedule = await client.schedules.create(input);
    expect(schedule).toEqual({
      ...input,
      id: "sch_1",
      tenantId: "a",
      resourceId: null,
      overrides: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    schedule.rules.length = 0;
    expect((await client.schedules.get({ id: schedule.id })).rules).toEqual(input.rules);
    await expect(client.forTenant("b").schedules.get({ id: schedule.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("emits one insert-only command for a resource default", async () => {
    const { adapter, client } = setup();
    await seedResource(adapter);
    const execute = vi.spyOn(adapter, "execute");
    const schedule = await client.schedules.create({ ...input, resourceId: "r", isDefault: true });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      type: "schedule.upsert",
      expectedVersion: 0,
      tenantId: "a",
      defaultForResourceId: "r",
    });
    expect(await adapter.read.resources.get({ tenantId: "a", id: "r" })).toMatchObject({
      defaultScheduleId: schedule.id,
      version: 2,
    });
  });

  it("creates a personal schedule without changing the default and preserves closed overrides", async () => {
    const { adapter, client } = setup();
    await seedResource(adapter);
    const overrides = [{ date: "2026-02-10", intervals: [] }];
    const schedule = await client.schedules.create({
      ...input,
      resourceId: "r",
      isDefault: false,
      overrides,
    });
    expect(schedule.overrides).toEqual(overrides);
    expect(await adapter.read.resources.get({ tenantId: "a", id: "r" })).toMatchObject({
      defaultScheduleId: null,
    });
  });

  it("rejects missing or cross-tenant resources before dispatch", async () => {
    const { adapter, client } = setup();
    await seedResource(adapter, "b");
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.schedules.create({ ...input, resourceId: "r", isDefault: true }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(execute).not.toHaveBeenCalled();
    expect((await client.schedules.list({})).items).toEqual([]);
  });

  it("preserves ID order, opaque cursors, filter intersection, and tenant scope", async () => {
    const { adapter, client } = setup();
    await seedResource(adapter);
    await client.schedules.create(input);
    await client.schedules.create({ ...input, resourceId: "r" });
    await client.forTenant("b").schedules.create(input);
    const first = await client.schedules.list({ limit: 1 });
    expect(first.items.map((item) => item.id)).toEqual(["sch_1"]);
    expect(first.nextCursor).toBeTypeOf("string");
    expect(
      (await client.schedules.list({ limit: 1, cursor: first.nextCursor! })).items.map(
        (item) => item.id,
      ),
    ).toEqual(["sch_2"]);
    expect((await client.schedules.list({ shared: true })).items).toHaveLength(1);
    expect((await client.schedules.list({ shared: false })).items).toHaveLength(1);
    expect((await client.schedules.list({ shared: true, resourceId: "r" })).items).toEqual([]);
    const list = vi.spyOn(adapter.read.schedules, "list");
    await client.schedules.list({});
    expect(list).toHaveBeenCalledWith({ tenantId: "a", limit: 50 }, undefined);
  });

  it.each([
    [null, "invalid_input"],
    [{ ...input, name: "" }, "invalid_field"],
    [{ ...input, resourceId: "" }, "invalid_field"],
    [{ ...input, isDefault: "yes" }, "invalid_field"],
    [{ ...input, isDefault: true }, "resource_required"],
    [{ ...input, timeZone: "invalid/zone" }, "invalid_time_zone"],
    [{ ...input, rules: null }, "invalid_field"],
    [{ ...input, rules: [null] }, "invalid_input"],
    [{ ...input, rules: [{ weekday: 8, start: "09:00", end: "10:00" }] }, "invalid_weekday"],
    [{ ...input, rules: [{ weekday: 1, start: "24:00", end: "24:00" }] }, "end_only_time"],
    [{ ...input, rules: [{ weekday: 1, start: "10:00", end: "09:00" }] }, "invalid_interval"],
    [{ ...input, rules: [{ weekday: 1, start: "09:00", end: "09:00" }] }, "empty_interval"],
    [{ ...input, overrides: [{ date: "2026-02-30", intervals: [] }] }, "invalid_date"],
    [
      {
        ...input,
        overrides: [
          { date: "2026-02-10", intervals: [] },
          { date: "2026-02-10", intervals: [] },
        ],
      },
      "duplicate_override_date",
    ],
    [
      {
        ...input,
        overrides: [{ date: "2026-02-10", intervals: [{ start: "bad", end: "24:00" }] }],
      },
      "invalid_wall_time",
    ],
  ])("rejects malformed input before commands (%j)", async (value, reason) => {
    const { adapter, client } = setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(client.schedules.create(value as CreateScheduleInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects invalid get/list inputs and pagination", async () => {
    const { client } = setup();
    await expect(client.schedules.get({ id: "" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    for (const filters of [
      { limit: 101 },
      { limit: 1.5 },
      { cursor: "" },
      { shared: "yes" },
      { resourceId: "" },
    ]) {
      await expect(client.schedules.list(filters as never)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
  });

  it("maps generated-ID collisions without overwriting the original", async () => {
    const adapter = memoryAdapter();
    const client = createBooking({
      adapter,
      clock: { now: () => new Date(now) },
      generateId: () => "sch_same",
    }).forTenant("default");
    await client.schedules.create(input);
    await expect(client.schedules.create({ ...input, name: "Other" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "entity_exists" },
    });
    expect((await client.schedules.get({ id: "sch_same" })).name).toBe("Hours");
  });

  it("passes a joined transaction to reference reads, commands, result reads and lists", async () => {
    const { adapter, client } = setup();
    await seedResource(adapter);
    const execute = vi.spyOn(adapter, "execute");
    const resourceGet = vi.spyOn(adapter.read.resources, "get");
    const scheduleGet = vi.spyOn(adapter.read.schedules, "get");
    const list = vi.spyOn(adapter.read.schedules, "list");
    await adapter.transaction!(async (transaction) => {
      const options = { transaction };
      const schedule = await client.schedules.create({ ...input, resourceId: "r" }, options);
      await client.schedules.get({ id: schedule.id }, options);
      await client.schedules.list({}, options);
      expect(execute.mock.calls[0]?.[1]).toEqual(options);
      expect(resourceGet.mock.calls[0]?.[1]).toEqual(options);
      expect(scheduleGet.mock.calls.every((call) => call[1]?.transaction === transaction)).toBe(
        true,
      );
      expect(list.mock.calls[0]?.[1]).toEqual(options);
    });
  });

  it("rejects unsupported transactions and handles failed command outcomes", async () => {
    const { adapter, client } = setup();
    const unsupported = createBooking({
      adapter: fakeAdapter,
    }).forTenant("default");
    await expect(
      unsupported.schedules.list({}, { transaction: {} as never }),
    ).rejects.toMatchObject({ details: { reason: "transaction_unsupported" } });
    const execute = vi.spyOn(adapter, "execute");
    for (const reason of ["not_found", "conflict"] as const) {
      execute.mockResolvedValueOnce({ ok: false, reason });
      await expect(client.schedules.create(input)).rejects.toMatchObject({
        code: reason === "not_found" ? "NOT_FOUND" : "ADAPTER_ERROR",
      });
    }
    execute.mockResolvedValueOnce({ ok: true, affected: 1, bookingId: null, replayed: false });
    await expect(client.schedules.create(input)).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });

  it("rolls back a joined default creation when the owner callback fails", async () => {
    const { adapter, client } = setup();
    await seedResource(adapter);
    await expect(
      adapter.transaction!(async (transaction) => {
        await client.schedules.create(
          { ...input, resourceId: "r", isDefault: true },
          { transaction },
        );
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect((await client.schedules.list({})).items).toEqual([]);
    expect(await adapter.read.resources.get({ tenantId: "a", id: "r" })).toMatchObject({
      defaultScheduleId: null,
      version: 1,
    });
  });
});
