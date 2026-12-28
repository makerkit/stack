import type { BlockQuery } from "@makerkit/booking/adapter";
import { BookingError, isBookingStatus } from "@makerkit/booking";
import type { ValidationFailedReason } from "@makerkit/booking";
import { fromEpochMs, parseInstant } from "@makerkit/booking/adapter";

function invalid(reason: ValidationFailedReason, path: string): never {
  throw new BookingError("VALIDATION_FAILED", "Invalid read input.", {
    details: { reason, value: path },
  });
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("invalid_input", path);
  }

  return value as Record<string, unknown>;
}

function text(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string") invalid("invalid_input", path);

  // PostgreSQL text cannot represent NUL or unpaired UTF-16 surrogates.
  if (value.includes("\u0000") || /[\uD800-\uDFFF]/u.test(value)) invalid("invalid_text", path);
  if (value.length === 0) invalid("invalid_input", path);
}

function instant(value: unknown, path: string): string {
  text(value, path);

  try {
    return parseInstant(value);
  } catch {
    return invalid("invalid_instant", path);
  }
}

function epoch(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    invalid("invalid_instant", path);
  }

  try {
    fromEpochMs(value);
  } catch {
    invalid("invalid_instant", path);
  }

  return value;
}

function validateRange(value: unknown, numeric: boolean): void {
  const input = record(value, "range");

  if (numeric) {
    const start = epoch(input.startMs, "range.startMs");
    const end = epoch(input.endMs, "range.endMs");

    if (start >= end) invalid("invalid_interval", "range");
    return;
  }

  const start = instant(input.startsAt, "range.startsAt");
  const end = instant(input.endsAt, "range.endsAt");

  if (start >= end) invalid("invalid_interval", "range");
}

function validateList(input: Record<string, unknown>): void {
  for (const field of ["kind", "resourceId", "bookingTypeId", "status", "cursor"] as const) {
    if (input[field] !== undefined) text(input[field], field);
  }

  if (input.shared !== undefined && typeof input.shared !== "boolean") {
    invalid("invalid_input", "shared");
  }

  if (input.status !== undefined && !isBookingStatus(input.status)) {
    invalid("invalid_input", "status");
  }

  if (input.range !== undefined) validateRange(input.range, false);
}

function validateBlocking(input: Record<string, unknown>): void {
  if (!Array.isArray(input.resourceIds)) invalid("invalid_input", "resourceIds");

  for (let index = 0; index < input.resourceIds.length; index++) {
    text(input.resourceIds[index], `resourceIds[${index}]`);
  }

  if (
    input.maxPerResource !== undefined &&
    (typeof input.maxPerResource !== "number" ||
      !Number.isSafeInteger(input.maxPerResource) ||
      input.maxPerResource < 1)
  ) {
    invalid("invalid_limit", "maxPerResource");
  }
  validateRange(input.range, true);
}

/** Validate private projections and normalize offsets before comparing or binding a query. */
export function normalizeBlockQuery(input: BlockQuery): BlockQuery {
  record(input, "input");
  text(input.tenantId, "tenantId");
  if (!Array.isArray(input.resourceIds)) invalid("invalid_input", "resourceIds");
  for (const id of input.resourceIds) text(id, "resourceIds");
  if (typeof input.includeReason !== "boolean") invalid("invalid_input", "includeReason");
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) invalid("invalid_limit", "limit");
  const range = record(input.range, "range");
  const startsAt = instant(range.startsAt, "range.startsAt");
  const endsAt = instant(range.endsAt, "range.endsAt");
  if (startsAt >= endsAt) invalid("invalid_interval", "range");
  const normalized = { ...input, range: { startsAt, endsAt } };
  if (input.after !== undefined) {
    const after = record(input.after, "after");
    text(after.id, "after.id");
    normalized.after = { id: after.id, startsAt: instant(after.startsAt, "after.startsAt") };
  }
  return normalized;
}

type ReadMethod =
  | "get"
  | "list"
  | "events"
  | "find"
  | "findBlocking"
  | "countForLimits"
  | "listSeries"
  | "listDueHolds";

/** Validates caller shapes and all supported string fields before compiling SQL. */
export function validateReadInput(value: unknown, method: ReadMethod): void {
  const input = record(value, "input");
  text(input.tenantId, "tenantId");

  if (method === "get") text(input.id, "id");
  if (
    method === "listDueHolds" &&
    (typeof input.limit !== "number" ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100)
  ) {
    throw new BookingError(
      "VALIDATION_FAILED",
      "Due hold limit must be an integer from 1 to 100.",
      {
        details: { reason: "invalid_limit", value: "limit" },
      },
    );
  }
  if (method === "listSeries") text(input.seriesId, "seriesId");
  if (method === "events") text(input.bookingId, "bookingId");
  if (method === "find") {
    text(input.scope, "scope");
    text(input.key, "key");
  }

  if (method === "list") validateList(input);
  if (method === "findBlocking") validateBlocking(input);
  if (method === "countForLimits") {
    text(input.bookingTypeId, "bookingTypeId");
    if (input.excludeBookingId !== undefined) text(input.excludeBookingId, "excludeBookingId");
    if (!Array.isArray(input.periods) || input.periods.length > 512)
      invalid("invalid_input", "periods");
    for (const period of input.periods) validateRange(period, true);
  }
}
