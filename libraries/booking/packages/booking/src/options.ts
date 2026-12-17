/**
 * Options for joining a caller-owned transaction when the adapter supports it.
 * Non-joining adapters reject runtime handles with `transaction_unsupported`.
 * Handles must belong to the adapter and remain active; a bound client rejects
 * a different explicit handle with `transaction_mismatch`.
 */
export interface OperationOptions<in out Tx = never> {
  transaction?: Tx;
}

/**
 * Booking lifecycle mutation options with optional optimistic concurrency checking.
 * An explicit expectedVersion is included in the idempotency request hash;
 * omission uses the loaded version for the write without adding it to the hash.
 */
export interface MutationOptions<in out Tx = never> extends OperationOptions<Tx> {
  expectedVersion?: number;
}
