import { expect, expectTypeOf, it } from "vite-plus/test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Booking, InstantInput } from "@makerkit/booking-core";
import { createBooking } from "../src/index.ts";
import type { BookingClient } from "../src/index.ts";
import type { BookingAdapter, BookingReads } from "../src/adapter.ts";

// Typed host-app stubs keep these examples independent of HTTP and DB libraries.
declare const request: { headers: { get(name: string): string | null } };
declare const meetings: { name: "meetings" };
interface FakeTx {
  insert(table: typeof meetings): {
    values(input: { dealId: string; bookingId: string }): Promise<void>;
  };
}
declare const db: { transaction<T>(callback: (tx: FakeTx) => Promise<T>): Promise<T> };
declare const org: { id: string };
declare const rep: { id: string };
declare const deal: { id: string };
declare const startsAt: InstantInput;
declare const newStart: InstantInput;
declare const id: string;
declare const reads: BookingReads;
declare const adapter: BookingAdapter;

// 1. Consultation booking (single coach, Europe/Rome).
async function example1(booking: BookingClient) {
  await booking.resources.create({ id: "user_123", kind: "user", name: "Dr. Rossi" });
  await booking.schedules.create({
    resourceId: "user_123",
    name: "Clinic hours",
    timeZone: "Europe/Rome",
    isDefault: true,
    // Retain literal weekdays so the mapped values satisfy the Weekday union.
    rules: ([1, 2, 3, 4, 5] as const).map((weekday) => ({ weekday, start: "09:00", end: "13:00" })),
    overrides: [{ date: "2026-12-24", intervals: [] }],
  });
  await booking.bookingTypes.create({
    id: "consult-30",
    name: "30-min consultation",
    durationMinutes: 30,
    bufferAfterMinutes: 10,
    minNoticeMinutes: 120,
    bookingWindow: { kind: "rolling", days: 30 },
    assignments: [{ resourceId: "user_123" }],
  });
  const { slots } = await booking.availability.list({
    bookingTypeId: "consult-30",
    dates: { from: "2026-12-01", to: "2026-12-07", timeZone: "America/New_York" },
  });
  const slot = slots[0];
  if (!slot) return; // noUncheckedIndexedAccess requires guarding an empty slot list.
  const b = await booking.bookings.create({
    bookingTypeId: "consult-30",
    startsAt: slot.startsAt,
    attendees: [{ name: "Ann", email: "ann@example.com", timeZone: "America/New_York" }],
    idempotencyKey: request.headers.get("Idempotency-Key")!,
  });
  return b; // Preserve the booking for the independently compiled third example.
}

// 2. CRM meeting scheduling, tenant-scoped and atomic with the app's own table.
async function example2() {
  // A typed fake adapter supplies the host transaction type without a DB dependency.
  const fakeAdapter: BookingAdapter<FakeTx> = {
    id: "fake",
    contractVersion: 1,
    capabilities: { joinTransaction: true },
    read: { ...reads },
    execute: async () => ({ ok: true, replayed: false, bookingId: null, affected: 0 }),
    checkSchema: async () => ({ version: 1 }),
  };
  const booking = createBooking({ adapter: fakeAdapter }).forTenant("default");
  const crm = booking.forTenant(org.id);
  await db.transaction(async (tx) => {
    const meeting = await crm.bookings.create(
      { bookingTypeId: "discovery", resourceId: rep.id, startsAt, metadata: { dealId: deal.id } },
      { transaction: tx },
    );
    await tx.insert(meetings).values({ dealId: deal.id, bookingId: meeting.id });
  });
}

// 3. Coaching appointments: b is a parameter because examples compile independently.
async function example3(booking: BookingClient, b: Booking) {
  await booking.bookings.reschedule(
    { id: b.id, startsAt: newStart },
    { expectedVersion: b.version },
  );
  await booking.bookings.cancel({ id: b.id, reason: "client request" });
}

// 4. Resource availability (meeting room; not a user).
async function example4(booking: BookingClient) {
  await booking.resources.create({ id: "room-a", kind: "room", name: "Room A" });
  // ... schedule + bookingType "room-1h" assigned to room-a ...
  const free = await booking.availability.check({
    bookingTypeId: "room-1h",
    startsAt: "2026-12-02T10:00:00Z",
  });
  return free;
}

// 5. A hand-written Standard Schema replaces z.object to avoid adding zod.
async function example5() {
  const bookingSchema: StandardSchemaV1<{ dealId: string }> = {
    "~standard": {
      version: 1,
      vendor: "example",
      validate: () => ({ value: { dealId: "deal" } }),
    },
  };
  const typed = createBooking({ adapter, metadata: { booking: bookingSchema } }).forTenant(
    "default",
  );
  const m = await typed.bookings.get({ id });
  expectTypeOf(m.metadata.dealId).toEqualTypeOf<string>();
}

it("type-checks all five ARCHITECTURE §5.7 examples without executing stubs", () => {
  for (const example of [example1, example2, example3, example4, example5]) {
    expect(example).toBeTypeOf("function");
  }
});
