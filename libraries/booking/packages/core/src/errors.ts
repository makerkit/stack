import { StackError } from "@makerkit/stack-kit";
import type { StackErrorJSON } from "@makerkit/stack-kit";
import type { JsonValue } from "./types/entities.ts";

/** MVP error codes; new codes may be added in minor releases. */
export const ERROR_CODES = [
  "VALIDATION_FAILED",
  "NOT_FOUND",
  "SLOT_UNAVAILABLE",
  "OUTSIDE_AVAILABILITY",
  "MIN_NOTICE_VIOLATION",
  "OUTSIDE_BOOKING_WINDOW",
  "INVALID_TRANSITION",
  "VERSION_CONFLICT",
  "IDEMPOTENCY_KEY_REUSED",
  "CONCURRENCY_RETRY_EXHAUSTED",
  "SCHEMA_OUTDATED",
  "ADAPTER_ERROR",
] as const;

/** GROWABLE: minor releases may add codes; keep a default branch. Codes are never renamed or removed within a major. */
export type BookingErrorCode = (typeof ERROR_CODES)[number];

/** JSON-only error detail values, including nested readonly arrays and objects. */
export type BookingErrorJson = JsonValue;

/** JSON-only error detail object; new detail keys may arrive in minor releases. */
export type BookingErrorDetails = { readonly [key: string]: BookingErrorJson };

/** Reasons the time and interval validators report with `VALIDATION_FAILED`. */
export type TimeValidationReason =
  | "invalid_instant"
  | "missing_offset"
  | "sub_millisecond"
  | "out_of_range"
  | "invalid_date"
  | "invalid_wall_time"
  | "end_only_time"
  | "invalid_time_zone"
  | "offset_time_zone"
  | "empty_interval"
  | "invalid_interval"
  | "nonexistent_local_time";

/**
 * GROWABLE: every `details.reason` that accompanies `VALIDATION_FAILED`. Minor releases may
 * add reasons; keep a default branch when switching on it.
 */
export type ValidationFailedReason =
  | TimeValidationReason
  // Input shape and fields.
  | "invalid_input"
  | "invalid_field"
  | "invalid_text"
  | "invalid_limit"
  | "invalid_cursor"
  | "invalid_weekday"
  | "invalid_local_parts_input"
  | "duplicate_override_date"
  // Pure engine inputs (`@makerkit/booking-core` helpers).
  | "invalid_schedule"
  | "invalid_rule"
  | "invalid_override"
  | "invalid_expansion_limit"
  | "invalid_slot_input"
  | "invalid_slot_limit"
  | "invalid_slot"
  | "invalid_busy_range"
  | "invalid_resource_ids"
  | "invalid_booking_rule"
  | "invalid_booking_guard"
  | "invalid_booking_status"
  | "invalid_grouping_limit"
  | "slots_too_large"
  // Entities and references.
  | "slug_taken"
  | "entity_exists"
  | "entity_archived"
  | "invalid_assignment_count"
  | "resource_required"
  | "resource_mismatch"
  | "schedule_resource_mismatch"
  | "schedule_required"
  | "schedule_in_use"
  | "duration_mismatch"
  | "immutable_capacity"
  // Work budgets.
  | "range_too_large"
  | "candidates_too_large"
  | "expansion_too_large"
  | "busy_ranges_too_large"
  // Metadata.
  | "metadata_too_deep"
  | "invalid_metadata"
  | "metadata_invalid"
  | "metadata_validation_failed"
  // Service configuration and hooks.
  | "invalid_config"
  | "invalid_adapter"
  | "invalid_limits"
  | "invalid_max_range_days"
  | "invalid_metadata_schema"
  | "empty_tenant_id"
  | "invalid_clock"
  | "invalid_generated_id"
  | "invalid_hook"
  | "idempotency_clock_skew"
  // Transactions.
  | "transaction_unsupported"
  | "transaction_mismatch"
  | "invalid_transaction"
  | "after_hook_transaction_unsupported"
  | "recurring_transaction_unsupported"
  // Adapter capabilities.
  | "unsupported_approvals"
  | "unsupported_assignment_strategy"
  | "unsupported_booking_limits"
  | "unsupported_booking_transfer"
  | "unsupported_capacity"
  | "unsupported_holds"
  | "unsupported_recurring_bookings"
  | "approval_hold_unsupported"
  // Adapter configuration.
  | "invalid_schema"
  | "invalid_source"
  | "invalid_cli_arguments"
  | "connection_string_missing";

