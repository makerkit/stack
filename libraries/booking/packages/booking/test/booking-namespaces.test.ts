import { expect, expectTypeOf, it } from "vite-plus/test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Booking } from "@makerkit/booking-core";
import type { BookingAdapter } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

const { availability } = createBooking({ adapter: memoryAdapter() }).forTenant("default");
const startsAt = "2026-12-01T10:00:00Z";
const range = { from: startsAt, to: "2026-12-02T10:00:00Z" };
const dates = { from: "2026-12-01", to: "2026-12-02", timeZone: "Europe/Rome" };

declare const adapter: BookingAdapter;
declare const transactionAdapter: BookingAdapter<{ q: 1 }>;
const schema: StandardSchemaV1<{ dealId: string }, { dealId: string; createdBy: string }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: () => ({ value: { dealId: "deal", createdBy: "user" } }),
  },
};

// Compile-only calls: these contract assertions must never execute.
async function contracts() {
  await availability.list({ bookingTypeId: "type", dates });
  // @ts-expect-error The instant and local date ranges are mutually exclusive.
  await availability.list({ bookingTypeId: "type", range, dates });
  // @ts-expect-error Exactly one range is required.
  await availability.list({ bookingTypeId: "type" });
  // @ts-expect-error exactOptionalPropertyTypes rejects explicit undefined too.
  await availability.list({ bookingTypeId: "type", range, dates: undefined });

  const client = createBooking({ adapter, metadata: { booking: schema } }).forTenant("default");
  expectTypeOf<Parameters<typeof client.bookings.create>[0]["metadata"]>().toEqualTypeOf<
    { dealId: string } | undefined
  >();
  const created = await client.bookings.create({
    bookingTypeId: "type",
    startsAt,
    metadata: { dealId: "deal" },
  });
  expectTypeOf(created).toEqualTypeOf<Booking<{ dealId: string; createdBy: string }>>();
  expectTypeOf(created.metadata.createdBy).toEqualTypeOf<string>();
  expectTypeOf((await client.bookings.get({ id: created.id })).metadata).toEqualTypeOf<{
    dealId: string;
    createdBy: string;
  }>();
  expectTypeOf((await client.bookings.list({})).items).toEqualTypeOf<
    Booking<{ dealId: string; createdBy: string }>[]
  >();
  // @ts-expect-error Validator input requires a string dealId.
  await client.bookings.create({ bookingTypeId: "type", startsAt, metadata: { dealId: 1 } });
  await client.bookings.create({
    bookingTypeId: "type",
    startsAt,
    // @ts-expect-error Output-only createdBy is not an input field.
    metadata: { dealId: "deal", createdBy: "user" },
  });
  await client.bookings.cancel({ id: created.id }, { expectedVersion: 1 });
  await client.bookings.reschedule({ id: created.id, startsAt }, { expectedVersion: 1 });
  // @ts-expect-error Create does not accept optimistic concurrency options.
  await client.bookings.create({ bookingTypeId: "type", startsAt }, { expectedVersion: 1 });
  // @ts-expect-error Tx = never disallows joining a transaction (EC007).
  await client.bookings.create({ bookingTypeId: "type", startsAt }, { transaction: { q: 1 } });
  // @ts-expect-error Read methods also reject transactions when Tx = never.
  await client.availability.list({ bookingTypeId: "type", range }, { transaction: { q: 1 } });

  const joined = createBooking({ adapter: transactionAdapter }).forTenant("default");
  expectTypeOf<
    NonNullable<Parameters<typeof joined.bookings.create>[1]>["transaction"]
  >().toEqualTypeOf<{ q: 1 } | undefined>();
  const transaction = { q: 1 } as const;
  await joined.bookings.create({ bookingTypeId: "type", startsAt }, { transaction });
  await joined.bookings.get({ id: "booking" }, { transaction });
  await joined.bookings.list({}, { transaction });
  await joined.bookings.cancel({ id: "booking" }, { transaction, expectedVersion: 1 });
  await joined.bookings.reschedule(
    { id: "booking", startsAt },
    { transaction, expectedVersion: 1 },
  );
  await joined.bookings.history({ id: "booking" }, { transaction });
  await joined.availability.list({ bookingTypeId: "type", range }, { transaction });
  await joined.availability.check({ bookingTypeId: "type", startsAt }, { transaction });
  await joined.maintenance.purgeExpiredIdempotencyKeys({}, { transaction });
  // @ts-expect-error The transaction payload must retain its literal q type.
  await joined.bookings.get({ id: "booking" }, { transaction: { q: 2 } });
}

it("type-checks metadata input/output, range XOR and transaction contracts", () => {
  expect(contracts).toBeTypeOf("function");
});
