import { fromEpochMs } from "@makerkit/booking-core";
import type { IntervalMs } from "@makerkit/booking-core";
import type { MetadataSchemas } from "../metadata.ts";
import type { ServiceContext } from "./context.ts";
import { validationError } from "./validation.ts";

export interface SeatRange extends IntervalMs {
  seats?: number;
}

/** Returns where admitting the requested seats would exceed capacity. */
export function saturatedRanges(
  ranges: readonly SeatRange[],
  capacity: number,
  seats: number,
): IntervalMs[] {
  const events = new Map<number, number>();
  for (const { startMs, endMs, seats = 1 } of ranges) {
    events.set(startMs, (events.get(startMs) ?? 0) + seats);
    events.set(endMs, (events.get(endMs) ?? 0) - seats);
  }

  const exceeds = (occupied: number) => occupied + seats > capacity;
  const blocked: IntervalMs[] = [];
  let occupied = 0;
  let startMs: number | undefined;
  // Combine all events at the same instant so touching ranges obey half-open bounds.
  for (const [at, delta] of [...events].sort(([a], [b]) => a - b)) {
    const wasSaturated = exceeds(occupied);
    occupied += delta;
    const isSaturated = exceeds(occupied);
    if (!wasSaturated && isSaturated) startMs = at;
    if (wasSaturated && !isSaturated && startMs !== undefined) {
      blocked.push({ startMs, endMs: at });
      startMs = undefined;
    }
  }
  return blocked;
}

/** Validates positive seat counts at input boundaries while preserving legacy defaults. */
export function normalizeSeatCount(value: unknown, field: "capacity" | "seats"): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 32767) {
    throw validationError("out_of_range", value, [field]);
  }
  return value;
}

export function assertCapacitySupported<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  field: "capacity" | "seats",
  amount: number,
): void {
  if (amount > 1 && context.adapter.capabilities.capacity !== true) {
    throw validationError("unsupported_capacity", amount, [field]);
  }
}

export const MAX_BUSY_RANGES_PER_RESOURCE = 100_000;

/** Preserve core's input budget even when the occupancy sweep collapses many rows. */
export function capacityBlockedRanges(
  ranges: readonly SeatRange[],
  capacity: number,
  seats: number,
  maxBusyRanges = MAX_BUSY_RANGES_PER_RESOURCE,
): readonly IntervalMs[] {
  if (ranges.length > maxBusyRanges) {
    throw validationError("busy_ranges_too_large", ranges.length);
  }
  for (const range of ranges) {
    if (normalizeSeatCount(range.seats, "seats") > capacity) {
      throw validationError("out_of_range", range.seats, ["seats"]);
    }
    if (capacity > 1) {
      // The sweep can drop unsaturated ranges before the core sees them.
      fromEpochMs(range.startMs);
      fromEpochMs(range.endMs);
      if (range.startMs >= range.endMs) throw validationError("invalid_interval", range);
    }
  }
  return capacity === 1 ? ranges : saturatedRanges(ranges, capacity, seats);
}
