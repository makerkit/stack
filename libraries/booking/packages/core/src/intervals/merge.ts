import type { IntervalMs } from "../types/time.ts";

/** Internal half-open epoch-millisecond range with finite integer endpoints. */
export type MsRange = IntervalMs;

/** Accepts finite integer endpoints with start <= end; throws plain Error, without details.reason. */
export function assertRange(range: MsRange): void {
  if (
    !Number.isInteger(range.startMs) ||
    !Number.isInteger(range.endMs) ||
    range.startMs > range.endMs
  ) {
    throw new Error("Range endpoints must be finite integers with startMs <= endMs");
  }
}

/** Merges finite integer ms ranges, dropping empties; invalid ranges throw plain Error, without details.reason. */
export function merge(ranges: readonly MsRange[]): MsRange[] {
  const sorted: MsRange[] = [];
  for (const range of ranges) {
    assertRange(range);
    if (range.startMs !== range.endMs) {
      sorted.push({ startMs: range.startMs, endMs: range.endMs });
    }
  }
  sorted.sort((a, b) => a.startMs - b.startMs);

  const result: MsRange[] = [];
  for (const range of sorted) {
    const current = result.at(-1);
    if (current === undefined || range.startMs > current.endMs) {
      result.push(range);
    } else {
      current.endMs = Math.max(current.endMs, range.endMs);
    }
  }
  return result;
}

/** Tests half-open finite integer ms ranges (empties never overlap); invalid ranges throw plain Error, without details.reason. */
export function overlaps(a: MsRange, b: MsRange): boolean {
  assertRange(a);
  assertRange(b);
  return (
    a.startMs !== a.endMs && b.startMs !== b.endMs && a.startMs < b.endMs && b.startMs < a.endMs
  );
}