/** `details` of a `VALIDATION_FAILED` error: a documented reason plus bounded diagnostics. */
export type ValidationFailedDetails = {
  readonly [key: string]: BookingErrorJson;
  /** What was wrong; see {@link ValidationFailedReason}. */
  readonly reason: ValidationFailedReason;
};

/**
 * The `details` shape for each error code. `isBookingError(error, code)` narrows `details`
 * through this map; codes without a dedicated shape carry {@link BookingErrorDetails}.
 */
export interface BookingErrorDetailsByCode {
  VALIDATION_FAILED: ValidationFailedDetails;
  NOT_FOUND: BookingErrorDetails;
  SLOT_UNAVAILABLE: BookingErrorDetails;
  OUTSIDE_AVAILABILITY: BookingErrorDetails;
  MIN_NOTICE_VIOLATION: BookingErrorDetails;
  OUTSIDE_BOOKING_WINDOW: BookingErrorDetails;
  INVALID_TRANSITION: BookingErrorDetails;
  VERSION_CONFLICT: BookingErrorDetails;
  IDEMPOTENCY_KEY_REUSED: BookingErrorDetails;
  CONCURRENCY_RETRY_EXHAUSTED: BookingErrorDetails;
  SCHEMA_OUTDATED: BookingErrorDetails;
  ADAPTER_ERROR: BookingErrorDetails;
}

/** The `details` type for a code, distributing over code unions. */
export type BookingErrorDetailsFor<C extends BookingErrorCode> = C extends BookingErrorCode
  ? BookingErrorDetailsByCode[C]
  : never;

/** Client transport shape, containing JSON-only details and no stack or cause. */
export type BookingErrorJSON<C extends BookingErrorCode = BookingErrorCode> = Omit<
  StackErrorJSON<C, "BookingError">,
  "details"
> & { details: BookingErrorDetailsFor<C> };

/** Options accepted by the {@link BookingError} constructor. */
export interface BookingErrorOptions<C extends BookingErrorCode> {
  /** JSON-safe context, deep-copied at construction; never raw input, secrets or personal data. */
  details?: BookingErrorDetailsFor<C>;
  /** Marks a transient failure the caller may retry unchanged. Defaults to `false`. */
  retryable?: boolean;
  /** Underlying failure, kept for local debugging and never serialized. */
  cause?: unknown;
}

/**
 * Kept from before the shared base existed so that the guard recognizes every loaded copy
 * of this package, including copies built before `StackError`.
 */
const bookingErrorBrand = Symbol.for("@makerkit/booking/BookingError");

/** Domain error with a growable code and a JSON-safe client representation. */
export class BookingError<C extends BookingErrorCode = BookingErrorCode> extends StackError<C> {
  override readonly name = "BookingError";
  declare readonly details: BookingErrorDetailsFor<C>;

  /** Copies details through JSON; unserializable details become `{ unserializable: true }`. */
  constructor(code: C, message: string, options: BookingErrorOptions<C> = {}) {
    super(code, message, options);
    // Policies may omit details, and JSON copying can discard an unserializable reason.
    if (code === "VALIDATION_FAILED" && typeof this.details.reason !== "string") {
      this.details = { ...this.details, reason: "invalid_field" } as BookingErrorDetailsFor<C>;
    }
    Object.defineProperty(this, bookingErrorBrand, { value: true });
  }

  /** Returns client transport fields with a fresh deep copy of details, excluding stack and cause. */
  override toJSON(): BookingErrorJSON<C> {
    return super.toJSON() as BookingErrorJSON<C>;
  }
}

/** Recognizes the shared symbol brand across separately loaded package copies. */
export function isBookingError(value: unknown): value is BookingError;
/** Recognizes the shared brand and narrows the code and its `details` shape. */
export function isBookingError<const C extends BookingErrorCode>(
  value: unknown,
  code: C,
): value is BookingError<C>;
export function isBookingError(value: unknown, code?: BookingErrorCode): value is BookingError {
  return (
    typeof value === "object" &&
    value !== null &&
    bookingErrorBrand in value &&
    value[bookingErrorBrand] === true &&
    (code === undefined || ("code" in value && value.code === code)) &&
    // Older copies may brand a validation error without the typed reason.
    (code !== "VALIDATION_FAILED" ||
      ("details" in value &&
        typeof value.details === "object" &&
        value.details !== null &&
        "reason" in value.details &&
        typeof value.details.reason === "string"))
  );
}
