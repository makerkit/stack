import { BookingError } from "@makerkit/booking-core";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { UpdateScheduleInput } from "../src/namespaces/schedules.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const createdAt = "2026-02-01T00:00:00.000Z";
const updatedAt = "2026-02-02T00:00:00.000Z";

async function setup(personal = false) {
  const adapter = memoryAdapter();
  const clock = vi.fn(() => new Date(createdAt));
  let sequence = 0;
  const client = createBooking({
    adapter,
    clock: { now: clock },
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant("a");
  if (personal) {
    await client.resources.create({ id: "r", kind: "room", name: "Room" });
  }

  const schedule = await client.schedules.create({
    name: "Hours",
    timeZone: "Asia/Kolkata",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    overrides: [{ date: "2026-02-10", intervals: [] }],
    ...(personal ? { resourceId: "r", isDefault: true } : {}),
  });
  clock.mockReturnValue(new Date(updatedAt));
  clock.mockClear();

  return { adapter, client, clock, schedule };
}

describe("US007 schedule updates (ADR-0020, tenant scope R5)", () => {
  it.each([false, true])(
    "updates fields while preserving the aggregate (personal=%s)",
    async (personal) => {
      const { adapter, client, clock, schedule } = await setup(personal);
      const execute = vi.spyOn(adapter, "execute");
      const rules = [{ weekday: 2 as const, start: "00:00", end: "24:00" }];
      const updated = await client.schedules.update({
        id: schedule.id,
        name: "New hours",
        timeZone: "Europe/London",
        rules,
      });

      expect(updated).toEqual({
        ...schedule,
        name: "New hours",
        timeZone: "Europe/London",
        rules,
        version: 2,
        updatedAt,
      });
      expect(clock).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[0]).toMatchObject({
        type: "schedule.upsert",
        tenantId: "a",
        expectedVersion: 1,
        schedule: { resourceId: schedule.resourceId, overrides: schedule.overrides, createdAt },
      });
      expect(execute.mock.calls[0]?.[0]).not.toHaveProperty("defaultForResourceId");

      rules.length = 0;
      updated.overrides.length = 0;
      expect((await client.schedules.get({ id: schedule.id })).overrides).toEqual(
        schedule.overrides,
      );
      expect((await client.schedules.get({ id: schedule.id })).rules).toHaveLength(1);
      if (personal) {
        expect(await client.resources.get({ id: "r" })).toMatchObject({
          defaultScheduleId: schedule.id,
          version: 2,
        });
      }
    },
  );

  it("preserves omitted fields, accepts empty rules and guards every subsequent version", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    const renamed = await client.schedules.update({ id: schedule.id, name: "Renamed" });
    expect(renamed).toEqual({ ...schedule, name: "Renamed", updatedAt, version: 2 });
    const cleared = await client.schedules.update({ id: schedule.id, rules: [] });
    expect(cleared).toEqual({
      ...renamed,
      rules: [],
      updatedAt: "2026-02-02T00:00:00.001Z",
      version: 3,
    });
    const unchanged = await client.schedules.update({ id: schedule.id });
    expect(unchanged).toEqual({ ...cleared, updatedAt: "2026-02-02T00:00:00.002Z", version: 4 });
    expect(
      execute.mock.calls.map(
        ([command]) => "expectedVersion" in command && command.expectedVersion,
      ),
    ).toEqual([1, 2, 3]);
  });

  it("ignores fields outside the patch contract and keeps tenant scope", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      client.forTenant("b").schedules.update({ id: schedule.id, name: "Other" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.schedules.update({ id: "missing" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(execute).not.toHaveBeenCalled();

    const updated = await client.schedules.update({
      id: schedule.id,
      tenantId: "b",
      resourceId: "other",
      overrides: [],
      version: 100,
      createdAt: updatedAt,
      name: "Renamed",
    } as UpdateScheduleInput);
    expect(updated).toEqual({ ...schedule, name: "Renamed", version: 2, updatedAt });
  });

  it.each([
    [null, "invalid_input", []],
    [{ id: "" }, "invalid_field", ["id"]],
    [{ name: "" }, "invalid_field", ["name"]],
    [{ name: null }, "invalid_field", ["name"]],
    [{ timeZone: "invalid/zone" }, "invalid_time_zone", ["timeZone"]],
    [{ rules: null }, "invalid_field", ["rules"]],
    [{ rules: [null] }, "invalid_input", ["rules", 0]],
    [
      { rules: [{ weekday: 0, start: "09:00", end: "10:00" }] },
      "invalid_weekday",
      ["rules", 0, "weekday"],
    ],
    [
      { rules: [{ weekday: 1, start: "24:00", end: "24:00" }] },
      "end_only_time",
      ["rules", 0, "start"],
    ],
    [{ rules: [{ weekday: 1, start: "10:00", end: "09:00" }] }, "invalid_interval", ["rules", 0]],
  ])("rejects invalid patches before reads or commands (%j)", async (patch, reason, path) => {
    const { adapter, client, schedule } = await setup();
    const get = vi.spyOn(adapter.read.schedules, "get");
    const execute = vi.spyOn(adapter, "execute");
    const input = patch === null ? null : { id: schedule.id, ...patch };
    await expect(client.schedules.update(input as UpdateScheduleInput)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, value: expect.any(String), path },
    });
    expect(get).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("allows exactly one concurrent patch from the same loaded version without retrying", async () => {
    const { adapter, client, schedule } = await setup();
    const originalGet = adapter.read.schedules.get.bind(adapter.read.schedules);
    let releaseReads = () => {};
    const bothLoaded = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    let reads = 0;
    vi.spyOn(adapter.read.schedules, "get").mockImplementation(async (input, options) => {
      const loaded = await originalGet(input, options);
      reads += 1;
      if (reads <= 2) {
        if (reads === 2) releaseReads();
        await bothLoaded;
      }
      return loaded;
    });
    const execute = vi.spyOn(adapter, "execute");
    const results = await Promise.allSettled([
      client.schedules.update({ id: schedule.id, name: "Winner" }),
      client.schedules.update({ id: schedule.id, timeZone: "Europe/London" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toEqual([
      { status: "rejected", reason: expect.objectContaining({ code: "VERSION_CONFLICT" }) },
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
    for (const [command] of execute.mock.calls) {
      expect(command).toMatchObject({ expectedVersion: 1 });
    }
    const winner = results.find((result) => result.status === "fulfilled");
    expect(await client.schedules.get({ id: schedule.id })).toEqual(winner?.value);
  });

  it("protects overrides changed between the aggregate read and dispatch", async () => {
    const { adapter, client, schedule } = await setup();
    const originalExecute = adapter.execute.bind(adapter);
    const overrides = [{ date: "2026-02-11", intervals: [] }];
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await originalExecute(
        {
          type: "schedule.upsert",
          tenantId: "a",
          expectedVersion: schedule.version,
          schedule: { ...schedule, overrides: [...schedule.overrides, ...overrides] },
        },
        options,
      );
      return originalExecute(command, options);
    });
    await expect(client.schedules.update({ id: schedule.id, name: "Stale" })).rejects.toMatchObject(
      { code: "VERSION_CONFLICT" },
    );
    expect(await client.schedules.get({ id: schedule.id })).toMatchObject({
      name: schedule.name,
      version: 2,
      overrides: [...schedule.overrides, ...overrides],
    });
  });

  it("passes joined scope to both reads and commands and rolls back with its owner", async () => {
    const { adapter, client, schedule } = await setup();
    const get = vi.spyOn(adapter.read.schedules, "get");
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      adapter.transaction!(async (transaction) => {
        const options = { transaction };
        expect(
          await client.schedules.update({ id: schedule.id, name: "Temporary" }, options),
        ).toMatchObject({ name: "Temporary", version: 2 });
        expect(get).toHaveBeenCalledTimes(2);
        expect(get.mock.calls.every((call) => call[1]?.transaction === transaction)).toBe(true);
        expect(execute.mock.calls[0]?.[1]).toEqual(options);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
  });

  it("rejects invalid options and unsupported transactions before reading", async () => {
    const client = createBooking({ adapter: fakeAdapter }).forTenant("default");
    await expect(
      client.schedules.update({ id: "s" }, { transaction: {} as never }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "transaction_unsupported" },
    });
    await expect(client.schedules.update({ id: "s" }, null as never)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_input" },
    });
  });

  it.each([
    ["not_found", "NOT_FOUND"],
    ["version_mismatch", "VERSION_CONFLICT"],
    ["conflict", "ADAPTER_ERROR"],
  ] as const)("maps %s command failures to %s", async (reason, code) => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValueOnce({ ok: false, reason });
    await expect(client.schedules.update({ id: schedule.id })).rejects.toMatchObject({ code });
  });

  it.each([
    null,
    {},
    { ok: "yes" },
    { ok: true, affected: 0, bookingId: null, replayed: false },
    { ok: true, affected: 1, bookingId: "bk_other", replayed: false },
    { ok: true, affected: 1, bookingId: null, replayed: true },
  ])("rejects malformed command results (%j)", async (result) => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValueOnce(result as CommandResult);
    await expect(client.schedules.update({ id: schedule.id })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it("rejects a missing hydrated result and preserves branded adapter errors", async () => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter.read.schedules, "get")
      .mockResolvedValueOnce(schedule)
      .mockResolvedValueOnce(null);
    await expect(client.schedules.update({ id: schedule.id })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
    });
    const error = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Retry exhausted");
    vi.spyOn(adapter, "execute").mockRejectedValueOnce(error);
    await expect(client.schedules.update({ id: schedule.id })).rejects.toBe(error);
  });
});
