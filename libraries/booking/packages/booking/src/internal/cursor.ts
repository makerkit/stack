import { BookingError, parseInstant } from "@makerkit/booking-core";
export type Filters = Record<string, string | boolean | null>;
export type Collection = "resources" | "schedules" | "bookingTypes" | "bookings" | "blocks";
export type Position = { id: string; startsAt?: string };

export function invalid(reason: "invalid_cursor" | "invalid_limit"): never {
  throw new BookingError("VALIDATION_FAILED", "Invalid pagination state.", {
    details: { reason, value: reason === "invalid_cursor" ? "cursor" : "limit" },
  });
}

const INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function cursorInstant(value: string): string {
  if (!INSTANT_PATTERN.test(value)) return invalid("invalid_cursor");
  return parseInstant(value);
}

export function normalizeFilters(filters: Filters): Filters {
  const entries: [string, string | boolean | null][] = [];

  for (const name of Object.keys(filters).sort()) {
    let value = filters[name];

    if (typeof value !== "string" && typeof value !== "boolean" && value !== null) {
      return invalid("invalid_cursor");
    }

    if ((name === "startsAt" || name === "endsAt") && typeof value === "string") {
      value = cursorInstant(value);
    }

    entries.push([name, value]);
  }

  return Object.fromEntries(entries);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeBinary(binary: string): string {
  const cursor = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  if (cursor.length > 16384) return invalid("invalid_cursor");
  return cursor;
}

export function encode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  return encodeBinary(binary);
}

export function decode(
  cursor: string,
  context: { collection: Collection; tenantId: string; filters: Filters },
): Position {
  try {
    if (typeof cursor !== "string" || cursor.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(cursor))
      return invalid("invalid_cursor");
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const payload: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
    if (encodeBinary(binary) !== cursor || !object(payload)) return invalid("invalid_cursor");
    if (
      Object.keys(payload).length !== 5 ||
      payload.v !== 1 ||
      payload.collection !== context.collection ||
      payload.tenantId !== context.tenantId ||
      !object(payload.filters)
    )
      return invalid("invalid_cursor");
    if (
      JSON.stringify(normalizeFilters(payload.filters as Filters)) !==
      JSON.stringify(context.filters)
    )
      return invalid("invalid_cursor");

    const after = payload.after;
    if (
      !object(after) ||
      typeof after.id !== "string" ||
      after.id.length === 0 ||
      after.id.includes("\u0000") ||
      /[\uD800-\uDFFF]/u.test(after.id)
    )
      return invalid("invalid_cursor");

    if (context.collection === "bookings" || context.collection === "blocks") {
      if (Object.keys(after).length !== 2 || typeof after.startsAt !== "string")
        return invalid("invalid_cursor");
      return { id: after.id, startsAt: cursorInstant(after.startsAt) };
    }

    if (Object.keys(after).length !== 1) return invalid("invalid_cursor");
    return { id: after.id };
  } catch {
    return invalid("invalid_cursor");
  }
}
