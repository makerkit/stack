import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import {
  groupSlotsByDay,
  type GroupSlotsByDayInput,
  type GroupSlotsByDayOptions,
  type GroupSlotsByDayResult,
} from "../../src/presentation/group-slots-by-day.ts";
import type { Slot } from "../../src/types/entities.ts";

function slot(startsAt = "2026-01-12T09:00Z", endsAt = "2026-01-12T10:00Z"): Slot {
  return { startsAt, endsAt, resourceIds: ["room", "host"] };
}

function expectReason(call: () => unknown, reason: string): void {
  expect(call).toThrowError(BookingError);
  expect(call).toThrowError(
    expect.objectContaining({
      code: "VALIDATION_FAILED",
      details: { reason, value: expect.any(String) },
    }),
  );
}

describe("groupSlotsByDay (US012, DEC016–018; ADR-0005 presentation policy)", () => {
  it("returns sorted days and normalized slots, ordering end-time ties stably", () => {
    const first = { ...slot(), resourceIds: ["first"] };
    const second = { ...slot(), resourceIds: ["second"] };
    const result = groupSlotsByDay({
      timeZone: "UTC",
      slots: [
        slot("2026-01-13T10:00Z", "2026-01-13T11:00Z"),
        slot("2026-01-12T11:00Z", "2026-01-12T12:00Z"),
        slot("2026-01-12T09:00Z", "2026-01-12T10:30Z"),
        first,
        second,
        slot("2026-01-12T10:00+02:00", "2026-01-12T10:30+02:00"),
      ],
    });
    expectTypeOf(result).toEqualTypeOf<GroupSlotsByDayResult>();
    expect(result.days.map((day) => day.date)).toEqual(["2026-01-12", "2026-01-13"]);
    expect(
      result.days[0]!.slots.map((entry) => [entry.startsAt, entry.endsAt, entry.resourceIds]),
    ).toEqual([
      ["2026-01-12T08:00:00.000Z", "2026-01-12T08:30:00.000Z", ["room", "host"]],
      ["2026-01-12T09:00:00.000Z", "2026-01-12T10:00:00.000Z", ["first"]],
      ["2026-01-12T09:00:00.000Z", "2026-01-12T10:00:00.000Z", ["second"]],
      ["2026-01-12T09:00:00.000Z", "2026-01-12T10:30:00.000Z", ["room", "host"]],
      ["2026-01-12T11:00:00.000Z", "2026-01-12T12:00:00.000Z", ["room", "host"]],
    ]);
  });

  it("N2 retains both repeated-hour instants and the complete cross-midnight slot", () => {
    const result = groupSlotsByDay({
      timeZone: "America/New_York",
      slots: [
        slot("2026-11-01T06:00Z", "2026-11-01T06:30Z"),
        slot("2026-11-01T05:00Z", "2026-11-01T05:30Z"),
        slot("2026-11-01T03:30Z", "2026-11-01T05:30Z"),
      ],
    });
    expect(result.days).toEqual([
      { date: "2026-10-31", slots: [slot("2026-11-01T03:30:00.000Z", "2026-11-01T05:30:00.000Z")] },
      {
        date: "2026-11-01",
        slots: [
          slot("2026-11-01T05:00:00.000Z", "2026-11-01T05:30:00.000Z"),
          slot("2026-11-01T06:00:00.000Z", "2026-11-01T06:30:00.000Z"),
        ],
      },
    ]);
  });

  it("preserves duplicates and copies frozen inputs and all output records independently", () => {
    const original = Object.freeze({
      ...slot(),
      resourceIds: Object.freeze(["host", "room", "host"]),
    });
    const input = Object.freeze({
      slots: Object.freeze([original, original]),
      timeZone: "UTC",
    }) as unknown as GroupSlotsByDayInput;
    const first = groupSlotsByDay(input, Object.freeze({ maxSlots: 2 }));
    const second = groupSlotsByDay(input);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.days).not.toBe(second.days);
    expect(first.days[0]).not.toBe(second.days[0]);
    expect(first.days[0]!.slots).not.toBe(second.days[0]!.slots);
    const [a, b] = first.days[0]!.slots;
    expect(a).not.toBe(original);
    expect(a).not.toBe(b);
    expect(a!.resourceIds).not.toBe(original.resourceIds);
    expect(a!.resourceIds).not.toBe(b!.resourceIds);
    a!.resourceIds.push("changed");
    expect(b!.resourceIds).toEqual(["host", "room", "host"]);
    expect(second.days[0]!.slots[0]!.resourceIds).toEqual(["host", "room", "host"]);
  });

  it("accepts empty input and validates its explicit zone", () => {
    expect(groupSlotsByDay({ slots: [], timeZone: "UTC" })).toEqual({ days: [] });
    expectReason(() => groupSlotsByDay({ slots: [], timeZone: "Mars/Base" }), "invalid_time_zone");
  });

  it.each([undefined, null, [], 1, "x".repeat(100), {}, { slots: null }, { slots: {} }])(
    "rejects malformed wrapper %#",
    (input) => {
      expectReason(() => groupSlotsByDay(input as GroupSlotsByDayInput), "invalid_slot");
    },
  );

  it.each([
    null,
    [],
    "x",
    1,
    { maxSlots: 0 },
    { maxSlots: -1 },
    { maxSlots: 1.5 },
    { maxSlots: Number.NaN },
    { maxSlots: Infinity },
    { maxSlots: Number.MAX_SAFE_INTEGER + 1 },
    { maxSlots: null },
    { maxSlots: "2" },
  ])("rejects invalid options %#", (options) => {
    expectReason(
      () => groupSlotsByDay({ slots: [], timeZone: "UTC" }, options as GroupSlotsByDayOptions),
      "invalid_grouping_limit",
    );
  });

  it("checks both default and custom cap before traversing slot elements", () => {
    const oversized: Slot[] = [];
    oversized.length = 100_001;
    Object.defineProperty(oversized, 0, {
      get() {
        throw new Error("must not traverse");
      },
    });
    expectReason(() => groupSlotsByDay({ slots: oversized, timeZone: "UTC" }), "slots_too_large");
    expectReason(
      () => groupSlotsByDay({ slots: oversized, timeZone: "UTC" }, { maxSlots: 100_000 }),
      "slots_too_large",
    );
    expectReason(
      () => groupSlotsByDay({ slots: [slot(), slot()], timeZone: "UTC" }, { maxSlots: 1 }),
      "slots_too_large",
    );
    const repeated = Array.from({ length: 100_000 }, () => slot());
    expect(groupSlotsByDay({ slots: repeated, timeZone: "UTC" }).days[0]!.slots).toHaveLength(
      100_000,
    );
    expect(
      groupSlotsByDay({ slots: [slot()], timeZone: "UTC" }, { maxSlots: 1 }).days[0]!.slots,
    ).toHaveLength(1);
  });

  it.each([
    null,
    [],
    1,
    "x",
    {},
    { ...slot(), resourceIds: null },
    { ...slot(), resourceIds: "host" },
    { ...slot(), resourceIds: [] },
    { ...slot(), resourceIds: ["host", ""] },
    { ...slot(), resourceIds: [2] },
    { ...slot(), resourceIds: Object.assign([], { length: 1 }) },
    undefined,
  ])("rejects malformed slot/resources %#", (entry) => {
    expectReason(
      () => groupSlotsByDay({ slots: [entry] as Slot[], timeZone: "UTC" }),
      "invalid_slot",
    );
  });

  it.each([
    [{ ...slot(), startsAt: undefined }, "invalid_instant"],
    [{ ...slot(), endsAt: null }, "invalid_instant"],
    [slot("2026-01-12T09:00", "2026-01-12T10:00Z"), "missing_offset"],
    [slot("2026-01-12T09:00:00.0001Z"), "sub_millisecond"],
    [slot("2026-01-12T09:00Z", "2026-01-12T09:00:00.000Z"), "empty_interval"],
    [slot("2026-01-12T11:00Z"), "invalid_interval"],
    [slot("0001-01-01T00:00Z", "0001-01-01T01:00Z"), "out_of_range"],
  ])("preserves endpoint and range validation reasons %#", (entry, reason) => {
    expectReason(
      () => groupSlotsByDay({ slots: [entry] as Slot[], timeZone: "Etc/GMT+1" }),
      reason,
    );
  });
});
