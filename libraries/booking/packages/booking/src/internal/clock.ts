import { BookingError, fromEpochMs } from "@makerkit/booking-core";
import type { Clock } from "@makerkit/booking-core";

/** The default clock for the service and the memory adapter. */
export const systemClock: Clock = { now: () => new Date() };

/** Checks the `Clock` shape without calling it; configuration performs no clock reads. */
export function isClock(value: unknown): value is Clock {
  return typeof value === "object" && value !== null && typeof (value as Clock).now === "function";
}

/** Advance the stored timestamp even when the application clock stalls or goes backwards. */
export function nextWriteInstant(requested: string, stored: string): string {
  if (requested > stored) return requested;
  return fromEpochMs(Date.parse(stored) + 1);
}

/** Invalid or out-of-range time must never make a deadline comparison silently pass. */
export function readClockMs(clock: Clock): number {
  try {
    const time = Date.prototype.getTime.call(clock.now());
    fromEpochMs(time);
    return time;
  } catch {
    throw new BookingError("VALIDATION_FAILED", "Invalid clock reading", {
      details: { reason: "invalid_clock", value: "clock_result" },
    });
  }
}
