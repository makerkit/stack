/**
 * Asserts an engine invariant: a failure means the stored run was edited outside the engine
 * or the engine has a bug, never that a caller passed bad input. Exempt from the typed-error
 * rule (docs/conventions.md §1) for that reason.
 */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Import invariant violated: ${message}`);
}
