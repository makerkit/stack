import { describe, expect, it } from "vite-plus/test";
import { BookingError } from "../../src/errors.ts";
import { findBlockedConflict, prepareBlockedRanges } from "../../src/slots/blocked.ts";
import type { GenerateSlotsInput } from "../../src/slots/contracts.ts";
import { validateSlotInput } from "../../src/slots/validate-input.ts";
import type { IntervalMs } from "../../src/types/time.ts";

const base = Date.parse("2026-12-01T00:00:00.000Z");
const minute = 60_000;

function range(start: number, end: number): IntervalMs {
  return { startMs: base + start * minute, endMs: base + end * minute };
}

function survivors(
  starts: readonly number[],
  duration: number,
  before: number,
  after: number,
  blocked: readonly IntervalMs[],
): number[] {
  const prepared = prepareBlockedRanges(blocked);
  return starts.filter(
    (start) =>
      findBlockedConflict(range(start - before, start + duration + after), prepared) === undefined,
  );
}

describe("US003 stored blocked conflicts (ADR-0005/0006, I6)", () => {
  it("copies and merges unsorted, duplicate, nested and touching bounds without mutation", () => {
    const input = Object.freeze([
      Object.freeze(range(40, 50)),
      Object.freeze(range(10, 30)),
      Object.freeze(range(20, 25)),
      Object.freeze(range(30, 40)),
      Object.freeze(range(10, 30)),
      Object.freeze(range(60, 70)),
    ]);
    const prepared = prepareBlockedRanges(input);
    expect(prepared).toEqual([range(10, 50), range(60, 70)]);
    expect(prepareBlockedRanges(input)).toEqual(prepared);
    prepared[0]!.endMs = base;
    expect(input[1]).toEqual(range(10, 30));
  });

  it.each([
    [0, 10, false],
    [0, 11, true],
    [10, 20, true],
    [15, 16, true],
    [19, 30, true],
    [20, 30, false],
    [20, 40, false],
    [39, 41, true],
    [40, 50, true],
    [50, 60, false],
    [0, 60, true],
  ])("C37: [%i,%i) overlap is %s with half-open bounds", (start, end, conflict) => {
    const prepared = Object.freeze(prepareBlockedRanges([range(10, 20), range(40, 50)]));
    expect(findBlockedConflict(Object.freeze(range(start, end)), prepared) !== undefined).toBe(
      conflict,
    );
  });

  it("returns the earliest normalized conflict and handles an empty snapshot", () => {
    expect(findBlockedConflict(range(0, 100), [])).toBeUndefined();
    expect(
      findBlockedConflict(range(0, 100), prepareBlockedRanges([range(50, 60), range(10, 20)])),
    ).toEqual(range(10, 20));
  });

  it("C17/D1: busy removes 04:00 without restarting the 45-minute source grid", () => {
    const starts = [240, 285, 330, 375];
    expect(survivors(starts, 45, 0, 0, [range(240, 255)])).toEqual([285, 330, 375]);
    expect(starts).toEqual([240, 285, 330, 375]);
  });

  it("C29/D1: applies candidate buffers once against unpadded stored bounds", () => {
    expect(survivors([240, 360, 480, 600], 120, 120, 120, [range(240, 360)])).toEqual([480, 600]);
  });

  it("C30: the stored 09:50–11:00 snapshot blocks its before-buffer", () => {
    const prepared = prepareBlockedRanges([range(590, 660)]);
    expect(findBlockedConflict(range(580, 590), prepared)).toBeUndefined();
    expect(findBlockedConflict(range(590, 600), prepared)).toEqual(range(590, 660));
    expect(findBlockedConflict(range(660, 670), prepared)).toBeUndefined();
  });

  it("C31: stored historical before and after buffers each block new bookings", () => {
    expect(survivors([270], 15, 0, 0, [range(240, 315)])).toEqual([]);
    expect(survivors([330], 15, 0, 0, [range(300, 375)])).toEqual([]);
  });

  it("does not retroactively change an existing snapshot when current buffers change", () => {
    const stored = Object.freeze([Object.freeze(range(590, 670))]);
    // New buffers affect only the candidate: existing bounds are never padded again.
    expect(survivors([680], 30, 0, 0, stored)).toEqual([680]);
    expect(survivors([680], 30, 10, 90, stored)).toEqual([680]);
    expect(survivors([680], 30, 11, 0, stored)).toEqual([]);
    expect(stored).toEqual([range(590, 670)]);
  });

  it("permits buffers outside availability and still detects buffer-only conflicts there", () => {
    // Booked 09:00–09:30 fits 09:00–10:00 availability; padding reaches 08:30.
    expect(survivors([540], 30, 30, 60, [])).toEqual([540]);
    expect(survivors([540], 30, 30, 60, [range(500, 510)])).toEqual([540]);
    expect(survivors([540], 30, 30, 60, [range(509, 511)])).toEqual([]);
    expect(survivors([540], 30, 30, 60, [range(629, 640)])).toEqual([]);
  });

  it.each([
    [range(1, 1), "empty_interval"],
    [range(2, 1), "invalid_interval"],
    [{ startMs: base + 0.5, endMs: base + 1 }, "invalid_busy_range"],
  ])("C37/D5: validation rejects invalid stored bounds before normalization", (blocked, reason) => {
    const input: GenerateSlotsInput = {
      schedule: { timeZone: "UTC", rules: [], overrides: [] },
      bookingType: {
        durationMinutes: 30,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
        minNoticeMinutes: 0,
        bookingWindow: { kind: "rolling", days: 1 },
      },
      resourceIds: ["resource"],
      blocked: [blocked],
      now: "2026-11-30T00:00:00Z",
      range: { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" },
    };
    expect(() => prepareBlockedRanges(validateSlotInput(input).blocked)).toThrowError(BookingError);
    expect(() => prepareBlockedRanges(validateSlotInput(input).blocked)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason, value: expect.any(String) },
      }),
    );
  });
});
