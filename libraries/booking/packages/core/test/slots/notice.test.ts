import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { BookingError } from "../../src/errors.ts";
import { checkMinimumNotice } from "../../src/slots/notice.ts";
import { fromEpochMs, toEpochMs } from "../../src/time/instant.ts";
import { assertProperty } from "../arbitraries/config.ts";

const MINUTE = 60_000;
const nowMs = toEpochMs("2026-11-16T10:00:00.123Z");

function permitted(starts: readonly number[], now: number, minutes: number): number[] {
  return starts.filter(
    (startMs) =>
      checkMinimumNotice({ startMs, nowMs: now, minNoticeMs: minutes * MINUTE }) === undefined,
  );
}

describe("checkMinimumNotice (US005, DEC010, ADR-0005/0013)", () => {
  it.each([0, 1, 60, 1500])(
    "accepts equality and later, rejects 1ms earlier (%i minutes)",
    (minutes) => {
      const threshold = nowMs + minutes * MINUTE;
      const input = Object.freeze({ nowMs, minNoticeMs: minutes * MINUTE, startMs: threshold });
      expect(checkMinimumNotice(input)).toBeUndefined();
      expect(checkMinimumNotice({ ...input, startMs: threshold + 1 })).toBeUndefined();
      expect(checkMinimumNotice({ ...input, startMs: threshold - 1 })).toEqual({
        valid: false,
        code: "MIN_NOTICE_VIOLATION",
        details: { reason: "min_notice", value: fromEpochMs(threshold - 1) },
      });
      expect(input.startMs).toBe(threshold);
    },
  );

  it("C19: tomorrow's hourly grid retains 13:00 through 23:00 with 1500-minute notice", () => {
    const now = toEpochMs("2021-06-20T11:59:59Z");
    const midnight = toEpochMs("2021-06-21T00:00:00Z");
    const starts = Object.freeze(
      Array.from({ length: 24 }, (_, hour) => midnight + hour * 60 * MINUTE),
    );
    expect(permitted(starts, now, 1500).map(fromEpochMs)).toEqual(
      Array.from({ length: 11 }, (_, index) => `2021-06-21T${index + 13}:00:00.000Z`),
    );
  });

  it("C32/D1: notice filters the 04:00-anchored two-hour grid without restarting it", () => {
    const now = toEpochMs("2021-06-20T18:30:00Z");
    const anchor = toEpochMs("2021-06-21T04:00:00Z");
    const starts = Object.freeze([0, 2, 4, 6].map((hour) => anchor + hour * 60 * MINUTE));
    expect(permitted(starts, now, 13 * 60).map(fromEpochMs)).toEqual([
      "2021-06-21T08:00:00.000Z",
      "2021-06-21T10:00:00.000Z",
    ]);
    expect(permitted(starts, now, 10 * 60).map(fromEpochMs)).toEqual([
      "2021-06-21T06:00:00.000Z",
      "2021-06-21T08:00:00.000Z",
      "2021-06-21T10:00:00.000Z",
    ]);
  });

  it("C40: a past start fails even with zero notice", () => {
    expect(checkMinimumNotice({ startMs: nowMs - 1, nowMs, minNoticeMs: 0 })).toMatchObject({
      valid: false,
      code: "MIN_NOTICE_VIOLATION",
      details: { reason: "min_notice" },
    });
  });

  it("P14 (notice): increasing notice only removes starts and preserves candidate identity", () => {
    assertProperty(
      fc.property(
        fc.array(fc.integer({ min: -1440, max: 10080 }), { maxLength: 100 }),
        fc.integer({ min: 0, max: 10080 }),
        fc.integer({ min: 0, max: 10080 }),
        (offsets, first, second) => {
          const starts = Object.freeze(offsets.map((offset) => nowMs + offset * MINUTE));
          const lower = Math.min(first, second);
          const higher = Math.max(first, second);
          const relaxed = permitted(starts, nowMs, lower);
          const strict = permitted(starts, nowMs, higher);
          expect(strict).toEqual(relaxed.filter((start) => start >= nowMs + higher * MINUTE));
          expect(relaxed).toEqual(starts.filter((start) => start >= nowMs + lower * MINUTE));
        },
      ),
    );
  });

  it("accepts a threshold at the final supported millisecond", () => {
    const lastMs = toEpochMs("9999-12-31T23:59:59.999Z");
    expect(
      checkMinimumNotice({ startMs: lastMs, nowMs: lastMs - MINUTE, minNoticeMs: MINUTE }),
    ).toBeUndefined();
  });

  // `value` renders the offending finite number; non-finite numbers are described by type.
  it.each([
    [toEpochMs("9999-12-31T23:59:59.999Z"), MINUTE, "253402300859999"],
    [nowMs, Number.MAX_SAFE_INTEGER, "9008994077941114"],
    [nowMs, Number.POSITIVE_INFINITY, "number"],
  ])(
    "rejects unsupported threshold arithmetic before business rejection %#",
    (now, notice, expectedValue) => {
      try {
        checkMinimumNotice({ startMs: nowMs - 1, nowMs: now, minNoticeMs: notice });
        expect.unreachable("Expected BookingError");
      } catch (error) {
        expect(error).toBeInstanceOf(BookingError);
        expect(error).toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "out_of_range", value: expectedValue },
        });
        expect(Object.keys((error as BookingError).details).sort()).toEqual(["reason", "value"]);
      }
    },
  );
});
