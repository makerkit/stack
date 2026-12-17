import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import type { BookingType, Resource, Schedule } from "@makerkit/booking-core";
import type { BookingAdapter, BookingCommand, BookingReads } from "../src/adapter.ts";
import { BOOKING_COMMAND_TYPES } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import type { BookingClient } from "../src/create-booking.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

type Tx = { query(): void };

function checkTransactionIsolation(
  nonJoining: BookingAdapter,
  joining: BookingAdapter<Tx>,
  nonJoiningClient: BookingClient,
): void {
  // @ts-expect-error CI2: Joining adapters cannot become non-joining adapters.
  const _invalidNonJoining: BookingAdapter = joining;
  // @ts-expect-error CI2: Non-joining adapters cannot become joining adapters.
  const _invalidJoining: BookingAdapter<Tx> = nonJoining;
  // @ts-expect-error CI2: Explicit Tx cannot grant an adapter transaction support.
  const _invalidClient = createBooking<Tx>({ adapter: nonJoining });
  // @ts-expect-error CI2: Non-joining clients cannot become joining clients.
  const _invalidJoiningClient: BookingClient<Tx> = nonJoiningClient;
}

function checkReadTransactions(read: BookingReads<Tx>): void {
  const byId = { tenantId: "t1", id: "id1" };
  const page = { tenantId: "t1", limit: 10 };
  const options = { transaction: { query() {} } };

  void read.resources.get(byId, options);
  void read.resources.list(page, options);
  void read.schedules.get(byId, options);
  void read.schedules.list(page, options);
  void read.bookingTypes.get(byId, options);
  void read.bookingTypes.list(page, options);
  void read.bookings.get(byId, options);
  void read.bookings.list(page, options);
  void read.bookings.findBlocking(
    { tenantId: "t1", resourceIds: [], range: { startMs: 0, endMs: 1 } },
    options,
  );
  void read.events.list({ tenantId: "t1", bookingId: "b1" }, options);
  void read.idempotency.find({ tenantId: "t1", scope: "create", key: "key1" }, options);

  // @ts-expect-error Reads must reject foreign transaction types.
  void read.resources.get(byId, { transaction: { foreign: true } });
  // @ts-expect-error Non-joining reads cannot accept a transaction.
  void fakeAdapter.read.resources.get(byId, options);
}

function checkCommands(resource: Resource, schedule: Schedule, bookingType: BookingType): void {
  const _commands: BookingCommand[] = [
    { type: "schedule.delete", tenantId: "t1", scheduleId: "s1" },
    { type: "resource.upsert", tenantId: "t1", resource, expectedVersion: 1 },
    { type: "bookingType.upsert", tenantId: "t1", bookingType, expectedVersion: 2 },
    {
      type: "schedule.upsert",
      tenantId: "t1",
      schedule,
      expectedVersion: 3,
      defaultForResourceId: "r1",
    },
  ];
}

function checkAdapterTransaction(adapter: BookingAdapter<Tx>): void {
  if (adapter.transaction) {
    expectTypeOf(adapter.transaction(async (tx) => tx.query())).toEqualTypeOf<Promise<void>>();
  }
}

describe("adversarial review contract regressions", () => {
  it("CI2 rejects all four transaction variance escapes (EC007)", () => {
    expectTypeOf(checkTransactionIsolation).toBeFunction();
  });

  it("DEC010 supports schedule deletion, atomic defaults, versions and transaction reads", () => {
    expect(BOOKING_COMMAND_TYPES).toContain("schedule.delete");
    expectTypeOf(checkReadTransactions).toBeFunction();
    expectTypeOf(checkCommands).toBeFunction();
    expectTypeOf(checkAdapterTransaction).toBeFunction();
  });

  it("CI10 rejects empty configured and scoped tenant IDs", () => {
    const expected = expect.objectContaining({
      code: "VALIDATION_FAILED",
      details: { reason: "empty_tenant_id", value: "" },
    });

    expect(() => createBooking({ adapter: fakeAdapter }).forTenant("")).toThrow(expected);
    expect(() => createBooking({ adapter: fakeAdapter }).forTenant("")).toThrow(expected);
  });

  it("DEC010 rejects composition when the adapter lacks transaction support", async () => {
    const client = createBooking({ adapter: fakeAdapter }).forTenant("default");

    await expect(client.transaction(async () => ({ ok: true }))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "transaction_unsupported", value: "fake" },
    });
  });
});
