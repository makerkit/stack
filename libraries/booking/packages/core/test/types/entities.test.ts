import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { BOOKING_EVENT_TYPES } from "../../src/index.ts";
import type {
  Allocation,
  Assignment,
  Attendee,
  Booking,
  BookingCancellation,
  BookingEvent,
  BookingEventType,
  BookingType,
  BookingWindow,
  DateOverride,
  JsonObject,
  JsonValue,
  Page,
  Resource,
  RollingBookingWindow,
  Schedule,
  Slot,
  Weekday,
  WeeklyRule,
} from "../../src/index.ts";

// Distribute over unions and stop revisiting recursive JSON objects or arrays.
type HasForbidden<T, Seen = never> = true extends (
  T extends Date | { [Symbol.toStringTag]: `Temporal.${string}` }
    ? true
    : T extends Seen
      ? false
      : T extends readonly (infer Item)[]
        ? HasForbidden<Item, Seen | T>
        : T extends object
          ? { [K in keyof T]-?: HasForbidden<T[K], Seen | T> }[keyof T]
          : false
)
  ? true
  : false;

type RequiredKeys<T> = {
  [K in keyof T]-?: Pick<T, never> extends Pick<T, K> ? never : K;
}[keyof T];

describe("entity output types", () => {
  it("EC005: excludes Date and Temporal recursively from every output", () => {
    expectTypeOf<HasForbidden<JsonValue>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<JsonObject>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Resource>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Weekday>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<WeeklyRule>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<DateOverride>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Schedule>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<RollingBookingWindow>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<BookingWindow>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Assignment>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<BookingType>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Allocation>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Attendee>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<BookingCancellation>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Booking>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<typeof BOOKING_EVENT_TYPES>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<BookingEventType>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<BookingEvent>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Slot>>().toEqualTypeOf<false>();
    expectTypeOf<HasForbidden<Page<Booking>>>().toEqualTypeOf<false>();

    expectTypeOf<HasForbidden<{ a: { b: Date[] } }>>().toEqualTypeOf<true>();
    expectTypeOf<
      HasForbidden<{ a: readonly { [Symbol.toStringTag]: "Temporal.Instant" }[] }>
    >().toEqualTypeOf<true>();
    expectTypeOf<HasForbidden<{ a: string | Date | null }>>().toEqualTypeOf<true>();
    expectTypeOf<HasForbidden<{ a?: Date }>>().toEqualTypeOf<true>();
    expectTypeOf<HasForbidden<Page<{ a: Date }>>>().toEqualTypeOf<true>();
  });

  it("ADR-0018: preserves exactly the required fields that also support stays", () => {
    expectTypeOf<RequiredKeys<Booking>>().toEqualTypeOf<
      | "id"
      | "tenantId"
      | "bookingTypeId"
      | "status"
      | "startsAt"
      | "endsAt"
      | "allocations"
      | "attendees"
      | "metadata"
      | "version"
      | "cancellation"
      | "createdAt"
      | "updatedAt"
    >();
  });

  it("preserves metadata generics and nullable shared schedule ownership", () => {
    expectTypeOf<Booking<{ dealId: string }>["metadata"]["dealId"]>().toEqualTypeOf<string>();
    expectTypeOf<Schedule["resourceId"]>().toEqualTypeOf<string | null>();

    // @ts-expect-error Metadata must remain JSON-only, including nested values.
    type InvalidMetadata = Booking<{ created: Date }>;
    expectTypeOf<InvalidMetadata["metadata"]["created"]>().toEqualTypeOf<Date>();
  });

  it("EC010: allows a complete event switch with a default for future types", () => {
    function label(type: BookingEventType): string {
      switch (type) {
        case "created":
          return "Created";
        case "rescheduled":
          return "Rescheduled";
        case "cancelled":
          return "Cancelled";
        default:
          return "Unknown event";
      }
    }

    expectTypeOf(label).parameter(0).toEqualTypeOf<BookingEventType>();
    expect(BOOKING_EVENT_TYPES.map(label)).toEqual([
      "Created",
      "Rescheduled",
      "Cancelled",
      "Unknown event",
      "Unknown event",
      "Unknown event",
      "Unknown event",
    ]);
  });

  it("exports the current booking event types", () => {
    expect(BOOKING_EVENT_TYPES).toEqual([
      "created",
      "rescheduled",
      "cancelled",
      "confirmed",
      "expired",
      "approved",
      "rejected",
    ]);
  });
});
