import type { MsRange } from "./merge.ts";
import { merge } from "./merge.ts";

/** Subtracts half-open finite integer ms ranges, ignoring empties; invalid ranges throw plain Error without details.reason. */
export function subtract(from: readonly MsRange[], busy: readonly MsRange[]): MsRange[] {
  const available = merge(from);
  const blocked = merge(busy);
  const result: MsRange[] = [];
  let j = 0;
  let block = blocked[j];

  for (const range of available) {
    let cursor = range.startMs;
    while (block !== undefined && block.endMs <= cursor) {
      j += 1;
      block = blocked[j];
    }
    while (block !== undefined && block.startMs < range.endMs) {
      if (block.startMs > cursor) {
        result.push({ startMs: cursor, endMs: block.startMs });
      }
      cursor = Math.max(cursor, block.endMs);
      // Keep a spanning busy range for the next availability range.
      if (cursor >= range.endMs) {
        break;
      }
      j += 1;
      block = blocked[j];
    }
    if (cursor < range.endMs) {
      result.push({ startMs: cursor, endMs: range.endMs });
    }
  }

  return result;
}
