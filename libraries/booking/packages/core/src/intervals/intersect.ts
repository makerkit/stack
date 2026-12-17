import type { MsRange } from "./merge.ts";
import { assertRange, merge } from "./merge.ts";

/** Intersects half-open finite integer ms ranges; invalid ranges throw plain Error without details.reason. */
export function intersect(a: readonly MsRange[], b: readonly MsRange[]): MsRange[] {
  const mergedA = merge(a);
  const mergedB = merge(b);
  const result: MsRange[] = [];
  let i = 0;
  let j = 0;
  let left = mergedA[i];
  let right = mergedB[j];

  while (left !== undefined && right !== undefined) {
    const startMs = Math.max(left.startMs, right.startMs);
    const endMs = Math.min(left.endMs, right.endMs);
    if (startMs < endMs) {
      result.push({ startMs, endMs });
    }

    if (left.endMs < right.endMs) {
      i += 1;
    } else {
      j += 1;
    }
    left = mergedA[i];
    right = mergedB[j];
  }

  return result;
}

/** Clips half-open finite integer ms ranges to a window (empty allowed); invalid ranges throw plain Error without details.reason. */
export function clip(ranges: readonly MsRange[], window: MsRange): MsRange[] {
  assertRange(window);
  return intersect(ranges, [window]);
}
