import type { SchedulingPolicy } from "./options.ts";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import type {
  ApproveBookingInput,
  RejectBookingInput,
  BookingHistoryInput,
  BookingsNamespace,
  CancelBookingInput,
  ConfirmBookingInput,
  CreateBookingInput,
  GetBookingInput,
  HoldBookingInput,
  ListBookingsInput,
  RescheduleBookingInput,
} from "./namespaces/bookings.ts";

/** Tenant-scoped booking reads available to hooks. Before hooks see the operation's transaction. */
export interface BookingHookContext<M extends JsonObject = JsonObject> {
  /** Isolated copies of the trusted options supplied to this operation, available in before hooks. */
  readonly policy?: SchedulingPolicy;
  readonly placement?: "scheduled" | "manual";
  readonly allowStarted?: boolean;
  readonly allowEnded?: boolean;
  readonly tenantId: string;
  readonly bookings: {
    get(input: GetBookingInput): ReturnType<BookingsNamespace<never, JsonObject, M>["get"]>;
    list(input: ListBookingsInput): ReturnType<BookingsNamespace<never, JsonObject, M>["list"]>;
    history(
      input: BookingHistoryInput,
    ): ReturnType<BookingsNamespace<never, JsonObject, M>["history"]>;
  };
}

type Hook<Input, Context, Result = void> = (
  input: Input,
  context: Context,
) => Result | Promise<Result>;

/** In-process booking policy and post-commit notifications. */
export interface BookingHooks<
  MIn extends JsonObject = JsonObject,
  MOut extends JsonObject = JsonObject,
> {
  /** Throw to veto. Create and hold hooks may replace metadata, which is then validated. */
  before?: {
    "booking.create"?: Hook<
      CreateBookingInput<MIn>,
      BookingHookContext<MOut>,
      void | { metadata: MIn }
    >;
    "booking.hold"?: Hook<
      HoldBookingInput<MIn>,
      BookingHookContext<MOut>,
      void | { metadata: MIn }
    >;
    "booking.approve"?: Hook<ApproveBookingInput, BookingHookContext<MOut>>;
    "booking.reject"?: Hook<RejectBookingInput, BookingHookContext<MOut>>;
    "booking.confirm"?: Hook<ConfirmBookingInput, BookingHookContext<MOut>>;
    "booking.cancel"?: Hook<CancelBookingInput, BookingHookContext<MOut>>;
    "booking.reschedule"?: Hook<RescheduleBookingInput, BookingHookContext<MOut>>;
  };
  /** Best-effort callbacks. Failures do not affect the committed result. */
  after?: Partial<
    Record<
      | "booking.created"
      | "booking.held"
      | "booking.confirmed"
      | "booking.cancelled"
      | "booking.rescheduled"
      | "booking.expired"
      | "booking.approved"
      | "booking.rejected",
      Hook<Booking<MOut>, BookingHookContext<MOut>>
    >
  >;
}
