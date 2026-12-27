// Consumer API. Engine internals (slot generation, schedule expansion, request validation,
// lifecycle guards and their limits) stay in `@makerkit/booking-core`; adapter helpers are
// in `@makerkit/booking/adapter`.
export {
  BOOKING_EVENT_TYPES,
  BOOKING_STATUSES,
  BookingError,
  ERROR_CODES,
  isBookingError,
  isBookingStatus,
} from "@makerkit/booking-core";
export type {
  Allocation,
  Assignment,
  Attendee,
  Booking,
  BookingCancellation,
  BookingErrorCode,
  BookingErrorDetails,
  BookingErrorDetailsByCode,
  BookingErrorDetailsFor,
  BookingErrorJSON,
  BookingErrorJson,
  BookingErrorOptions,
  BookingEvent,
  BookingEventType,
  BookingRecurrence,
  BookingStatus,
  BookingType,
  BookingWindow,
  Clock,
  DateOverride,
  Instant,
  InstantInput,
  Interval,
  JsonObject,
  JsonValue,
  Page,
  PlainDateString,
  Resource,
  RollingBookingWindow,
  Schedule,
  Slot,
  TimeValidationReason,
  TimeZone,
  ValidationFailedDetails,
  ValidationFailedReason,
  WallTime,
  WallTimeInterval,
  Weekday,
  WeeklyRule,
} from "@makerkit/booking-core";
export { createBooking } from "./create-booking.ts";
export type { BookingHooks, BookingHookContext } from "./hooks.ts";
export type {
  AnyBookingClient,
  BookingClient,
  BookingConfig,
  BookingService,
} from "./create-booking.ts";
export type {
  OperationOptions,
  MutationOptions,
  ExternalBusyOptions,
  SchedulingPolicy,
  ScheduleInput,
  PlacementOptions,
  StartedBookingOptions,
} from "./options.ts";
export type { MetadataSchemas, BookingMetadataInput, BookingMetadataOutput } from "./metadata.ts";
export type {
  ResourcesNamespace,
  CreateResourceInput,
  GetResourceInput,
  UpdateResourceInput,
  ArchiveResourceInput,
  ListResourcesInput,
} from "./namespaces/resources.ts";
export type {
  SchedulesNamespace,
  CreateScheduleInput,
  GetScheduleInput,
  UpdateScheduleInput,
  DeleteScheduleInput,
  SetScheduleOverridesInput,
  RemoveScheduleOverridesInput,
  ListSchedulesInput,
} from "./namespaces/schedules.ts";
export type {
  BookingTypesNamespace,
  AssignmentInput,
  CreateBookingTypeInput,
  GetBookingTypeInput,
  UpdateBookingTypeInput,
  ArchiveBookingTypeInput,
  ListBookingTypesInput,
} from "./namespaces/booking-types.ts";
export type {
  AvailabilitySlot,
  AvailabilityDraft,
  AvailabilityNamespace,
  InstantRangeInput,
  LocalDateRangeInput,
  ListAvailabilityInput,
  ListRescheduleAvailabilityInput,
  CheckAvailabilityInput,
} from "./namespaces/availability.ts";
export type {
  BookingsNamespace,
  AttendeeInput,
  CreateBookingInput,
  CreateRecurringBookingInput,
  HoldBookingInput,
  ConfirmBookingInput,
  ApproveBookingInput,
  RejectBookingInput,
  RecurringBookingResult,
  GetBookingInput,
  ListBookingsInput,
  CancelBookingInput,
  RescheduleBookingInput,
  BookingHistoryInput,
} from "./namespaces/bookings.ts";
export type {
  MaintenanceNamespace,
  ExpireHoldsInput,
  PurgeExpiredIdempotencyKeysInput,
} from "./namespaces/maintenance.ts";

export type {
  ResourceBlock,
  BlockInterval,
  BlocksNamespace,
  StaffBlocksNamespace,
  CreateBlockInput,
  CancelBlockInput,
  RescheduleBlockInput,
  ListBlocksInput,
} from "./namespaces/blocks.ts";
