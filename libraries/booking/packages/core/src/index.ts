export * from "./types/time.ts";
export * from "./types/entities.ts";
export * from "./lifecycle.ts";
export * from "./errors.ts";
// The service and memory adapter take the shared Stack clock; core itself never reads time.
export type { Clock } from "@makerkit/stack-kit";
export * from "./time/instant.ts";
export * from "./time/local.ts";
export * from "./time/zone.ts";
export * from "./time/interval.ts";
export { expandSchedule } from "./availability/expand-schedule.ts";
export type {
  ScheduleExpansionDefinition,
  ExpandScheduleInput,
  ExpandScheduleOptions,
  ExpandScheduleResult,
} from "./availability/expand-schedule.ts";
export { MAX_BOOKING_DURATION_MINUTES } from "./slots/duration.ts";
export { MAX_BOOKING_WINDOW_DAYS } from "./slots/booking-window.ts";
export { DEFAULT_MAX_EXPANSION_INTERVALS } from "./availability/validate-expansion.ts";
export { generateSlots } from "./slots/generate-slots.ts";
export type {
  SlotBlockedRange,
  SlotBookingRules,
  SlotContextInput,
  GenerateSlotsInput,
  GenerateSlotsOptions,
  GenerateSlotsResult,
} from "./slots/contracts.ts";
export {
  validateBookingRequest,
  validateBookingRequestForStaff,
} from "./slots/validate-booking-request.ts";
export type {
  ValidateBookingRequestInput,
  SlotRejectionCode,
  SlotRejectionReason,
  ValidateBookingRequestResult,
} from "./slots/validate-booking-request.ts";
export { assertCanCancelBooking } from "./booking/cancel-guard.ts";
export type { CancelBookingGuardOptions } from "./booking/cancel-guard.ts";
export type { BookingGuardInput } from "./booking/guard-contracts.ts";
export {
  assertCanRescheduleBooking,
  assertCanRescheduleBookingForStaff,
} from "./booking/reschedule-guard.ts";
export { toLocalParts } from "./presentation/to-local-parts.ts";
export type { ToLocalPartsInput, LocalParts } from "./presentation/to-local-parts.ts";
export { groupSlotsByDay } from "./presentation/group-slots-by-day.ts";
export type {
  GroupSlotsByDayInput,
  GroupSlotsByDayOptions,
  GroupSlotsByDayResult,
} from "./presentation/group-slots-by-day.ts";
export { resolveDateRange } from "./time/resolve-date-range.ts";
export type { ResolveDateRangeInput, ResolveDateRangeResult } from "./time/resolve-date-range.ts";
export { expandRecurrence } from "./time/expand-recurrence.ts";
export type { BookingRecurrence } from "./time/expand-recurrence.ts";
