/** Fails loudly when the database contradicts a guarantee the store relies on. */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Usage metering invariant violated: ${message}`);
}
