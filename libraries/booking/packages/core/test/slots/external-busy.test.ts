import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { prepareBlockedRanges } from "../../src/slots/blocked.ts";
import type { GenerateSlotsInput } from "../../src/slots/contracts.ts";
import { findExternalBusyConflict } from "../../src/slots/external-busy.ts";
import { validateSlotInput } from "../../src/slots/validate-input.ts";
import type { IntervalMs } from "../../src/types/time.ts";

const base = Date.parse("2026-12-01T00:00:00.000Z");
const minute = 60_000;

function range(start: number, end: number): IntervalMs {
  return { startMs: base + start * minute, endMs: base + end * minute };
}

function input(externalBusy?: readonly IntervalMs[]): GenerateSlotsInput {
  return {
    schedule: { timeZone: "UTC", rules: [], overrides: [] },
    bookingType: {
      durationMinutes: 120,
      bufferBeforeMinutes: 120,
      bufferAfterMinutes: 120,
      minNoticeMinutes: 0,
      bookingWindow: { kind: "rolling", days: 1 },
    },
    resourceIds: ["resource"],
    blocked: [],
    ...(externalBusy === undefined ? {} : { externalBusy }),
    now: "2026-11-30T00:00:00.000Z",
    range: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" },
  };
}

describe("US004 external busy (ADR-0006, DEC008, external_busy_overlap)", () => {
  it("treats omitted and empty external busy identically", () => {
    const candidate = range(240, 600);
    expect(findExternalBusyConflict(candidate)).toBeUndefined();
    expect(findExternalBusyConflict(candidate, [])).toBeUndefined();
    for (const context of [input(), input([])]) {
      const prepared = prepareBlockedRanges(validateSlotInput(context).externalBusy);
      expect(prepared).toEqual([]);
      expect(findExternalBusyConflict(candidate, prepared)).toBeUndefined();
    }
  });

  it("C28/D1: additive buffers remove 04:00 and 06:00 without moving the source grid", () => {
    // Independent canonical example: 04:00–12:30 availability, two-hour grid,
    // duration and buffers; external busy 04:00–06:00 has no extra padding.
    const state = validateSlotInput(input([range(240, 360)]));
    const prepared = prepareBlockedRanges(state.externalBusy);
    const starts = [240, 360, 480, 600];
    const accepted = starts.filter((start) => {
      const startMs = base + start * minute;
      return (
        findExternalBusyConflict(
          {
            startMs: startMs - state.bufferBeforeMs,
            endMs: startMs + state.durationMs + state.bufferAfterMs,
          },
          prepared,
        ) === undefined
      );
    });
    expect(accepted).toEqual([480, 600]);
    expect(starts).toEqual([240, 360, 480, 600]);
  });

  it.each([
    [450, 480, false], // Touches the before-buffer start.
    [479, 481, true], // Collides only with the before-buffer.
    [480, 540, true],
    [540, 570, true], // Booked portion.
    [570, 600, true], // Collides only with the after-buffer.
    [599, 601, true],
    [600, 630, false], // Touches the after-buffer end.
    [450, 630, true], // Encloses the entire candidate.
    [490, 500, true], // Entirely inside the candidate buffer.
  ])("busy [%i,%i) conflicts with buffered 09:00–09:30: %s", (start, end, conflicts) => {
    const prepared = prepareBlockedRanges([range(start, end)]);
    // Booked range [540,570), before 60m and after 30m.
    expect(findExternalBusyConflict(range(480, 600), prepared) !== undefined).toBe(conflicts);
  });

  it("preserves rejection across duplicate, reordered, overlapping and nested external ranges", () => {
    const busy = [range(610, 620), range(490, 500), range(495, 510), range(496, 498)];
    const expected = range(490, 510);
    for (const snapshot of [busy, [...busy].reverse(), [...busy, ...busy]]) {
      const frozen = Object.freeze(snapshot.map((interval) => Object.freeze({ ...interval })));
      const before = JSON.stringify(frozen);
      const prepared = Object.freeze(
        prepareBlockedRanges(validateSlotInput(input(frozen)).externalBusy),
      );
      expect(findExternalBusyConflict(Object.freeze(range(480, 600)), prepared)).toEqual(expected);
      expect(findExternalBusyConflict(range(600, 610), prepared)).toBeUndefined();
      expect(findExternalBusyConflict(range(620, 630), prepared)).toBeUndefined();
      expect(JSON.stringify(frozen)).toBe(before);
    }
  });

  it("does not pad external ranges again or require buffers to fit working hours", () => {
    // Booked 09:00–09:30 fits 09:00–10:00; before-buffer starts at 08:30.
    const candidate = range(510, 570);
    expect(
      findExternalBusyConflict(candidate, prepareBlockedRanges([range(500, 510)])),
    ).toBeUndefined();
    expect(findExternalBusyConflict(candidate, prepareBlockedRanges([range(509, 511)]))).toEqual(
      range(509, 511),
    );
  });

  it.each([
    [range(1, 1), "empty_interval"],
    [range(2, 1), "invalid_interval"],
    [{ startMs: base + 0.5, endMs: base + 1 }, "invalid_busy_range"],
    [{ startMs: Number.NaN, endMs: base }, "invalid_busy_range"],
  ])("validates every external interval before conflict lookup", (busy, reason) => {
    // Invalid busy is outside the candidate/query; it must still be rejected.
    const context = input([busy]);
    context.range = { from: "2026-12-01T12:00:00Z", to: "2026-12-02T00:00:00Z" };
    expect(() => validateSlotInput(context)).toThrowError(BookingError);
    expect(() => validateSlotInput(context)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason, value: expect.any(String) },
      }),
    );
  });
});
