import { BookingError } from "@makerkit/booking-core";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { SetScheduleOverridesInput } from "../src/namespaces/schedules.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

async function setup() {
  const adapter = memoryAdapter();
  let sequence = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2026-02-01T00:00:00.000Z") },
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant("a");
  const schedule = await client.schedules.create({
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    overrides: [
      { date: "2026-02-10", intervals: [{ start: "10:00", end: "12:00" }] },
      { date: "2026-02-11", intervals: [] },
    ],
  });
  return { adapter, client, schedule };
}

describe("US008 schedule overrides and deletion (ADR-0020, R3/R5)", () => {
  it("C3/D3 replaces submitted dates, closes a date, and preserves other configuration", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    const overrides = [
      { date: "2026-02-10", intervals: [] },
      { date: "2026-02-12", intervals: [{ start: "00:00", end: "24:00" }] },
    ];
    const updated = await client.schedules.setOverrides({ id: schedule.id, overrides });
    expect(updated).toEqual({
      ...schedule,
      version: 2,
      updatedAt: expect.any(String),
      overrides: [overrides[0], schedule.overrides[1], overrides[1]],
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        type: "schedule.setOverrides",
        updatedAt: "2026-02-01T00:00:00.000Z",
        tenantId: "a",
        scheduleId: schedule.id,
        overrides,
        expectedVersion: 1,
      },
      undefined,
    );
    overrides[1]!.intervals.length = 0;
    updated.overrides.length = 0;
    expect((await client.schedules.get({ id: schedule.id })).overrides).toHaveLength(3);
    expect((await client.schedules.get({ id: schedule.id })).overrides[2]?.intervals).toHaveLength(
      1,
    );
  });

  it("keeps dates on empty input while bumping the version", async () => {
    const { client, schedule } = await setup();
    expect(await client.schedules.setOverrides({ id: schedule.id, overrides: [] })).toMatchObject({
      overrides: schedule.overrides,
      version: 2,
    });
  });

  it.each([
    [null, "invalid_input"],
    [{ id: "", overrides: [] }, "invalid_field"],
    [{ overrides: null }, "invalid_field"],
    [{ overrides: [{ date: "2026-02-30", intervals: [] }] }, "invalid_date"],
    [
      {
        overrides: [
          { date: "2026-02-10", intervals: [] },
          { date: "2026-02-10", intervals: [] },
        ],
      },
      "duplicate_override_date",
    ],
    [
      { overrides: [{ date: "2026-02-10", intervals: [{ start: "24:00", end: "24:00" }] }] },
      "end_only_time",
    ],
    [
      { overrides: [{ date: "2026-02-10", intervals: [{ start: "12:00", end: "11:00" }] }] },
      "invalid_interval",
    ],
    [
      { overrides: [{ date: "2026-02-10", intervals: [{ start: "12:00", end: "12:00" }] }] },
      "empty_interval",
    ],
  ])("C6–C9/D4 rejects invalid overrides before reads or execution (%j)", async (patch, reason) => {
    const { adapter, client, schedule } = await setup();
    const get = vi.spyOn(adapter.read.schedules, "get");
    const execute = vi.spyOn(adapter, "execute");
    const input = patch === null ? null : { id: schedule.id, ...patch };
    await expect(
      client.schedules.setOverrides(input as SetScheduleOverridesInput),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, value: expect.any(String), path: expect.any(Array) },
    });
    expect(get).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects a stale version without overwriting the winning overrides or retrying", async () => {
    const { adapter, client, schedule } = await setup();
    const originalExecute = adapter.execute.bind(adapter);
    const winner = [{ date: "2026-02-13", intervals: [] }];
    const execute = vi
      .spyOn(adapter, "execute")
      .mockImplementationOnce(async (command, options) => {
        await originalExecute(
          {
            type: "schedule.setOverrides",
            updatedAt: "2026-02-01T00:00:00.000Z",
            tenantId: "a",
            scheduleId: schedule.id,
            overrides: winner,
            expectedVersion: 1,
          },
          options,
        );
        return originalExecute(command, options);
      });
    await expect(
      client.schedules.setOverrides({ id: schedule.id, overrides: [] }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await client.schedules.get({ id: schedule.id })).toMatchObject({
      version: 2,
      overrides: [...schedule.overrides, ...winner],
    });
  });

  it("cannot delete a schedule edited after the service read it", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = adapter.execute.bind(adapter);
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await client.schedules.update({ id: schedule.id, name: "Edited" });
      return execute(command, options);
    });

    await expect(client.schedules.delete({ id: schedule.id })).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(await client.schedules.get({ id: schedule.id })).toMatchObject({
      name: "Edited",
      version: 2,
    });
  });

  it("advances updatedAt on removal and replacement even when the clock stands still", async () => {
    const { client, schedule } = await setup();
    const id = schedule.id;
    const added = await client.schedules.setOverrides({ id, overrides: [] });
    const removed = await client.schedules.removeOverrides({ id, dates: ["2026-02-10"] });
    const renamed = await client.schedules.update({ id, name: "New hours" });
    expect(Date.parse(removed.updatedAt)).toBe(Date.parse(added.updatedAt) + 1);
    expect(Date.parse(renamed.updatedAt)).toBe(Date.parse(removed.updatedAt) + 1);
    expect(await client.schedules.get({ id })).toEqual(renamed);
  });

  it("deletes an unused schedule and returns its prior aggregate", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    expect(await client.schedules.delete({ id: schedule.id })).toEqual(schedule);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        type: "schedule.delete",
        tenantId: "a",
        scheduleId: schedule.id,
        expectedVersion: schedule.version,
      },
      undefined,
    );
    await expect(client.schedules.get({ id: schedule.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it.each(["default", "assignment"])(
    "rejects deletion referenced by a resource %s",
    async (reference) => {
      const { client, schedule } = await setup();
      await client.resources.create({
        id: "r",
        kind: "room",
        name: "Room",
      });
      if (reference === "default") {
        await client.resources.update({ id: "r", defaultScheduleId: schedule.id });
      }
      if (reference === "assignment") {
        await client.bookingTypes.create({
          name: "Visit",
          durationMinutes: 30,
          assignments: [{ resourceId: "r", scheduleId: schedule.id }],
        });
      }
      await expect(client.schedules.delete({ id: schedule.id })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "schedule_in_use", value: "string", path: ["id"] },
      });
      expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
    },
  );

  it.each(["delete", "setOverrides"] as const)(
    "keeps %s tenant-scoped and handles missing schedules",
    async (method) => {
      const { adapter, client, schedule } = await setup();
      const execute = vi.spyOn(adapter, "execute");
      await expect(
        client.forTenant("b").schedules[method]({ id: schedule.id, overrides: [] }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        client.schedules[method]({ id: "missing", overrides: [] }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(execute).not.toHaveBeenCalled();
      expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
    },
  );

  it.each(["delete", "setOverrides"] as const)(
    "forwards joined options for %s and rolls back with its owner",
    async (method) => {
      const { adapter, client, schedule } = await setup();
      const get = vi.spyOn(adapter.read.schedules, "get");
      const execute = vi.spyOn(adapter, "execute");
      await expect(
        adapter.transaction!(async (transaction) => {
          await client.schedules[method]({ id: schedule.id, overrides: [] }, { transaction });
          expect(get.mock.calls.every((call) => call[1]?.transaction === transaction)).toBe(true);
          expect(execute.mock.calls[0]?.[1]?.transaction).toBe(transaction);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
    },
  );

  it.each(["delete", "setOverrides"] as const)("validates %s input and options", async (method) => {
    const client = createBooking({ adapter: fakeAdapter }).forTenant("default");
    await expect(client.schedules[method]({ id: "", overrides: [] })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(client.schedules[method](null as never)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      client.schedules[method]({ id: "s", overrides: [] }, { transaction: {} as never }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "transaction_unsupported" },
    });
  });

  it.each(["delete", "setOverrides"] as const)(
    "maps %s failure results and preserves branded errors",
    async (method) => {
      const { adapter, client, schedule } = await setup();
      const execute = vi.spyOn(adapter, "execute");
      for (const [reason, code] of [
        ["not_found", "NOT_FOUND"],
        ["version_mismatch", "VERSION_CONFLICT"],
      ] as const) {
        execute.mockResolvedValueOnce({ ok: false, reason });
        await expect(
          client.schedules[method]({ id: schedule.id, overrides: [] }),
        ).rejects.toMatchObject({ code });
      }
      for (const result of [
        null,
        {
          get ok() {
            throw new Error("adapter accessor");
          },
        },
        {},
        { ok: true, affected: 0, bookingId: null, replayed: false },
        { ok: false, reason: "unknown" },
      ]) {
        execute.mockResolvedValueOnce(result as CommandResult);
        await expect(
          client.schedules[method]({ id: schedule.id, overrides: [] }),
        ).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "command_result_invalid" },
        });
      }
      const error = new BookingError("CONCURRENCY_RETRY_EXHAUSTED", "Retry exhausted");
      execute.mockRejectedValueOnce(error);
      await expect(client.schedules[method]({ id: schedule.id, overrides: [] })).rejects.toBe(
        error,
      );
    },
  );

  it("rejects a missing aggregate after successful override execution", async () => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter.read.schedules, "get")
      .mockResolvedValueOnce(schedule)
      .mockResolvedValueOnce(null);
    await expect(
      client.schedules.setOverrides({ id: schedule.id, overrides: [] }),
    ).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });
});
