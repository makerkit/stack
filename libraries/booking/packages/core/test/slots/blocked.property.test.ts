import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { findBlockedConflict, prepareBlockedRanges } from "../../src/slots/blocked.ts";
import type { IntervalMs } from "../../src/types/time.ts";
import { blockedRange, blockedRanges } from "../arbitraries/blocked-ranges.ts";
import { assertProperty } from "../arbitraries/config.ts";

// Independent intersection-length oracle; does not use engine interval algebra.
function oracle(candidate: IntervalMs, stored: readonly IntervalMs[]): boolean {
  return stored.some(
    (range) =>
      Math.min(candidate.endMs, range.endMs) - Math.max(candidate.startMs, range.startMs) > 0,
  );
}

describe("US003 stored conflict properties", () => {
  it("P13: indexed rejection equals independent overlap against every original bound", () => {
    assertProperty(
      fc.property(blockedRange, blockedRanges, (candidate, stored) => {
        const prepared = prepareBlockedRanges(stored);
        const conflict = findBlockedConflict(candidate, prepared);
        expect(conflict !== undefined).toBe(oracle(candidate, stored));
        if (conflict !== undefined) expect(oracle(candidate, [conflict])).toBe(true);
      }),
    );
  });

  it("P13: candidate padding obeys additive gaps with historical after-buffers", () => {
    assertProperty(
      fc.property(
        fc.integer({ min: 0, max: 180 }),
        fc.integer({ min: 0, max: 180 }),
        fc.integer({ min: 0, max: 360 }),
        (historicalAfter, candidateBefore, gap) => {
          const base = 1_796_083_200_000;
          const stored = [{ startMs: base - 60_000, endMs: base + historicalAfter * 60_000 }];
          const candidate = {
            startMs: base + (gap - candidateBefore) * 60_000,
            endMs: base + (gap + 60) * 60_000,
          };
          expect(findBlockedConflict(candidate, prepareBlockedRanges(stored)) !== undefined).toBe(
            gap < historicalAfter + candidateBefore,
          );
        },
      ),
    );
  });

  it("P16: adding stored ranges only removes candidates; removing them only restores candidates", () => {
    assertProperty(
      fc.property(
        fc.array(blockedRange, { maxLength: 30 }),
        blockedRanges,
        blockedRanges,
        (candidates, original, additions) => {
          const before = prepareBlockedRanges(original);
          const after = prepareBlockedRanges([...original, ...additions]);
          const acceptedBefore = candidates.filter(
            (c) => findBlockedConflict(c, before) === undefined,
          );
          const acceptedAfter = candidates.filter(
            (c) => findBlockedConflict(c, after) === undefined,
          );
          expect(acceptedAfter.every((c) => acceptedBefore.includes(c))).toBe(true);
          expect(acceptedBefore).toEqual(candidates.filter((c) => !oracle(c, original)));
          expect(acceptedAfter).toEqual(
            candidates.filter((c) => !oracle(c, [...original, ...additions])),
          );
        },
      ),
    );
  });

  it("P13/P16: ordering, duplicates and repeated preparation cannot change rejection", () => {
    assertProperty(
      fc.property(blockedRange, blockedRanges, (candidate, stored) => {
        const snapshot = structuredClone(stored);
        const normalized = prepareBlockedRanges(stored);
        expect(prepareBlockedRanges([...stored].reverse().concat(stored))).toEqual(normalized);
        expect(prepareBlockedRanges(normalized)).toEqual(normalized);
        expect(findBlockedConflict(candidate, normalized) !== undefined).toBe(
          oracle(candidate, stored),
        );
        expect(stored).toEqual(snapshot);
      }),
    );
  });
});
