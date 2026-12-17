import type { PostgresAdapterOptions } from "@makerkit/booking-postgres";
import type { SQL } from "drizzle-orm";

/** Interactive root Drizzle database; the application owns its connection lifecycle. */
export interface DrizzleDatabase<Tx> {
  /** Executes a parameter-bound Drizzle SQL object. */
  execute(query: SQL): PromiseLike<unknown>;

  /** Starts a fresh transaction, settling only after commit or rollback. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/** Native callback transaction, usable only during its application's callback. */
export interface DrizzleTransaction<Tx> extends DrizzleDatabase<Tx> {
  /** Rolls back the active transaction; distinguishes transactions from root databases. */
  rollback(): never;
}

/** PostgreSQL schema and clock configuration; construction never installs or migrates tables. */
export type DrizzleAdapterOptions = PostgresAdapterOptions;
