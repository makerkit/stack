import { describe, expect, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createScheduleReads } from "../src/internal/reads/schedules.ts";
import { createBookingTypeReads } from "../src/internal/reads/booking-types.ts";
import { decodeSchedule } from "../src/internal/rows/schedule.ts";
import { decodeBookingType } from "../src/internal/rows/booking-type.ts";

const schedule = {
  id: "A",
  tenant_id: "a",
  version: 1,
  resource_id: null,
  name: "Hours",
  time_zone: "UTC",
  schedule_rules: [],
  schedule_overrides: [],
  booking_type_assignments: [],
  created_at: "1735689600123",
  updated_at: "1735689600987",
};
const bookingType = {
  ...schedule,
  slug: null,
  duration_minutes: 30,
  slot_interval_minutes: null,
  buffer_before_minutes: 0,
  buffer_after_minutes: 5,
  min_notice_minutes: 10,
  booking_window: { kind: "rolling", days: 30 },
  metadata: {},
  archived_at: null,
};
const rule = { schedule_id: "A", weekday: 1, start_minute: 540, end_minute: 1440 };
const override = {
  schedule_id: "A",
  date: "2026-02-10",
  start_minute: 600,
  end_minute: 1440,
  mode: "replace",
};
const assignment = { booking_type_id: "A", resource_id: "z", schedule_id: null };

