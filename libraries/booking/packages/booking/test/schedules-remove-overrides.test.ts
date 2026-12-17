import { describe, expect, it, vi } from "vite-plus/test";
import { expandSchedule } from "@makerkit/booking-core";
import { createBooking } from "../src/index.ts";
import type { RemoveScheduleOverridesInput } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";

const sparseDates: string[] = [];
sparseDates.length = 1;

async function setup() {
  const adapter = memoryAdapter();
  const client = createBooking({ adapter }).forTenant("a");
  const schedule = await client.schedules.create({
    name: "Local hours",
    timeZone: "Asia/Tokyo",
    rules: [{ weekday: 1, start: "09:00", end: "10:00" }],
    overrides: [
      { date: "2026-02-09", intervals: [] },
      { date: "2026-02-16", intervals: [{ start: "11:00", end: "12:00" }] },
      { date: "2026-02-23", intervals: [] },
    ],
  });
  return { adapter, client, schedule };
}

describe("schedule override removal (ADR-0012, R3/R5)", () => {
  it("restores weekly hours on closed and customized local dates, retaining other dates", async () => {
    const { client, schedule } = await setup();
    const input = { id: schedule.id, dates: ["2026-02-09", "2026-02-16"] };
    const updated = await client.schedules.removeOverrides(input);
    expect(updated).toEqual({
      ...schedule,
      version: 2,
      updatedAt: expect.any(String),
      overrides: [schedule.overrides[2]],
    });
    for (const date of input.dates) {
      expect(
        expandSchedule({
          schedule: updated,
          range: { from: `${date}T00:00:00Z`, to: `${date}T15:00:00Z` },
        }).intervals,
      ).toEqual([{ startsAt: `${date}T00:00:00.000Z`, endsAt: `${date}T01:00:00.000Z` }]);
    }
    updated.overrides.length = 0;
    input.dates.push("2026-02-23");
    expect((await client.schedules.get({ id: schedule.id })).overrides).toEqual([
      schedule.overrides[2],
    ]);
  });

  it("accepts repeated/absent dates and empty lists, incrementing the version each time", async () => {
    const { client, schedule } = await setup();
    const dates = ["2026-02-09", "2026-02-09", "2026-02-10"];
    await client.schedules.removeOverrides({ id: schedule.id, dates });
    const repeated = await client.schedules.removeOverrides({ id: schedule.id, dates });
    const empty = await client.schedules.removeOverrides({ id: schedule.id, dates: [] });
    expect(repeated).toMatchObject({ version: 3, overrides: schedule.overrides.slice(1) });
    expect(empty).toMatchObject({ version: 4, overrides: repeated.overrides });
  });

  it.each([
    null,
    {},
    { id: "", dates: [] },
    { dates: null },
    { dates: ["2026-02-30"] },
    { dates: [12] },
    { dates: sparseDates },
    { dates: Array(100_001).fill("2026-02-09") },
  ])("rejects invalid input before reading or writing (%#)", async (patch) => {
    const { adapter, client, schedule } = await setup();
    const get = vi.spyOn(adapter.read.schedules, "get");
    const execute = vi.spyOn(adapter, "execute");
    const input = patch === null ? null : { id: schedule.id, ...patch };
    await expect(
      client.schedules.removeOverrides(input as RemoveScheduleOverridesInput),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(get).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("is tenant-scoped and cannot recreate a missing schedule", async () => {
    const { client, schedule } = await setup();
    await expect(
      client.forTenant("b").schedules.removeOverrides({ id: schedule.id, dates: [] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      client.schedules.removeOverrides({ id: "missing", dates: [] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
  });

  it("rejects a concurrent edit without overwriting the winning configuration", async () => {
    const { adapter, client, schedule } = await setup();
    const execute = adapter.execute.bind(adapter);
    vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
      await execute(
        {
          type: "schedule.setOverrides",
          tenantId: "a",
          scheduleId: schedule.id,
          expectedVersion: 1,
          updatedAt: schedule.updatedAt,
          overrides: [{ date: "2026-03-02", intervals: [] }],
        },
        options,
      );
      return execute(command, options);
    });
    await expect(
      client.schedules.removeOverrides({ id: schedule.id, dates: ["2026-02-09"] }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect((await client.schedules.get({ id: schedule.id })).overrides).toEqual([
      ...schedule.overrides,
      { date: "2026-03-02", intervals: [] },
    ]);
  });

  it("joins the owner transaction and rolls back all removed dates", async () => {
    const { client, schedule } = await setup();
    await expect(
      client.transaction(async (tx) => {
        await tx.schedules.removeOverrides({ id: schedule.id, dates: ["2026-02-09"] });
        expect((await tx.schedules.get({ id: schedule.id })).overrides).toHaveLength(2);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);
  });

  it("rejects a missing aggregate after a reported successful command", async () => {
    const { adapter, client, schedule } = await setup();
    vi.spyOn(adapter.read.schedules, "get")
      .mockResolvedValueOnce(schedule)
      .mockResolvedValueOnce(null);
    await expect(
      client.schedules.removeOverrides({ id: schedule.id, dates: [] }),
    ).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });
});
