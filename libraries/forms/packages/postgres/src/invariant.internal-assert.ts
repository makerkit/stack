/**
 * Fails on a broken internal invariant: a state the schema and locks make impossible.
 * These are bugs or manual data edits, not refusals a caller should handle.
 */
export function invariantFailed(message: string): never {
  throw new Error(message);
}
