import fc from "fast-check";
import { createBooking, isBookingError } from "@makerkit/booking";
import type { Booking, BookingClient } from "@makerkit/booking";
import type { BookingAdapter } from "@makerkit/booking/adapter";

/** One user-level step. Bookings are referenced by position so sequences shrink cleanly. */
export type Op =
  | { kind: "create"; resource: "r0" | "r1"; slot: number }
  | { kind: "cancel"; pick: number }
  | { kind: "reschedule"; pick: number; slot: number }
  | { kind: "list"; resource: "r0" | "r1" };

export const DAY = "2030-01-07";
const GRID_MINUTES = 15;
const OPEN_MINUTE = 9 * 60;
/** Booked 30 minutes plus a 15-minute buffer after, so blocked ranges are 45 minutes long. */
export const BLOCKED_MINUTES = 45;
export const BOOKED_MINUTES = 30;
/** Slots 0..26 start between 09:00 and 15:30, always fully inside the 09:00-17:00 hours. */
export const MAX_SLOT = 26;
/** Slots up to 28 have their buffer inside opening hours too; availability is compared there. */
export const LISTED_SLOT_LIMIT = 28;

export function slotInstant(slot: number): string {
  const minute = OPEN_MINUTE + slot * GRID_MINUTES;
  const hours = String(Math.floor(minute / 60)).padStart(2, "0");
  const minutes = String(minute % 60).padStart(2, "0");
  return `${DAY}T${hours}:${minutes}:00.000Z`;
}

export function slotMs(slot: number): number {
  return Date.parse(slotInstant(slot));
}

const arbResource = fc.constantFrom("r0" as const, "r1" as const);
const arbSlot = fc.integer({ min: 0, max: MAX_SLOT });

export const arbOp: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("create" as const),
      resource: arbResource,
      slot: arbSlot,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat(20) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("reschedule" as const),
      pick: fc.nat(20),
      slot: arbSlot,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("list" as const), resource: arbResource }),
  },
);

export function arbOps(maxLength: number): fc.Arbitrary<Op[]> {
  return fc.array(arbOp, { minLength: 1, maxLength });
}

/** Normalized result of one step, comparable across adapters. */
export type Outcome =
  | { ok: true; booking: Pick<Booking, "id" | "startsAt" | "endsAt" | "status" | "version"> }
  | { ok: true; slots: string[] }
  | { ok: false; code: string }
  | { ok: true; skipped: true };

export interface Run<Tx> {
  client: BookingClient<Tx>;
  /** IDs of created bookings in creation order. */
  ids: string[];
}

/** Creates a tenant with two resources, default Monday schedules and one booking type. */
export async function setupRun<Tx>(
  adapter: BookingAdapter<Tx>,
  tenantId: string,
): Promise<Run<Tx>> {
  let counter = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2030-01-01T00:00:00.000Z") },
    // Deterministic IDs make runs on two adapters directly comparable.
    generateId: (prefix) => `${prefix}_${String(++counter).padStart(4, "0")}`,
  }).forTenant(tenantId);

  for (const id of ["r0", "r1"]) {
    await client.resources.create({ id, kind: "person", name: `Host ${id}` });
    await client.schedules.create({
      resourceId: id,
      isDefault: true,
      name: "Hours",
      timeZone: "UTC",
      rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    });
  }
  // A booking type has exactly one assignment in v1, so each resource gets its own type.
  for (const id of ["r0", "r1"]) {
    await client.bookingTypes.create({
      id: `visit-${id}`,
      name: "Visit",
      durationMinutes: BOOKED_MINUTES,
      slotIntervalMinutes: GRID_MINUTES,
      bufferAfterMinutes: BLOCKED_MINUTES - BOOKED_MINUTES,
      assignments: [{ resourceId: id }],
    });
  }

  return { client, ids: [] };
}

function summary(booking: Booking): Outcome {
  return {
    ok: true,
    booking: {
      id: booking.id,
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
      status: booking.status,
      version: booking.version,
    },
  };
}

/** Runs one step through the public service API and normalizes the result. */
export async function applyOp<Tx>(run: Run<Tx>, op: Op): Promise<Outcome> {
  try {
    if (op.kind === "create") {
      const booking = await run.client.bookings.create({
        bookingTypeId: `visit-${op.resource}`,
        resourceId: op.resource,
        startsAt: slotInstant(op.slot),
        attendees: [{ name: "Guest", email: "guest@example.test" }],
      });
      run.ids.push(booking.id);
      return summary(booking);
    }

    if (op.kind === "list") {
      const { slots } = await run.client.availability.list({
        bookingTypeId: `visit-${op.resource}`,
        resourceId: op.resource,
        range: { from: `${DAY}T00:00:00.000Z`, to: `${DAY}T23:59:59.000Z` },
      });
      // Starts whose buffer would run past closing time are an engine detail, not compared.
      const limit = slotInstant(LISTED_SLOT_LIMIT);
      const starts = slots.map((slot) => slot.startsAt).filter((start) => start <= limit);
      return { ok: true, slots: starts };
    }

    const id = run.ids[op.pick % Math.max(run.ids.length, 1)];
    if (id === undefined) return { ok: true, skipped: true };

    if (op.kind === "cancel") {
      return summary(await run.client.bookings.cancel({ id }));
    }

    return summary(await run.client.bookings.reschedule({ id, startsAt: slotInstant(op.slot) }));
  } catch (error) {
    if (isBookingError(error)) return { ok: false, code: error.code };
    throw error;
  }
}
