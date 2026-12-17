import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import {
  BOOKING_STATUSES,
  canTransition,
  isBlockingStatus,
  isBookingStatus,
} from "../src/lifecycle.ts";
import type { BookingStatus } from "../src/lifecycle.ts";

const statuses = ["held", "pending", "confirmed", "cancelled", "rejected", "expired"] as const;

// Columns and rows both follow `statuses`; this expectation is independent of the implementation.
const expectedTransitions = {
  held: [false, false, true, true, false, true],
  pending: [false, false, true, true, true, false],
  confirmed: [false, false, false, true, false, false],
  cancelled: [false, false, false, false, false, false],
  rejected: [false, false, false, false, false, false],
  expired: [false, false, false, false, false, false],
} as const;

const garbage: unknown[] = [
  "CONFIRMED",
  "",
  undefined,
  42,
  null,
  true,
  {},
  [],
  Symbol("confirmed"),
  "toString",
  "__proto__",
  {
    toString: () => {
      throw new Error("Must not coerce unknown values");
    },
  },
];

describe("booking lifecycle (ADR-0004)", () => {
  it("exports exactly the six statuses as a readonly tuple and a closed union", () => {
    expect(BOOKING_STATUSES).toEqual(statuses);
    expectTypeOf(BOOKING_STATUSES).toEqualTypeOf<typeof statuses>();
    expectTypeOf<BookingStatus>().toEqualTypeOf<
      "held" | "pending" | "confirmed" | "cancelled" | "rejected" | "expired"
    >();
  });

  describe("canTransition (EC004)", () => {
    for (const from of statuses) {
      for (const [column, to] of statuses.entries()) {
        it(`${from} → ${to}`, () => {
          expect(canTransition(from, to)).toBe(expectedTransitions[from][column]);
        });
      }
    }

    it.each(garbage)("returns false for garbage input %# without throwing", (value) => {
      const status = value as BookingStatus;
      for (const valid of statuses) {
        expect(canTransition(status, valid)).toBe(false);
        expect(canTransition(valid, status)).toBe(false);
      }
      expect(canTransition(status, status)).toBe(false);
    });
  });

  describe("isBlockingStatus", () => {
    it.each([
      ["held", true],
      ["pending", true],
      ["confirmed", true],
      ["cancelled", false],
      ["rejected", false],
      ["expired", false],
    ] as const)("%s blocks time: %s", (status, expected) => {
      expect(isBlockingStatus(status)).toBe(expected);
    });

    it.each(garbage)("returns false for garbage input %# without throwing", (value) => {
      expect(isBlockingStatus(value as BookingStatus)).toBe(false);
    });
  });

  describe("isBookingStatus", () => {
    it.each(statuses)("recognizes %s", (value) => {
      expect(isBookingStatus(value)).toBe(true);
    });

    it.each(garbage)("rejects garbage input %# without throwing", (value) => {
      expect(isBookingStatus(value)).toBe(false);
    });

    it("narrows unknown values to BookingStatus", () => {
      const value: unknown = "confirmed";
      if (isBookingStatus(value)) {
        expectTypeOf(value).toEqualTypeOf<BookingStatus>();
      } else {
        expect.unreachable("confirmed is a booking status");
      }
    });
  });
});
