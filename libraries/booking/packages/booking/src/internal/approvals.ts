import type { BookingType } from "@makerkit/booking-core";
import type { MetadataSchemas } from "../metadata.ts";
import type { ServiceContext } from "./context.ts";
import { validationError } from "./validation.ts";

export function assertApprovalsSupported<Tx>(context: ServiceContext<Tx, MetadataSchemas>): void {
  if (context.adapter.capabilities.approvals !== true) {
    throw validationError("unsupported_approvals", context.adapter.id);
  }
}

/** New pending bookings need time for a decision, even with zero minimum notice.
 * Both instants are canonical UTC timestamps with millisecond precision. */
export function approvalWindowClosed(
  bookingType: BookingType,
  startsAt: string,
  now: string,
): boolean {
  return bookingType.requiresConfirmation === true && startsAt <= now;
}

export function normalizeApprovalPolicy(value: unknown): Pick<BookingType, "requiresConfirmation"> {
  if (value === undefined) return {};
  if (typeof value !== "boolean") {
    throw validationError("invalid_field", value, ["requiresConfirmation"]);
  }
  return { requiresConfirmation: value };
}
