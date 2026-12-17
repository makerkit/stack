import { StackError } from "../index.ts";

/** A clock that only moves when told to. */
export interface FakeClock {
  /** Returns the current instant as a new Date. */
  now(): Date;
  /** Moves time forward by `ms` milliseconds (or backward when negative). */
  advance(ms: number): void;
  /** Jumps to an instant. */
  set(instant: Date | string | number): void;
}

function toTime(instant: Date | string | number, path: string): number {
  const time = new Date(instant).getTime();
  if (Number.isNaN(time)) {
    throw new StackError("INVALID_INPUT", `Invalid ${path}.`, {
      details: { path, reason: "invalid_date" },
    });
  }
  return time;
}

/**
 * Creates a {@link FakeClock} starting at `start`, which defaults to
 * 2026-01-01T00:00:00.000Z so tests are deterministic.
 */
export function fakeClock(start: Date | string | number = "2026-01-01T00:00:00.000Z"): FakeClock {
  let time = toTime(start, "start");
  return {
    now: () => new Date(time),
    advance(ms: number) {
      if (!Number.isFinite(ms)) {
        throw new StackError("INVALID_INPUT", "Invalid ms.", {
          details: { path: "ms", reason: "not_finite" },
        });
      }
      time += ms;
    },
    set(instant: Date | string | number) {
      time = toTime(instant, "instant");
    },
  };
}
