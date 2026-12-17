import { describe, expect, it, vi } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import type { GenerateSlotsInput } from "../../src/slots/contracts.ts";
import { evaluateSlotCandidate } from "../../src/slots/evaluate-candidate.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateSlotInput } from "../../src/slots/validate-input.ts";
import { fromEpochMs, toEpochMs } from "../../src/time/instant.ts";
import { request } from "./us002-helpers.ts";

const ms = toEpochMs;
const starts = (input: GenerateSlotsInput) =>
  generateSlots(input).slots.map((slot) => slot.startsAt);

function freeze(value: unknown): void {
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
}

describe("US007 complete slot generation (ADR-0005/0006; I5/I6)", () => {
  it("C22/C23/D1: unions overlapping source grids, normalizes instants and owns resource arrays", () => {
    const input = request();
    input.schedule.overrides[0]!.intervals = [
      { start: "09:15", end: "11:15" },
      { start: "09:00", end: "11:00" },
      { start: "09:00", end: "11:00" },
    ];
    const result = generateSlots(input);
    expect(result).toEqual({
      slots: ["09:00", "09:15", "10:00", "10:15"].map((time) => ({
        startsAt: `2026-06-01T${time}:00.000Z`,
        endsAt: fromEpochMs(ms(`2026-06-01T${time}Z`) + 3_600_000),
        resourceIds: ["resource"],
      })),
    });
    result.slots[0]!.resourceIds.push("other");
    expect(result.slots[1]!.resourceIds).toEqual(["resource"]);
    expect(input.resourceIds).toEqual(["resource"]);
  });

  it("C17/C28–C31/C37/D1: additive buffers, external busy and touching bounds never move the grid", () => {
    const input = request();
    input.bookingType.bufferBeforeMinutes = 15;
    input.bookingType.bufferAfterMinutes = 15;
    input.blocked = [{ startMs: ms("2026-06-01T10:15Z"), endMs: ms("2026-06-01T10:45Z") }];
    input.externalBusy = [{ startMs: ms("2026-06-01T12:10Z"), endMs: ms("2026-06-01T12:20Z") }];
    expect(starts(input)).toEqual(
      ["09", "13", "14", "15", "16"].map((h) => `2026-06-01T${h}:00:00.000Z`),
    );
    // 09:00 is allowed despite its buffer beginning outside availability.
    expect(starts({ ...input, externalBusy: [] })).toContain("2026-06-01T12:00:00.000Z");
  });

  it("C19/C32/C34/C40/D1/D6: inclusive notice and start-only exclusive window/query bounds", () => {
    const input = request({ now: "2026-06-01T08:00Z" });
    input.bookingType.minNoticeMinutes = 60;
    input.bookingType.bookingWindow.days = 0;
    input.range = { from: "2026-06-01T09:00Z", to: "2026-06-01T09:00:00.001Z" };
    expect(starts(input)).toEqual(["2026-06-01T09:00:00.000Z"]);
    expect(starts({ ...input, now: "2026-06-01T08:00:00.001Z" })).toEqual([]);
    input.schedule.overrides = [
      { date: "2026-06-01", intervals: [{ start: "23:00", end: "24:00" }] },
      { date: "2026-06-02", intervals: [{ start: "00:00", end: "03:00" }] },
    ];
    input.bookingType.durationMinutes = 120;
    input.bookingType.slotIntervalMinutes = 60;
    input.range = { from: "2026-06-01T23:00Z", to: "2026-06-02T01:00Z" };
    expect(generateSlots(input).slots).toEqual([
      {
        startsAt: "2026-06-01T23:00:00.000Z",
        endsAt: "2026-06-02T01:00:00.000Z",
        resourceIds: ["resource"],
      },
    ]);
  });

  it("rejects incomplete booked containment and returns an empty schedule without slots", () => {
    const input = request();
    input.bookingType.durationMinutes = 90;
    input.bookingType.slotIntervalMinutes = 60;
    expect(starts(input).at(-1)).toBe("2026-06-01T15:00:00.000Z");
    expect(
      generateSlots({ ...input, schedule: { timeZone: "UTC", rules: [], overrides: [] } }),
    ).toEqual({ slots: [] });
  });

  it("N2/D2: repeated-hour starts retain distinct UTC identities and elapsed durations", () => {
    const input = request({
      now: "2026-11-01T00:00Z",
      range: { from: "2026-11-01T04:00Z", to: "2026-11-01T08:00Z" },
      schedule: {
        timeZone: "America/New_York",
        rules: [],
        overrides: [{ date: "2026-11-01", intervals: [{ start: "00:00", end: "03:00" }] }],
      },
    });
    expect(starts(input)).toEqual([4, 5, 6, 7].map((h) => `2026-11-01T0${h}:00:00.000Z`));
  });

  it("validates every supplied range before any business filtering or internal algebra", () => {
    for (const bad of [
      { startMs: 1, endMs: 1 },
      { startMs: 2, endMs: 1 },
      { startMs: NaN, endMs: 1 },
    ]) {
      for (const key of ["blocked", "externalBusy"] as const) {
        const input = request({ now: "2027-01-01T00:00Z", [key]: [bad] });
        expect(() => generateSlots(input)).toThrowError(BookingError);
        expect(() => generateSlots(input)).toThrowError(
          expect.objectContaining({
            code: "VALIDATION_FAILED",
            details: expect.objectContaining({
              reason: expect.any(String),
              value: expect.any(String),
            }),
          }),
        );
      }
    }
  });

  it("enforces candidate attempts before deduplication/filtering without partial results", () => {
    const input = request({ now: "2027-01-01T00:00Z" });
    input.schedule.overrides[0]!.intervals = [
      { start: "09:00", end: "10:00" },
      { start: "09:00", end: "10:00" },
    ];
    expect(() => generateSlots(input, { maxCandidates: 1 })).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "candidates_too_large" }),
      }),
    );
    expect(generateSlots(input, { maxCandidates: 2 })).toEqual({ slots: [] });
    expect(() => generateSlots(input, { maxIntervals: 1 })).toThrowError(BookingError);
  });

  it("AV1 clamps derived rolling-window bounds even when no candidates exist", () => {
    const input = request({
      now: "9999-12-31T00:00Z",
      schedule: { timeZone: "UTC", rules: [], overrides: [] },
    });
    expect(generateSlots(input)).toEqual({ slots: [] });
  });

  it("preserves frozen input and options, ignores the ambient clock, and shares no output state", () => {
    const input = request();
    const snapshot = structuredClone(input);
    const options = { maxCandidates: 100 };
    freeze(input);
    freeze(options);
    const expected = generateSlots(input, options);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("ambient clock read");
    });
    try {
      expect(generateSlots(input, options)).toEqual(expected);
      expected.slots[0]!.resourceIds[0] = "changed";
      expect(generateSlots(input, options).slots[0]!.resourceIds).toEqual(["resource"]);
      expect(input).toEqual(snapshot);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("shared candidate rejection precedence (DEC012)", () => {
  it("returns the first failed predicate and normalized requested start", () => {
    const prepared = validateSlotInput(request({ now: "2026-06-01T10:00Z" }));
    const startMs = ms("2026-06-01T09:00Z");
    const conflict = [{ startMs, endMs: startMs + 3_600_000 }];
    const state = {
      startMs,
      prepared,
      windowEndMs: startMs,
      onGrid: false,
      mergedIntervals: [],
      blocked: conflict,
      externalBusy: conflict,
    };
    const reason = (input: Parameters<typeof evaluateSlotCandidate>[0]) =>
      evaluateSlotCandidate(input);
    expect(reason(state)).toEqual({
      valid: false,
      code: "MIN_NOTICE_VIOLATION",
      details: { reason: "min_notice", value: fromEpochMs(startMs) },
    });
    state.prepared.nowMs = startMs;
    expect(reason(state)?.details.reason).toBe("outside_booking_window");
    state.windowEndMs += 1;
    expect(reason(state)).toEqual({
      valid: false,
      code: "OUTSIDE_AVAILABILITY",
      details: { reason: "off_grid", value: fromEpochMs(startMs) },
    });
    state.onGrid = true;
    expect(reason(state)?.details.reason).toBe("outside_availability");
    expect(reason({ ...state, mergedIntervals: conflict })).toEqual({
      valid: false,
      code: "SLOT_UNAVAILABLE",
      details: { reason: "blocked_range_overlap", value: fromEpochMs(startMs) },
    });
    expect(reason({ ...state, mergedIntervals: conflict, blocked: [] })).toEqual({
      valid: false,
      code: "SLOT_UNAVAILABLE",
      details: { reason: "external_busy_overlap", value: fromEpochMs(startMs) },
    });
    expect(
      reason({ ...state, mergedIntervals: conflict, blocked: [], externalBusy: [] }),
    ).toBeUndefined();
  });
});
