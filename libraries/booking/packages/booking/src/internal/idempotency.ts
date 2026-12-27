import { BookingError, fromEpochMs } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import type { CommandIdempotency } from "../adapter.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { BeforeHookFailure } from "./booking-hooks.ts";
import { canonicalJsonBytes } from "./canonical-json.ts";
import { bookingClaimId, invalidCommandResult } from "./command-result.ts";
import type { OperationContext, ServiceContext } from "./context.ts";
import { assertIdentifier, validationError } from "./validation.ts";

/** Independent tenant-local mutation key scopes; v1 is implicit in storage. */
export type IdempotencyScope =
  | "blocks.create"
  | "blocks.cancel"
  | "blocks.reschedule"
  | "bookings.create"
  | "bookings.createRecurring"
  | "bookings.hold"
  | "bookings.confirm"
  | "bookings.approve"
  | "bookings.reject"
  | "bookings.cancel"
  | "bookings.reschedule";

/**
 * Hashes an explicit normalized request using v1 canonical JSON and SHA-256 hex.
 * Callers normalize instants, default attendees/metadata to []/{}, retain array
 * order, and omit absent optional fields. Raw validated metadata precedes schema
 * transformation. Explicit resource/duration and expectedVersion remain distinct
 * from omission. Exclude the key, tenant (already scoped), generated IDs/events,
 * clock, resolved configuration and transaction handles. Never spread raw input.
 * The optional version is caller-supplied, never the version loaded from storage.
 */
export async function createIdempotency(
  operation: OperationContext,
  scope: IdempotencyScope,
  key: string | undefined,
  request: JsonObject,
  expectedVersion?: number,
): Promise<CommandIdempotency | null> {
  if (key === undefined) return null;

  assertIdentifier(key, ["idempotencyKey"]);
  if (
    expectedVersion !== undefined &&
    (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
  ) {
    throw validationError("invalid_field", expectedVersion, ["options", "expectedVersion"]);
  }

  const normalized = { ...request };
  if (expectedVersion !== undefined) normalized.expectedVersion = expectedVersion;

  const digest = await globalThis.crypto.subtle.digest("SHA-256", canonicalJsonBytes(normalized));
  const requestHash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return { scope, key, requestHash, expiresAt: fromEpochMs(operation.nowMs + 86_400_000) };
}

/** Reads active claims using adapter time and hydrates current state in the same tenant/transaction. */
export async function replayIdempotency<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  claim: CommandIdempotency | null,
  options?: OperationOptions<Tx>,
): Promise<Booking | null> {
  if (claim === null) return null;

  const record = await context.adapter.read.idempotency.find(
    { tenantId, scope: claim.scope, key: claim.key },
    options,
  );
  if (record === null) return null;

  const bookingId = bookingClaimId(record, claim.scope, claim.key);
  if (record.requestHash !== claim.requestHash) {
    throw new BookingError("IDEMPOTENCY_KEY_REUSED", "Idempotency key was already used");
  }

  const booking = await context.adapter.read.bookings.get({ tenantId, id: bookingId }, options);
  if (booking?.id !== bookingId || booking.tenantId !== tenantId) throw invalidCommandResult();

  return booking;
}

/** Rechecks a twin's committed claim after mutable eligibility or atomic command rejection. */
export async function recheckIdempotency<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  claim: CommandIdempotency | null,
  error: unknown,
  options?: OperationOptions<Tx>,
): Promise<Booking> {
  if (error instanceof BeforeHookFailure || isStateDependentRejection(error)) {
    const replay = await replayIdempotency(context, tenantId, claim, options);
    if (replay !== null) return replay;
  }

  throw error instanceof BeforeHookFailure ? error.reason : error;
}

function isStateDependentRejection(error: unknown): boolean {
  if (!(error instanceof BookingError)) return false;

  switch (error.code) {
    case "NOT_FOUND":
    case "SLOT_UNAVAILABLE":
    case "OUTSIDE_AVAILABILITY":
    case "MIN_NOTICE_VIOLATION":
    case "OUTSIDE_BOOKING_WINDOW":
    case "VERSION_CONFLICT":
    case "INVALID_TRANSITION":
      return true;
    case "VALIDATION_FAILED":
      return (
        typeof error.details?.reason === "string" &&
        [
          "entity_archived",
          "duration_mismatch",
          "resource_mismatch",
          "unsupported_capacity",
          "schedule_required",
          "invalid_assignment_count",
          "schedule_resource_mismatch",
          "approval_hold_unsupported",
        ].includes(error.details.reason)
      );
    default:
      return false;
  }
}
