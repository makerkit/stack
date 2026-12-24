import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type { BookingGuardInput } from "../../src/booking/guard-contracts.ts";
import {
  assertCanRescheduleBooking,
  assertCanRescheduleBookingForStaff,
} from "../../src/booking/reschedule-guard.ts";
import { BookingError } from "../../src/errors.ts";
import type { BookingErrorCode } from "../../src/errors.ts";
import { canTransition } from "../../src/lifecycle.ts";

const startsAt = "2026-11-16T10:00:00.000Z";
const input: BookingGuardInput = {
  booking: { status: "confirmed", startsAt },
  now: "2026-11-16T09:59:59.999Z",
};

function expectFailure(run: () => unknown, code: BookingErrorCode, reason: string, value?: string) {
  try {
    run();
    expect.unreachable("Expected a BookingError");
  } catch (error) {
    expect(error).toBeInstanceOf(BookingError);
    const failure = error as BookingError;
    expect(failure.code).toBe(code);
    expect(failure.details.reason).toBe(reason);
    expect(Object.keys(failure.details).sort()).toEqual(["reason", "value"]);
    expect(typeof failure.details.value).toBe("string");
    expect((failure.details.value as string).length).toBeLessThanOrEqual(64);
    if (value !== undefined) expect(failure.details.value).toBe(value);
  }
}

describe("assertCanRescheduleBooking (US010, DEC015, PRD DEC002, EC013, ADR-0004)", () => {
  const statuses = ["held", "pending", "confirmed", "cancelled", "rejected", "expired"] as const;
  const times = [
    ["before", input.now],
    ["equal", startsAt],
    ["after", "2026-11-16T10:00:00.001Z"],
  ] as const;

  for (const status of statuses) {
    for (const [boundary, now] of times) {
      it(`${status}, ${boundary}: status policy precedes the cutoff`, () => {
        const value = { booking: { status, startsAt }, now };
        const run = () => assertCanRescheduleBooking(value);
        const allowStarted = () =>
          assertCanRescheduleBookingForStaff(value, { allowStarted: true });
        if (status !== "confirmed") {
          expectFailure(run, "INVALID_TRANSITION", "invalid_reschedule_status", status);
          expectFailure(allowStarted, "INVALID_TRANSITION", "invalid_reschedule_status", status);
          return;
        }
        expect(allowStarted()).toEqual({ allowed: true });
        if (boundary !== "before") {
          expectFailure(run, "INVALID_TRANSITION", "booking_started", startsAt);
          expectFailure(
            () => assertCanRescheduleBookingForStaff(value, { allowStarted: false }),
            "INVALID_TRANSITION",
            "booking_started",
            startsAt,
          );
        } else {
          expect(run()).toEqual({ allowed: true });
        }
      });
    }
  }

  it("permits rescheduling independently of same-status transitions and destination state", () => {
    expect(canTransition("confirmed", "confirmed")).toBe(false);
    expect(assertCanRescheduleBooking(input)).toEqual({ allowed: true });
    expectTypeOf(assertCanRescheduleBooking).parameter(0).toEqualTypeOf<BookingGuardInput>();
    expectTypeOf(assertCanRescheduleBookingForStaff)
      .parameter(1)
      .toEqualTypeOf<{ allowStarted?: boolean } | undefined>();
  });

  it.each([
    null,
    undefined,
    false,
    42,
    "booking",
    [],
    {},
    { booking: null },
    { booking: [] },
    { booking: "booking" },
  ])("rejects malformed input %#", (value) => {
    expectFailure(
      () => assertCanRescheduleBooking(value as unknown as BookingGuardInput),
      "VALIDATION_FAILED",
      "invalid_booking_guard",
    );
  });

  it.each([undefined, null, "CONFIRMED", "", "toString", "__proto__", 42, {}, [], "x".repeat(100)])(
    "rejects invalid status %#",
    (status) => {
      expectFailure(
        () =>
          assertCanRescheduleBooking({
            ...input,
            booking: { status, startsAt },
          } as BookingGuardInput),
        "VALIDATION_FAILED",
        "invalid_booking_status",
      );
    },
  );

  const invalidInstants = [
    [undefined, "invalid_instant"],
    [null, "invalid_instant"],
    [42, "invalid_instant"],
    [new Date(Number.NaN), "invalid_instant"],
    ["2026-11-16T10:00:00", "missing_offset"],
    ["2026-11-16T10:00:00.0001Z", "sub_millisecond"],
    ["0000-01-01T00:00:00Z", "out_of_range"],
    ["2026-02-30T00:00:00Z", "invalid_instant"],
  ] as const;

  for (const status of ["confirmed", "cancelled"] as const) {
    for (const field of ["startsAt", "now"] as const) {
      it.each(invalidInstants)(
        `validates ${field} before ${status} policy: %#`,
        (value, reason) => {
          const malformed = {
            booking: { status, startsAt: field === "startsAt" ? value : startsAt },
            now: field === "now" ? value : input.now,
          } as unknown as BookingGuardInput;
          expectFailure(() => assertCanRescheduleBooking(malformed), "VALIDATION_FAILED", reason);
        },
      );
    }
  }

  it("compares instants across offsets and accepts Date clock inputs", () => {
    expect(
      assertCanRescheduleBooking({
        booking: { status: "confirmed", startsAt: "2026-11-16T15:45:00+05:45" },
        now: new Date("2026-11-16T09:59:59.999Z"),
      }),
    ).toEqual({ allowed: true });
    expectFailure(
      () => assertCanRescheduleBooking({ ...input, now: "2026-11-16T15:45:00+05:45" }),
      "INVALID_TRANSITION",
      "booking_started",
      startsAt,
    );
  });

  it.each([null, true, [], { allowStarted: "true" }, { allowStarted: 1 }, { allowStarted: null }])(
    "rejects malformed trusted options %#",
    (options) => {
      expectFailure(
        () => assertCanRescheduleBookingForStaff(input, options as { allowStarted?: boolean }),
        "VALIDATION_FAILED",
        "invalid_booking_guard",
      );
    },
  );

  it("has no allowStarted override in runtime booking data", () => {
    const withExtraData = { ...input, now: startsAt, allowStarted: true };
    expectFailure(
      () => assertCanRescheduleBooking(withExtraData),
      "INVALID_TRANSITION",
      "booking_started",
    );
  });

  it("returns synchronous fresh results without mutating frozen inputs (I5)", () => {
    const frozen = Object.freeze({ ...input, booking: Object.freeze({ ...input.booking }) });
    const first = assertCanRescheduleBooking(frozen);
    const second = assertCanRescheduleBooking(frozen);
    expectTypeOf(first).toEqualTypeOf<{ allowed: true }>();
    expect(first).toEqual({ allowed: true });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(frozen).toEqual(input);
  });
});

it("keeps the original unary reschedule guard usable as an array callback", () => {
  expect([input, input].map(assertCanRescheduleBooking)).toEqual([
    { allowed: true },
    { allowed: true },
  ]);
  expect(() => [input].forEach(assertCanRescheduleBooking)).not.toThrow();
  expectFailure(
    () => [{ ...input, now: startsAt }].forEach(assertCanRescheduleBooking),
    "INVALID_TRANSITION",
    "booking_started",
  );
});
