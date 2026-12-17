import { invalidInput } from "./errors.ts";

/** Whether `value` is a nonnegative safe integer. */
export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** @throws `ImportsError` `INVALID_INPUT` with reason `not_count` at `path`. */
export function requireCount(value: unknown, path: string): number {
  if (!isCount(value)) throw invalidInput(path, "not_count");
  return value;
}

/** Whether every count is a nonnegative safe integer and the outcomes add up to `source`. */
export function reconciles(input: {
  source: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  unresolved: number;
  pending: number;
}) {
  // Read named fields only: callers may pass records that carry other counts.
  const accounted = [
    input.created,
    input.updated,
    input.unchanged,
    input.failed,
    input.unresolved,
    input.pending,
  ];
  return (
    isCount(input.source) &&
    accounted.every(isCount) &&
    input.source === accounted.reduce((total, count) => total + count, 0)
  );
}
