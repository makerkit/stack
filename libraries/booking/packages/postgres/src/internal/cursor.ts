import { BookingError } from "@makerkit/booking";
import { parseInstant } from "@makerkit/booking/adapter";
import { encodeCursor as encodePosition } from "@makerkit/stack-kit";

/** Collections with stable root-row keyset ordering. */
export type CursorCollection = "resources" | "schedules" | "bookingTypes" | "bookings";
/** Flat, normalized filters; range endpoints use `startsAt` and `endsAt`. */
export type CursorFilters = Record<string, string | boolean | null>;
/** Caller-supplied context; cursors never establish tenant authorization. */
export interface CursorContext {
  collection: CursorCollection;
  tenantId: string;
  filters: CursorFilters;
}
/** ID ordering for configuration, or timestamp/ID ordering for bookings. */
export type CursorAfter = { id: string; startsAt?: never } | { startsAt: string; id: string };

const MAX_CURSOR_LENGTH = 16 * 1024;
const INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function invalid(reason: "invalid_cursor" | "invalid_limit"): never {
  throw new BookingError("VALIDATION_FAILED", "Invalid pagination state.", {
    details: { reason, value: reason === "invalid_cursor" ? "cursor" : "limit" },
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFilterValue(value: unknown): value is string | boolean | null {
  return typeof value === "string" || typeof value === "boolean" || value === null;
}

function instant(value: string): string {
  if (!INSTANT_PATTERN.test(value)) return invalid("invalid_cursor");

  try {
    return parseInstant(value);
  } catch {
    return invalid("invalid_cursor");
  }
}

/** Sorts filter keys and canonicalizes range endpoints before encoding or comparison. */
export function normalizeCursorFilters(filters: CursorFilters): CursorFilters {
  return Object.fromEntries(
    Object.keys(filters)
      .sort()
      .map((key) => {
        const value = filters[key];
        if (!isFilterValue(value)) return invalid("invalid_cursor");

        const isRangeEndpoint = key === "startsAt" || key === "endsAt";
        return [key, typeof value === "string" && isRangeEndpoint ? instant(value) : value];
      }),
  );
}

function afterValue(value: unknown, collection: CursorCollection): CursorAfter {
  if (
    !object(value) ||
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.includes("\u0000") ||
    /[\uD800-\uDFFF]/u.test(value.id)
  ) {
    return invalid("invalid_cursor");
  }
  if (collection === "bookings") {
    if (Object.keys(value).length !== 2 || typeof value.startsAt !== "string") {
      return invalid("invalid_cursor");
    }
    return { startsAt: instant(value.startsAt), id: value.id };
  }
  if (Object.keys(value).length !== 1) return invalid("invalid_cursor");
  return { id: value.id };
}

/** Enforces the required adapter page bound before issuing SQL. */
export function validateLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return invalid("invalid_limit");
  return limit;
}

/** Encodes a versioned UTF-8 JSON payload as canonical, unpadded base64url. */
export function encodeCursor(context: CursorContext, after: CursorAfter): string {
  const encoded = encodePosition({
    v: 1,
    collection: context.collection,
    tenantId: context.tenantId,
    filters: normalizeCursorFilters(context.filters),
    after: afterValue(after, context.collection),
  });
  if (encoded.length > MAX_CURSOR_LENGTH) return invalid("invalid_cursor");
  return encoded;
}

/** Parses canonical base64url-encoded UTF-8 JSON, rejecting any non-round-tripping input. */
function parseCursorPayload(cursor: string): unknown {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !BASE64URL_PATTERN.test(cursor)
  ) {
    return null;
  }

  // Booking accepts longer cursors than Stack Kit and requires canonical trailing bits.
  try {
    const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64);
    if (btoa(binary).replace(/=+$/, "") !== base64) return null;

    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    // Preserve any leading BOM so JSON.parse rejects it, as it did for the original format.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
}

/** Strictly decodes a cursor and verifies its independently supplied query context. */
export function decodeCursor(cursor: string, context: CursorContext): CursorAfter {
  const payload = parseCursorPayload(cursor);

  if (
    !object(payload) ||
    Object.keys(payload).length !== 5 ||
    payload.v !== 1 ||
    payload.collection !== context.collection ||
    payload.tenantId !== context.tenantId ||
    !object(payload.filters)
  ) {
    return invalid("invalid_cursor");
  }

  const filters: CursorFilters = {};
  for (const [key, value] of Object.entries(payload.filters)) {
    if (!isFilterValue(value)) return invalid("invalid_cursor");
    // defineProperty, not assignment: a decoded "__proto__" key must stay an own property.
    Object.defineProperty(filters, key, { value, enumerable: true });
  }

  if (
    JSON.stringify(normalizeCursorFilters(filters)) !==
    JSON.stringify(normalizeCursorFilters(context.filters))
  ) {
    return invalid("invalid_cursor");
  }

  return afterValue(payload.after, context.collection);
}

/** Trims the lookahead root row and emits no cursor for empty or final pages. */
export function finishPage<T>(
  rows: readonly T[],
  limit: number,
  context: CursorContext,
  after: (row: T) => CursorAfter,
): { items: T[]; nextCursor: string | null } {
  validateLimit(limit);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last !== undefined ? encodeCursor(context, after(last)) : null,
  };
}
