import type { BookingType, IntervalMs, PlainDateString, Slot } from "@makerkit/booking-core";
import {
  fromEpochMs,
  parseTimeZone,
  resolveDateRange,
  toEpochMs,
  toLocalParts,
} from "@makerkit/booking-core";
import type { BookingLimitPeriods } from "../adapter.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { invalidCommandResult } from "./command-result.ts";
import type { ServiceContext } from "./context.ts";
import { parseField, snapshotInput, validationError } from "./validation.ts";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const FIRST_MONDAY = 4 * DAY_MS;
const LAST_INSTANT = Date.parse("9999-12-31T23:59:59.999Z");
type Limits = NonNullable<BookingType["bookingLimits"]>;
type LimitUnit = "day" | "week";
type LimitPeriod = { unit: LimitUnit; limit: number } & IntervalMs;

export function normalizeBookingLimits(input: unknown): Limits | undefined {
  if (input === undefined) return undefined;

  const value = snapshotInput(input, ["bookingLimits"]) as Record<string, unknown>;
  const limits: Limits = {};
  for (const key of ["perDay", "perWeek"] as const) {
    const count = value[key];
    if (count === undefined) continue;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 32767) {
      throw validationError("out_of_range", count, ["bookingLimits", key]);
    }
    limits[key] = count;
  }
  if (limits.perDay === undefined && limits.perWeek === undefined) {
    throw validationError("invalid_field", input, ["bookingLimits"]);
  }
  if (value.timeZone !== undefined) {
    const timeZone = value.timeZone as string;
    limits.timeZone = parseField(timeZone, ["bookingLimits", "timeZone"], parseTimeZone);
  }
  return limits;
}

/** Requires limit support, and zone support when the limits name a time zone. */
export function assertBookingLimitsSupported<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  limits: Limits,
): void {
  const { capabilities, read } = context.adapter;
  const counts =
    capabilities.bookingLimits === true && typeof read.bookings.countForLimits === "function";
  const zones = limits.timeZone === undefined || capabilities.bookingLimitTimeZones === true;
  if (!counts || !zones) {
    throw validationError("unsupported_booking_limits", undefined, ["bookingLimits"]);
  }
}

/** UTC scopes, which storage also enforces for limits without a time zone. */
export function bookingLimitScopes(limits: Limits) {
  return [
    { limit: limits.perDay, width: DAY_MS, anchor: 0 },
    { limit: limits.perWeek, width: WEEK_MS, anchor: FIRST_MONDAY },
  ];
}

export function bookingPeriodStart(epochMs: number, width: number, anchor: number): number {
  return Math.floor((epochMs - anchor) / width) * width + anchor;
}

/**
 * Day and Monday-based week periods touched by a nonempty, half-open booked window,
 * in the limits' time zone or in UTC without one.
 */
export function bookingLimitPeriods(range: IntervalMs, limits: Limits): LimitPeriod[] {
  const periods =
    limits.timeZone === undefined ? utcPeriods(range, limits) : zonedPeriods(range, limits);

  return periods.sort((a, b) => a.startMs - b.startMs);
}

function utcPeriods({ startMs, endMs }: IntervalMs, limits: Limits): LimitPeriod[] {
  const result: LimitPeriod[] = [];
  for (const { limit, width, anchor } of bookingLimitScopes(limits)) {
    if (limit === undefined) continue;

    const unit = width === DAY_MS ? "day" : "week";
    const first = bookingPeriodStart(startMs, width, anchor);
    for (let from = first; from < endMs; from += width) {
      result.push({ unit, startMs: from, endMs: Math.min(from + width, LAST_INSTANT), limit });
    }
  }
  return result;
}

function zonedPeriods({ startMs, endMs }: IntervalMs, limits: Limits): LimitPeriod[] {
  const result: LimitPeriod[] = [];
  for (const [unit, limit] of [
    ["day", limits.perDay],
    ["week", limits.perWeek],
  ] as const) {
    if (limit === undefined) continue;

    // The next period starts where this one ends, whatever a clock change does to its length.
    for (let from = startMs; from < endMs;) {
      const period = localPeriod(from, unit, limits.timeZone!);
      result.push({ unit, ...period, limit });
      from = period.endMs;
    }
  }
  return result;
}

/**
 * The local day or Monday-based week containing an instant. Resolving from an instant
 * inside the period means a date skipped by a zone change never starts one. Core resolves
 * dates through local year 9999, so the last days of that year are out of range here.
 */