function recording(batches: unknown[][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const executor: SqlExecutor = {
    async query<R>(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      return { rows: (batches.shift() ?? []) as R[] };
    },
  };
  return { calls, executor };
}
const failed = {
  code: "ADAPTER_ERROR",
  details: expect.objectContaining({ reason: "row_decode_failed" }),
};

describe("configuration row decoders (DEC019/020/004)", () => {
  it("sorts rules and date intervals, preserves closed dates and 24:00 (C7, C41/D2)", () => {
    expect(
      decodeSchedule(
        schedule,
        [
          { ...rule, weekday: 7 },
          { ...rule, start_minute: 600 },
          { ...rule, end_minute: 1000 },
          rule,
        ],
        [
          override,
          { ...override, start_minute: 0, end_minute: 500 },
          { ...override, date: "2026-02-09", start_minute: null, end_minute: null },
        ],
      ),
    ).toMatchObject({
      rules: [
        { weekday: 1, start: "09:00", end: "16:40" },
        { weekday: 1, start: "09:00", end: "24:00" },
        { weekday: 1, start: "10:00", end: "24:00" },
        { weekday: 7, start: "09:00", end: "24:00" },
      ],
      overrides: [
        { date: "2026-02-09", intervals: [] },
        {
          date: "2026-02-10",
          intervals: [
            { start: "00:00", end: "08:20" },
            { start: "10:00", end: "24:00" },
          ],
        },
      ],
      createdAt: "2025-01-01T00:00:00.123Z",
    });
    expect(decodeSchedule(schedule, [], [])).toMatchObject({ rules: [], overrides: [] });
  });
  it("uses duration only for null slot intervals and sorts assignments by resource ID", () => {
    expect(
      decodeBookingType(bookingType, [
        assignment,
        { ...assignment, resource_id: "A", schedule_id: "shared" },
      ]),
    ).toMatchObject({
      slotIntervalMinutes: 30,
      assignments: [
        { resourceId: "A", scheduleId: "shared" },
        { resourceId: "z", scheduleId: null },
      ],
    });
    expect(decodeBookingType({ ...bookingType, slot_interval_minutes: 15 }, [])).toMatchObject({
      slotIntervalMinutes: 15,
      assignments: [],
    });
  });
  it.each([{ value: null }, { value: [] }, { value: 1 }])(
    "rejects malformed roots %j",
    ({ value }) => {
      expect(() => decodeSchedule(value, [], [])).toThrowError(expect.objectContaining(failed));
      expect(() => decodeBookingType(value, [])).toThrowError(expect.objectContaining(failed));
    },
  );
  it.each([
    { weekday: 0 },
    { weekday: 8 },
    { weekday: 1.5 },
    { weekday: "1" },
    { start_minute: -1 },
    { start_minute: 1440 },
    { end_minute: 0 },
    { end_minute: 1441 },
    { end_minute: 540 },
    { end_minute: null },
  ])("rejects malformed rule %j", (patch) => {
    expect(() => decodeSchedule(schedule, [{ ...rule, ...patch }], [])).toThrowError(
      expect.objectContaining(failed),
    );
  });
  it.each([
    [{ ...override, date: "2026-02-30" }],
    [{ ...override, mode: "merge" }],
    [{ ...override, start_minute: null }],
    [{ ...override, end_minute: null }],
    [override, { ...override, start_minute: null, end_minute: null }],
    [{ ...override, start_minute: null, end_minute: null }, override],
    [null],
  ])("rejects malformed overrides %j", (...rows) => {
    expect(() => decodeSchedule(schedule, [], rows)).toThrowError(expect.objectContaining(failed));
  });
  it("normalizes invalid temporal storage into adapter errors", () => {
    expect(() => decodeSchedule({ ...schedule, time_zone: "Invalid/Zone" }, [], [])).toThrowError(
      expect.objectContaining(failed),
    );
    expect(() => decodeSchedule(schedule, [null], [])).toThrowError(
      expect.objectContaining(failed),
    );
  });
  it.each([
    { booking_window: null },
    { booking_window: [] },
    { booking_window: { kind: "fixed", days: 1 } },
    { booking_window: { kind: "rolling", days: -1 } },
    { booking_window: { kind: "rolling", days: 1.5 } },
    { duration_minutes: 0 },
    { duration_minutes: "30" },
    { slot_interval_minutes: 0 },
    { slot_interval_minutes: undefined },
    { min_notice_minutes: -1 },
    { buffer_before_minutes: NaN },
    { buffer_after_minutes: Infinity },
    { metadata: [] },
  ])("rejects incompatible booking type %j", (patch) => {
    expect(() => decodeBookingType({ ...bookingType, ...patch }, [])).toThrowError(
      expect.objectContaining(failed),
    );
  });
  it.each([null, { resource_id: 1, schedule_id: null }, { resource_id: "r" }])(
    "rejects malformed assignment %j",
    (row) => {
      expect(() => decodeBookingType(bookingType, [row])).toThrowError(
        expect.objectContaining(failed),
      );
    },
  );
});

describe("configuration compiled reads (ADR-0016, R5, DEC021/022)", () => {
  it("paginates schedule aggregates in one statement", async () => {
    const { executor, calls } = recording([
      [
        { ...schedule, schedule_rules: [rule], schedule_overrides: [override] },
        { ...schedule, id: "B" },
        { ...schedule, id: "C" },
      ],
    ]);
    const page = await createScheduleReads(executor).list({ tenantId: "a", limit: 2 });
    expect(page.items.map((r) => r.id)).toEqual(["A", "B"]);
    expect(page.items[1]).toMatchObject({ rules: [], overrides: [] });
    expect(page.nextCursor).not.toBeNull();
    expect(calls).toHaveLength(1);
    for (const call of calls) {
      expect(call.sql).toMatch(/"tenant_id" = \$\d/);
      expect(call.params).toContain("a");
    }
    expect(calls[0]?.params).toEqual(["a", "a", "a", 3]);
    const next = recording([[], [], []]);
    expect(
      await createScheduleReads(next.executor).list({
        tenantId: "a",
        limit: 2,
        cursor: page.nextCursor!,
      }),
    ).toEqual({ items: [], nextCursor: null });
    expect(next.calls[0]?.params).toEqual(["a", "a", "a", "B", 3]);
    expect(next.calls).toHaveLength(1);
    await expect(
      createScheduleReads(next.executor).list({
        tenantId: "b",
        limit: 2,
        cursor: page.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      createScheduleReads(next.executor).list({
        tenantId: "a",
        shared: true,
        limit: 2,
        cursor: page.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
  it.each([true, false, undefined])(
    "compiles shared=%s with an independent resource predicate",
    async (shared) => {
      const { executor, calls } = recording([[]]);
      await createScheduleReads(executor, "custom").list({
        tenantId: "a",
        resourceId: "r",
        ...(shared === undefined ? {} : { shared }),
        limit: 1,
      });
      expect(calls[0]?.sql).toContain('"custom"."schedules"');
      expect(calls[0]?.sql).toContain('"resource_id" =');
      if (shared !== undefined)
        expect(calls[0]?.sql).toContain(
          shared ? '"resource_id" is null' : '"resource_id" is not null',
        );
      expect(calls[0]?.params).toEqual(["a", "a", "a", "r", 2]);
    },
  );
  it("hydrates gets and stops after the root query on missing targets", async () => {
    const s = recording([
      [{ ...schedule, schedule_rules: [rule], schedule_overrides: [override] }],
      [],
    ]);
    const schedules = createScheduleReads(s.executor);
    expect(await schedules.get({ tenantId: "a", id: "A" })).toMatchObject({
      id: "A",
      rules: [{ end: "24:00" }],
    });
    expect(await schedules.get({ tenantId: "a", id: "missing" })).toBeNull();
    expect(s.calls).toHaveLength(2);
    const b = recording([[{ ...bookingType, booking_type_assignments: [assignment] }], []]);
    const types = createBookingTypeReads(b.executor);
    expect(await types.get({ tenantId: "a", id: "A" })).toMatchObject({
      assignments: [{ resourceId: "z" }],
    });
    expect(await types.get({ tenantId: "a", id: "missing" })).toBeNull();
    expect(b.calls).toHaveLength(2);
    for (const call of [...s.calls, ...b.calls]) {
      expect(call.sql).toMatch(/"tenant_id" = \$\d/);
      expect(call.params[0]).toBe("a");
    }
  });
  it("paginates booking-type aggregates and decodes only visible parents", async () => {
    const { executor, calls } = recording([
      [
        {
          ...bookingType,
          booking_type_assignments: [assignment, { ...assignment, resource_id: "A" }],
        },
        { ...bookingType, id: "B" },
        { ...bookingType, id: "C", booking_window: null },
      ],
    ]);
    const page = await createBookingTypeReads(executor).list({ tenantId: "a", limit: 2 });
    expect(page.items.map((r) => r.id)).toEqual(["A", "B"]);
    expect(page.items[0]?.assignments.map((a) => a.resourceId)).toEqual(["A", "z"]);
    expect(calls).toHaveLength(1);
    for (const call of calls) {
      expect(call.sql).toMatch(/"tenant_id" = \$\d/);
      expect(call.params[0]).toBe("a");
    }
    const last = recording([[{ ...bookingType, id: "C" }], []]);
    expect(
      await createBookingTypeReads(last.executor).list({
        tenantId: "a",
        limit: 2,
        cursor: page.nextCursor!,
      }),
    ).toMatchObject({ items: [{ id: "C" }], nextCursor: null });
    expect(last.calls[0]?.params).toEqual(["a", "a", "B", 3]);
    const empty = recording([[]]);
    expect(await createBookingTypeReads(empty.executor).list({ tenantId: "a", limit: 1 })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(empty.calls).toHaveLength(1);
  });
  it("sanitizes aggregate-statement driver failures", async () => {
    const executor: SqlExecutor = {
      async query() {
        throw new Error("secret SQL");
      },
    };
    await expect(
      createScheduleReads(executor).get({ tenantId: "a", id: "A" }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });
});
