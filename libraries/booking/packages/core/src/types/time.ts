/** ISO 8601 instant; library outputs always use UTC `Z` with milliseconds, e.g. `2026-12-01T09:00:00.000Z`. */
export type Instant = string;

/** Input instant as an ISO 8601 string with `Z` or an offset, or a `Date`. */
export type InstantInput = string | Date;

/** Local calendar date in `YYYY-MM-DD` format. */
export type PlainDateString = string;

/** Wall-clock time in `HH:MM` format; `24:00` is allowed only as an interval end. */
export type WallTime = string;

/** IANA time-zone identifier, validated and canonicalized at runtime; offsets such as `GMT-05:00` are rejected. */
export type TimeZone = string;

/** Half-open instant interval `[startsAt, endsAt)` with `startsAt < endsAt`. */
export interface Interval {
  startsAt: Instant;
  endsAt: Instant;
}

/** Half-open epoch-millisecond range `[startMs, endMs)` used by the engine and adapters. */
export interface IntervalMs {
  startMs: number;
  endMs: number;
}

/** Half-open wall-clock interval for weekly rules and date overrides; `end` may be `24:00`. */
export interface WallTimeInterval {
  start: WallTime;
  end: WallTime;
}
