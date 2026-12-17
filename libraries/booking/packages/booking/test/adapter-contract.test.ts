import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import type { Instant } from "@makerkit/booking-core";
import {
  ADAPTER_CONTRACT_VERSION,
  BOOKING_COMMAND_TYPES,
  COMMAND_FAILURE_REASONS,
} from "../src/adapter.ts";
import type {
  AdapterTransaction,
  BookingAdapter,
  BookingCommand,
  BookingCommandType,
  BookingReads,
  CommandFailure,
  CommandFailureReason,
  CommandResult,
  CommandSuccess,
} from "../src/adapter.ts";
import { fakeAdapter as fake } from "./helpers/fake-adapter.ts";

const purge: BookingCommand = {
  type: "idempotency.purgeExpired",
  tenantId: "tenant-1",
  before: "2026-12-01T00:00:00.000Z",
};

describe("US007 adapter contract v1", () => {
  it("accepts a minimal adapter with asynchronous reads and object results", async () => {
    expectTypeOf(fake).toEqualTypeOf<BookingAdapter<never>>();
    expectTypeOf(fake.read).toEqualTypeOf<BookingReads>();
    expectTypeOf(fake.contractVersion).toEqualTypeOf<1>();
    expectTypeOf(ADAPTER_CONTRACT_VERSION).toEqualTypeOf<1>();
    expect(fake.id).toBe("fake");
    expect(fake.capabilities.joinTransaction).toBe(false);
    expect(fake.contractVersion).toBe(ADAPTER_CONTRACT_VERSION);
    await expect(fake.checkSchema()).resolves.toEqual({ version: 1 });
    await expect(fake.execute(purge)).resolves.toEqual({
      ok: true,
      replayed: false,
      bookingId: null,
      affected: 0,
    });

    const byId = { tenantId: "tenant-1", id: "entity-1" };
    const page = { tenantId: "tenant-1", limit: 10 };
    for (const reads of [fake.read.resources, fake.read.schedules, fake.read.bookingTypes]) {
      await expect(reads.get(byId)).resolves.toBeNull();
      await expect(reads.list(page)).resolves.toEqual({ items: [], nextCursor: null });
    }
    await expect(fake.read.bookings.get(byId)).resolves.toBeNull();
    await expect(fake.read.bookings.list(page)).resolves.toEqual({ items: [], nextCursor: null });
    await expect(
      fake.read.bookings.findBlocking({
        tenantId: "tenant-1",
        resourceIds: ["resource-1"],
        range: { startMs: 0, endMs: 1 },
      }),
    ).resolves.toEqual({ blocked: [] });
    await expect(
      fake.read.events.list({ tenantId: "tenant-1", bookingId: "booking-1" }),
    ).resolves.toEqual({ events: [] });
    await expect(
      fake.read.idempotency.find({ tenantId: "tenant-1", scope: "create", key: "key-1" }),
    ).resolves.toBeNull();
  });

  it("requires tenantId for every read (DEC009, R5)", async () => {
    // @ts-expect-error Resource reads cannot omit tenantId.
    await fake.read.resources.get({ id: "resource-1" });
    // @ts-expect-error Resource lists cannot omit tenantId.
    await fake.read.resources.list({ limit: 10 });
    // @ts-expect-error Schedule reads cannot omit tenantId.
    await fake.read.schedules.get({ id: "schedule-1" });
    // @ts-expect-error Schedule lists cannot omit tenantId.
    await fake.read.schedules.list({ limit: 10 });
    // @ts-expect-error Booking-type reads cannot omit tenantId.
    await fake.read.bookingTypes.get({ id: "type-1" });
    // @ts-expect-error Booking-type lists cannot omit tenantId.
    await fake.read.bookingTypes.list({ limit: 10 });
    // @ts-expect-error Booking reads cannot omit tenantId.
    await fake.read.bookings.get({ id: "booking-1" });
    // @ts-expect-error Booking lists cannot omit tenantId.
    await fake.read.bookings.list({ limit: 10 });
    // @ts-expect-error Blocking queries cannot omit tenantId.
    await fake.read.bookings.findBlocking({ resourceIds: [], range: { startMs: 0, endMs: 1 } });
    // @ts-expect-error Event lists cannot omit tenantId.
    await fake.read.events.list({ bookingId: "booking-1" });
    // @ts-expect-error Idempotency queries cannot omit tenantId.
    await fake.read.idempotency.find({ scope: "create", key: "key-1" });
    // @ts-expect-error Optional input fields cannot explicitly be undefined.
    await fake.read.resources.list({ tenantId: "tenant-1", limit: 10, cursor: undefined });
  });

  it("requires tenantId on commands, including maintenance (R5)", () => {
    expectTypeOf<BookingCommand["tenantId"]>().toEqualTypeOf<string>();
    expectTypeOf<Extract<BookingCommand, { tenantId?: string }>>().toEqualTypeOf<BookingCommand>();
    // @ts-expect-error Commands cannot omit tenantId.
    const missingTenant: BookingCommand = {
      type: "idempotency.purgeExpired",
      before: purge.before,
    };
    expect(missingTenant.type).toBe("idempotency.purgeExpired");
    expectTypeOf(purge.before).toEqualTypeOf<Instant>();
  });

  it("ties transaction support to the adapter generic (EC007)", async () => {
    type Tx = { query(sql: string): Promise<unknown> };
    const transactional: BookingAdapter<Tx> = {
      ...fake,
      read: { ...fake.read },
      capabilities: { joinTransaction: true },
    };
    const transaction: Tx = { query: async () => null };
    expectTypeOf(transactional.capabilities.joinTransaction).toEqualTypeOf<true>();
    expectTypeOf<AdapterTransaction<typeof transactional>>().toEqualTypeOf<Tx>();
    expectTypeOf<AdapterTransaction<BookingAdapter<{ q: 1 }>>>().toEqualTypeOf<{ q: 1 }>();
    expectTypeOf<AdapterTransaction<typeof fake>>().toEqualTypeOf<never>();

    const invalid: BookingAdapter<Tx> = {
      ...fake,
      // @ts-expect-error An adapter with a transaction type must advertise support.
      capabilities: { joinTransaction: false },
    };
    expect(invalid.capabilities.joinTransaction).toBe(false);
    await expect(transactional.execute(purge, { transaction })).resolves.toHaveProperty("ok", true);
    // @ts-expect-error Tx = never rejects an external transaction.
    await fake.execute(purge, { transaction });
    // @ts-expect-error exactOptionalPropertyTypes also rejects explicit undefined.
    await fake.execute(purge, { transaction: undefined });
  });

  it("requires complete results and recognizes the growable failure reasons (DEC006, DEC008)", () => {
    expect(COMMAND_FAILURE_REASONS).toEqual([
      "conflict",
      "version_mismatch",
      "idempotency_mismatch",
      "not_found",
      "slug_taken",
      "booking_limit_reached",
      "hold_expired",
      "hold_not_due",
      "hold_invalid_state",
      "approval_policy_changed",
      "approval_invalid_state",
      "approval_hold_unsupported",
      "approval_expired",
      "booking_started",
      "min_notice",
    ]);
    expectTypeOf<CommandResult>().toEqualTypeOf<CommandSuccess | CommandFailure>();
    expectTypeOf<CommandFailureReason>().toEqualTypeOf<
      | "conflict"
      | "version_mismatch"
      | "idempotency_mismatch"
      | "not_found"
      | "slug_taken"
      | "booking_limit_reached"
      | "hold_expired"
      | "hold_not_due"
      | "hold_invalid_state"
      | "approval_policy_changed"
      | "approval_invalid_state"
      | "approval_hold_unsupported"
      | "approval_expired"
      | "booking_started"
      | "min_notice"
    >();
    for (const reason of COMMAND_FAILURE_REASONS) {
      const result: CommandResult = { ok: false, reason };
      expect(result.ok).toBe(false);
    }
    // @ts-expect-error Arbitrary failure reasons are not part of this contract version.
    const unknownReason: CommandResult = { ok: false, reason: "boom" };
    // @ts-expect-error Success requires replayed, bookingId and affected.
    const incomplete: CommandResult = { ok: true };
    expect(unknownReason.ok).toBe(false);
    expect(incomplete.ok).toBe(true);
  });

  it("lists all ten command types without duplicates and supports a default branch", () => {
    expect(BOOKING_COMMAND_TYPES).toEqual([
      "booking.create",
      "booking.createRoundRobin",
      "booking.reschedule",
      "booking.setStatus",
      "resource.upsert",
      "schedule.upsert",
      "schedule.delete",
      "schedule.setOverrides",
      "bookingType.upsert",
      "idempotency.purgeExpired",
    ]);
    expect(new Set(BOOKING_COMMAND_TYPES).size).toBe(10);
    expectTypeOf<(typeof BOOKING_COMMAND_TYPES)[number]>().toEqualTypeOf<BookingCommandType>();
    expectTypeOf<BookingCommandType>().toEqualTypeOf<BookingCommand["type"]>();

    const dispatch = (command: BookingCommand): BookingCommandType | "unknown" => {
      switch (command.type) {
        case "booking.create":
        case "booking.createRoundRobin":
        case "booking.reschedule":
        case "booking.setStatus":
        case "resource.upsert":
        case "schedule.upsert":
        case "schedule.delete":
        case "schedule.setOverrides":
        case "bookingType.upsert":
        case "idempotency.purgeExpired":
          return command.type;
        default:
          expectTypeOf(command).toEqualTypeOf<never>();
          return "unknown";
      }
    };
    expect(dispatch(purge)).toBe("idempotency.purgeExpired");
  });
});
