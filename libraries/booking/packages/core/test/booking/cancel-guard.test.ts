import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { assertCanCancelBooking } from "../../src/booking/cancel-guard.ts";
import type { CancelBookingGuardOptions } from "../../src/booking/cancel-guard.ts";
import type { BookingGuardInput } from "../../src/booking/guard-contracts.ts";
import { BookingError } from "../../src/errors.ts";
import type { BookingErrorCode } from "../../src/errors.ts";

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

describe("assertCanCancelBooking (US009, DEC014, ADR-0004)", () => {
  const statuses = ["held", "pending", "confirmed", "cancelled", "rejected", "expired"] as const;
  const times = [
    ["before", "2026-11-16T09:59:59.999Z"],
    ["equal", startsAt],
    ["after", "2026-11-16T10:00:00.001Z"],
  ] as const;
  const policies = [undefined, { allowStarted: false }, { allowStarted: true }] as const;

  for (const status of statuses) {
    for (const [boundary, now] of times) {
      for (const options of policies) {
        it(`${status}, ${boundary}, allowStarted=${String(options?.allowStarted)}`, () => {
          const run = () => assertCanCancelBooking({ booking: { status, startsAt }, now }, options);
          // Independent expectation; do not calculate expected eligibility using canTransition.
          if (status !== "held" && status !== "pending" && status !== "confirmed") {
            expectFailure(run, "INVALID_TRANSITION", "invalid_status_transition", status);
          } else if (boundary !== "before" && options?.allowStarted !== true) {
            expectFailure(run, "INVALID_TRANSITION", "booking_started", startsAt);
          } else {
            expect(run()).toEqual({ allowed: true });
          }
        });
      }
    }
  }

  it.each([null, undefined, false, 42, "booking", [], {}, { booking: null }, { booking: [] }])(
    "rejects malformed input %#",
    (value) => {
      expectFailure(
        () => assertCanCancelBooking(value as unknown as BookingGuardInput),
        "VALIDATION_FAILED",
        "invalid_booking_guard",
      );
    },
  );

  it.each([undefined, null, "CONFIRMED", "", "toString", "__proto__", 42, {}, [], "x".repeat(100)])(
    "rejects invalid status %# even with allowStarted",
    (status) => {
      expectFailure(
        () =>
          assertCanCancelBooking({ ...input, booking: { status, startsAt } } as BookingGuardInput, {
            allowStarted: true,
          }),
        "VALIDATION_FAILED",
        "invalid_booking_status",
      );
    },
  );

  it.each([
    null,
    false,
    42,
    "options",
    [],
    { allowStarted: null },
    { allowStarted: "true" },
    { allowStarted: 1 },
  ])("rejects malformed options %#", (options) => {
    expectFailure(
      () => assertCanCancelBooking(input, options as unknown as CancelBookingGuardOptions),
      "VALIDATION_FAILED",
      "invalid_booking_guard",
    );
  });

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

  for (const field of ["startsAt", "now"] as const) {
    it.each(invalidInstants)(
      `validates ${field} before status/cutoff policy: %#`,
      (value, reason) => {
        const malformed = {
          booking: { status: "cancelled", startsAt: field === "startsAt" ? value : startsAt },
          now: field === "now" ? value : input.now,
        } as unknown as BookingGuardInput;
        expectFailure(
          () => assertCanCancelBooking(malformed, { allowStarted: true }),
          "VALIDATION_FAILED",
          reason,
        );
      },
    );
  }

  it("compares instants with offsets rather than wall-clock labels", () => {
    expect(
      assertCanCancelBooking({
        booking: { status: "confirmed", startsAt: "2026-11-16T15:45:00+05:45" },
        now: new Date("2026-11-16T09:59:59.999Z"),
      }),
    ).toEqual({ allowed: true });
    expectFailure(
      () => assertCanCancelBooking({ ...input, now: "2026-11-16T15:45:00+05:45" }),
      "INVALID_TRANSITION",
      "booking_started",
    );
  });

  it("returns synchronous fresh results without mutating frozen inputs or options", () => {
    const frozen = Object.freeze({ ...input, booking: Object.freeze({ ...input.booking }) });
    const options = Object.freeze({ allowStarted: false });
    const first = assertCanCancelBooking(frozen, options);
    const second = assertCanCancelBooking(frozen, options);
    expectTypeOf(first).toEqualTypeOf<{ allowed: true }>();
    expect(first).toEqual({ allowed: true });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(frozen).toEqual(input);
    expect(options).toEqual({ allowStarted: false });
    expect(assertCanCancelBooking(input, {})).toEqual(first);
  });
});