function localPeriod(epochMs: number, unit: LimitUnit, timeZone: string): IntervalMs {
  const { date } = toLocalParts({ instant: fromEpochMs(epochMs), timeZone });
  const [from, to] = unit === "day" ? [date, date] : weekOf(date);
  const { range } = resolveDateRange({ from, to, timeZone });

  return { startMs: toEpochMs(range.from), endMs: toEpochMs(range.to) };
}

/** Monday and Sunday of the Gregorian week containing a date. */
function weekOf(date: PlainDateString): [PlainDateString, PlainDateString] {
  const monday = bookingPeriodStart(Date.parse(`${date}T00:00:00.000Z`), WEEK_MS, FIRST_MONDAY);
  const plainDate = (epochMs: number) => new Date(epochMs).toISOString().slice(0, 10);

  return [plainDate(monday), plainDate(monday + 6 * DAY_MS)];
}

/** The periods a booking command carries so storage can count limits in their time zone. */
export function commandLimitPeriods(
  type: BookingType,
  slot: Pick<Slot, "startsAt" | "endsAt">,
): { limitPeriods?: BookingLimitPeriods } {
  const limits = type.bookingLimits;
  if (limits?.timeZone === undefined) return {};

  const range = { startMs: toEpochMs(slot.startsAt), endMs: toEpochMs(slot.endsAt) };
  const periods = bookingLimitPeriods(range, limits).map(({ unit, startMs, endMs }) => ({
    unit,
    startsAt: fromEpochMs(startMs),
    endsAt: fromEpochMs(endMs),
  }));

  return { limitPeriods: { timeZone: limits.timeZone, periods } };
}

export async function readSaturatedPeriods<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  type: BookingType,
  range: IntervalMs,
  options?: OperationOptions<Tx>,
  excludeBookingId?: string,
): Promise<IntervalMs[]> {
  if (type.bookingLimits === undefined) return [];
  assertBookingLimitsSupported(context, type.bookingLimits);
  let limits: Limits;
  try {
    limits = normalizeBookingLimits(type.bookingLimits)!;
  } catch {
    throw invalidCommandResult();
  }
  const periods = bookingLimitPeriods(range, limits);
  const saturated: IntervalMs[] = [];
  for (let index = 0; index < periods.length; index += 512) {
    const batch = periods.slice(index, index + 512);
    const result = await context.adapter.read.bookings.countForLimits!(
      {
        tenantId,
        bookingTypeId: type.id,
        periods: batch.map(({ startMs, endMs }) => ({ startMs, endMs })),
        ...(excludeBookingId === undefined ? {} : { excludeBookingId }),
      },
      options,
    );
    const counts = result?.counts;
    if (!Array.isArray(counts) || counts.length !== batch.length) throw invalidCommandResult();
    for (const [offset, period] of batch.entries()) {
      const count = counts[offset];
      if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
        throw invalidCommandResult();
      }
      if (count >= period.limit) saturated.push(period);
    }
  }
  return saturated;
}

export async function bookingLimitReached<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  type: BookingType,
  slot: Pick<Slot, "startsAt" | "endsAt">,
  options?: OperationOptions<Tx>,
  excludeBookingId?: string,
): Promise<boolean> {
  if (type.bookingLimits === undefined) return false;
  const periods = await readSaturatedPeriods(
    context,
    tenantId,
    type,
    { startMs: toEpochMs(slot.startsAt), endMs: toEpochMs(slot.endsAt) },
    options,
    excludeBookingId,
  );
  return periods.length > 0;
}

export async function filterSlotsByBookingLimits<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  type: BookingType,
  slots: Slot[],
  options?: OperationOptions<Tx>,
  excludeBookingId?: string,
): Promise<{ slots: Slot[] }> {
  if (type.bookingLimits === undefined || slots.length === 0) return { slots };
  const saturated = await readSaturatedPeriods(
    context,
    tenantId,
    type,
    { startMs: toEpochMs(slots[0]!.startsAt), endMs: toEpochMs(slots.at(-1)!.endsAt) },
    options,
    excludeBookingId,
  );

  let index = 0;
  return {
    slots: slots.filter((slot) => {
      const start = Date.parse(slot.startsAt);
      while (saturated[index] !== undefined && saturated[index]!.endMs <= start) index++;
      const next = saturated[index];
      return next === undefined || Date.parse(slot.endsAt) <= next.startMs;
    }),
  };
}
