import { sql } from "kysely";
import type { RawBuilder } from "kysely";

/** Reads the adapter's injected clock as a UTC instant with milliseconds. */
export type ClockReading = () => string;

/**
 * The instant that decides time-based visibility in a read. With an injected clock its
 * reading is a bound parameter, so reads agree with commands and the service; without one
 * the database clock decides.
 */
export function storageTime(now: ClockReading | undefined): RawBuilder<Date> {
  if (now === undefined) return sql<Date>`statement_timestamp()`;
  return sql<Date>`${now()}::timestamptz`;
}

/**
 * Whether the `bookings` row behind `alias` still reserves capacity: a timed hold does so
 * only before its deadline, swept or not, as in the command function. The caller has
 * already restricted the row to a blocking status.
 */
export function notOverdueHold(alias: string, now: ClockReading | undefined): RawBuilder<boolean> {
  const status = sql.ref(`${alias}.status`);
  const deadline = sql.ref(`${alias}.hold_expires_at`);

  return sql<boolean>`(${status} <> 'held' OR ${deadline} IS NULL OR ${deadline} > ${storageTime(now)})`;
}
