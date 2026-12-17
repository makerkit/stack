import { bookingLimitScopes, bookingPeriodStart } from "../internal/booking-limits.ts";
import { reservesCapacity } from "../internal/holds.ts";
import type { Booking, BookingType, IntervalMs } from "@makerkit/booking-core";

export function countBookingsByPeriod(
  bookings: Iterable<Booking>,
  tenantId: string,
  bookingTypeId: string,
  periods: readonly IntervalMs[],
  now: number,
  excludeBookingId?: string,
): number[] {
  if (periods.length === 0) return [];
  const windowStart = Math.min(...periods.map(({ startMs }) => startMs));
  const windowEnd = Math.max(...periods.map(({ endMs }) => endMs));
  const starts: number[] = [];
  const ends: number[] = [];
  for (const booking of bookings) {
    if (
      booking.tenantId !== tenantId ||
      booking.bookingTypeId !== bookingTypeId ||
      booking.id === excludeBookingId ||
      !reservesCapacity(booking, now)
    )
      continue;

    const start = Date.parse(booking.startsAt);
    const end = Date.parse(booking.endsAt);
    if (start < windowEnd && end > windowStart) {
      starts.push(start);
      ends.push(end);
    }
  }

  starts.sort((a, b) => a - b);
  ends.sort((a, b) => a - b);
  // Starts at the closing boundary and ends at the opening boundary do not overlap.
  return periods.map(
    ({ startMs, endMs }) => countBefore(starts, endMs) - countBefore(ends, startMs + 1),
  );
}

/** Whether ascending periods meet end to start and together cover a booked window. */
export function coversWindow(periods: readonly IntervalMs[], window: IntervalMs): boolean {
  const first = periods[0];
  const last = periods.at(-1);
  if (first === undefined || last === undefined) return false;

  const contiguous = periods.every(
    (period, index) => index === 0 || period.startMs === periods[index - 1]!.endMs,
  );
  return contiguous && first.startMs <= window.startMs && last.endMs >= window.endMs;
}

function countBefore(values: readonly number[], instant: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle]! < instant) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Count across arbitrarily long direct commands without materializing every calendar period. */
export function hasSaturatedPeriod(
  bookings: Iterable<Booking>,
  tenantId: string,
  bookingTypeId: string,
  range: IntervalMs,
  limits: NonNullable<BookingType["bookingLimits"]>,
  now: number,
  excludeBookingId?: string,
): boolean {
  const scopes = bookingLimitScopes(limits).flatMap(({ limit, width, anchor }) =>
    limit === undefined
      ? []
      : [
          {
            limit,
            width,
            anchor,
            first: bookingPeriodStart(range.startMs, width, anchor),
            end: bookingPeriodStart(range.endMs - 1, width, anchor) + width,
          },
        ],
  );
  if (scopes.length === 0) return false;
  const windowStart = Math.min(...scopes.map(({ first }) => first));
  const windowEnd = Math.max(...scopes.map(({ end }) => end));

  // Take one snapshot of relevant bounds to reuse for both calendar scopes.
  const active: IntervalMs[] = [];
  for (const booking of bookings) {
    if (
      booking.tenantId === tenantId &&
      booking.bookingTypeId === bookingTypeId &&
      booking.id !== excludeBookingId &&
      reservesCapacity(booking, now)
    ) {
      const startMs = Date.parse(booking.startsAt);
      const endMs = Date.parse(booking.endsAt);
      if (startMs < windowEnd && endMs > windowStart) active.push({ startMs, endMs });
    }
  }

  for (const { limit, width, anchor, first, end } of scopes) {
    const deltas = new Map<number, number>();
    for (const booking of active) {
      const start = Math.max(first, bookingPeriodStart(booking.startMs, width, anchor));
      const endExclusive = Math.min(
        end,
        bookingPeriodStart(booking.endMs - 1, width, anchor) + width,
      );
      if (start >= endExclusive) continue;

      deltas.set(start, (deltas.get(start) ?? 0) + 1);
      deltas.set(endExclusive, (deltas.get(endExclusive) ?? 0) - 1);
    }

    let count = 0;
    for (const [, delta] of [...deltas].sort(([a], [b]) => a - b)) {
      count += delta;
      if (count >= limit) return true;
    }
  }
  return false;
}
