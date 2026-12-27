import type { IdempotencyRecord } from "../adapter.ts";
import { BookingError } from "@makerkit/booking-core";
import { snapshotInput, validationError } from "./validation.ts";

/** Builds the common sanitized diagnostic for malformed configuration command outcomes. */
export function invalidCommandResult(): BookingError {
  return new BookingError("ADAPTER_ERROR", "Invalid command result", {
    details: { reason: "command_result_invalid", value: "command_result" },
  });
}

/** Consume only a booking claim matching the operation and key that were requested. */
export function bookingClaimId(record: IdempotencyRecord, scope: string, key: string): string {
  if (
    record?.scope !== scope ||
    record.key !== key ||
    record.blockId !== undefined ||
    typeof record.bookingId !== "string" ||
    record.bookingId.length === 0
  )
    throw invalidCommandResult();
  return record.bookingId;
}

/**
 * Maps a configuration write's `conflict` outcome to the caller's refusal. Storage returns it
 * when the write would leave an active schedule-less assignment without a default schedule:
 * a resource clearing a default that one uses, or a booking type relying on a missing one.
 */
export function assertNoConfigurationConflict(result: unknown, refusal: () => BookingError): void {
  if (isConfigurationConflict(result)) throw refusal();
}

/** Whether a configuration write returned `conflict`; see assertNoConfigurationConflict. */
export function isConfigurationConflict(result: unknown): boolean {
  let outcome: Record<string, unknown>;
  try {
    outcome = snapshotInput(result) as Record<string, unknown>;
  } catch {
    throw invalidCommandResult();
  }

  return outcome.ok === false && outcome.reason === "conflict";
}

/** Checks configuration writes and maps their documented failures at one boundary. */
export function assertCommandSucceeded(result: unknown, creationId?: string): void {
  let outcome: Record<string, unknown>;
  try {
    outcome = snapshotInput(result) as Record<string, unknown>;
  } catch {
    throw invalidCommandResult();
  }

  if (outcome.ok === false) {
    if (outcome.reason === "version_mismatch") {
      if (creationId !== undefined) {
        throw validationError("entity_exists", creationId, ["id"]);
      }

      throw new BookingError("VERSION_CONFLICT", "Entity changed concurrently");
    }

    if (outcome.reason === "not_found") {
      throw new BookingError("NOT_FOUND", "Entity or reference not found");
    }

    if (outcome.reason === "slug_taken") {
      throw validationError("slug_taken", undefined, ["slug"]);
    }

    throw invalidCommandResult();
  }

  if (
    outcome.ok !== true ||
    outcome.replayed !== false ||
    outcome.bookingId !== null ||
    outcome.affected !== 1
  ) {
    throw invalidCommandResult();
  }
}

export function bookingLimitError(startsAt: string): BookingError {
  return new BookingError("SLOT_UNAVAILABLE", "Booking limit reached", {
    details: { reason: "booking_limit_reached", value: startsAt },
  });
}

/** Maps booking mutation outcomes and returns the authoritative ID for same-scope hydration. */
export function bookingIdFromCommandResult(result: unknown, startsAt?: string): string {
  return bookingMutationResult(result, startsAt).id;
}

export function bookingMutationResult(
  result: unknown,
  startsAt?: string,
  originalStartsAt?: string,
): { id: string; replayed: boolean } {
  let outcome: Record<string, unknown>;
  try {
    outcome = snapshotInput(result) as Record<string, unknown>;
  } catch {
    throw invalidCommandResult();
  }

  if (outcome.ok === false) {
    switch (outcome.reason) {
      case "booking_started":
        throw new BookingError("INVALID_TRANSITION", "Booking has already started", {
          details: {
            reason: "booking_started",
            value: originalStartsAt ?? startsAt ?? "undefined",
          },
        });
      case "min_notice":
        throw new BookingError("MIN_NOTICE_VIOLATION", "Minimum notice is no longer met", {
          details: { reason: "min_notice", value: startsAt ?? "undefined" },
        });
      case "approval_policy_changed":
        throw new BookingError("VERSION_CONFLICT", "Booking approval policy changed concurrently", {
          details: { reason: outcome.reason, value: startsAt ?? "undefined" },
        });
      case "approval_hold_unsupported":
        throw validationError(outcome.reason, startsAt, ["bookingTypeId"]);
      case "approval_invalid_state":
      case "approval_expired":
        throw new BookingError("INVALID_TRANSITION", "Booking approval decision is unavailable", {
          details: { reason: outcome.reason, value: startsAt ?? "undefined" },
        });
      case "hold_expired":
      case "hold_invalid_state":
      case "hold_not_due":
        throw new BookingError("INVALID_TRANSITION", "Hold transition is unavailable", {
          details: { reason: outcome.reason, value: startsAt ?? "undefined" },
        });
      case "booking_limit_reached":
        throw bookingLimitError(startsAt ?? "undefined");
      case "conflict":
        throw new BookingError("SLOT_UNAVAILABLE", "Slot is no longer available", {
          details: { reason: "blocked_range_overlap", value: startsAt ?? "undefined" },
        });
      case "idempotency_clock_skew":
        throw validationError("idempotency_clock_skew", undefined);
      case "version_mismatch":
        throw new BookingError("VERSION_CONFLICT", "Booking changed concurrently");
      case "idempotency_mismatch":
        throw new BookingError("IDEMPOTENCY_KEY_REUSED", "Idempotency key was already used");
      case "not_found":
        throw new BookingError("NOT_FOUND", "Booking or reference not found");
      default:
        throw invalidCommandResult();
    }
  }

  if (
    outcome.ok !== true ||
    typeof outcome.replayed !== "boolean" ||
    typeof outcome.bookingId !== "string" ||
    outcome.bookingId.length === 0 ||
    new TextEncoder().encode(outcome.bookingId).length > 255 ||
    !Number.isSafeInteger(outcome.affected) ||
    (outcome.replayed ? outcome.affected !== 0 : outcome.affected !== 1)
  ) {
    throw invalidCommandResult();
  }

  return { id: outcome.bookingId, replayed: outcome.replayed };
}
