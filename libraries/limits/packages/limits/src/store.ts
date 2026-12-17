import type { SqlExecutor } from "@makerkit/stack-kit/sql";

/** One tenant's meter: the unit the ledger locks and counts. */
export type MeterScope = { readonly tenantId: string; readonly meter: string };

export type LedgerKind = "reservation" | "charge";
export type LedgerState = "held" | "settled" | "released";

/** A ledger row for one request key. */
export type LedgerEntry = {
  readonly kind: LedgerKind;
  readonly state: LedgerState;
  readonly reserved: number;
  /** The settled quantity; `null` until settlement. */
  readonly actual: number | null;
  /** Settled after the hold had expired (the usage still counts). */
  readonly late: boolean;
  readonly expiresAt: Date;
};

/** Reads of one meter's ledger. */
export interface LedgerReader {
  /** The executor the reads run on; allowance sources receive it. */
  readonly executor: SqlExecutor;
  /** The database clock. */
  now(): Promise<Date>;
  entry(key: string): Promise<LedgerEntry | undefined>;
  /** Settled usage in the window plus reservations still held at `at`. */
  used(windowStart: Date, at: Date): Promise<number>;
}

/** Writes of one meter's ledger, inside its transaction and lock. */
export interface LedgerWriter extends LedgerReader {
  insert(entry: {
    readonly key: string;
    readonly kind: LedgerKind;
    readonly windowStart: Date;
    readonly expiresAt: Date;
    readonly quantity: number;
  }): Promise<void>;
  /** Settles a held reservation and adds `actual` to its window's settled usage. */
  settle(key: string, actual: number, late: boolean): Promise<void>;
  release(key: string): Promise<void>;
}

/**
 * Storage port of the Limits ledger. `postgresLimitsStore` from `@makerkit/limits/postgres`
 * implements it.
 */
export interface LimitsStore {
  /**
   * Runs `work` in one READ COMMITTED transaction (opened, or joined when the store is bound
   * with {@link LimitsStore.inTransaction}) while holding the scope's lock.
   */
  mutate<T>(scope: MeterScope, work: (ledger: LedgerWriter) => Promise<T>): Promise<T>;
  /** Runs `work` without a lock; for display. */
  read<T>(scope: MeterScope, work: (ledger: LedgerReader) => Promise<T>): Promise<T>;
  /** The same store bound to a host transaction. */
  inTransaction(tx: SqlExecutor): LimitsStore;
}
