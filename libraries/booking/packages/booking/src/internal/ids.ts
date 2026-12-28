import { assertIdentifier } from "./validation.ts";
import { BookingError } from "@makerkit/booking-core";

/** Entity prefixes specified by PRD 11 DEC005; child storage IDs are adapter-owned. */
export type IdPrefix = "res" | "sch" | "btyp" | "bk" | "evt" | "blk";

/** Fills UUID random bytes; injectable internally for deterministic tests. */
export type RandomBytes = (bytes: Uint8Array<ArrayBuffer>) => void;

/** Generates a prefixed UUIDv7 using operation time, without a monotonicity guarantee. */
export function generateDefaultId(
  prefix: IdPrefix,
  nowMs: number,
  randomBytes: RandomBytes = (bytes) => crypto.getRandomValues(bytes),
): string {
  // UUIDv7 has an unsigned 48-bit Unix timestamp. Never wrap pre-epoch dates.
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > 0xffffffffffff) {
    throw new BookingError("VALIDATION_FAILED", "Clock is outside the UUIDv7 timestamp range", {
      details: { reason: "invalid_clock", value: String(nowMs).slice(0, 64) },
    });
  }

  const bytes = new Uint8Array(16);
  randomBytes(bytes);

  let timestamp = nowMs;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = timestamp % 256;
    timestamp = Math.floor(timestamp / 256);
  }

  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const uuid = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ];

  return `${prefix}_${uuid.join("-")}`;
}

/** Uses the injected generator when present and rejects invalid output without leaking it. */
export function generateId(
  prefix: IdPrefix,
  nowMs: number,
  generator?: (prefix: string) => string,
): string {
  if (generator === undefined) {
    return generateDefaultId(prefix, nowMs);
  }

  let value: unknown;
  try {
    value = generator(prefix);
  } catch {
    throw invalidGeneratedId("generator_failed");
  }

  if (typeof value !== "string" || value.length === 0) {
    throw invalidGeneratedId(typeof value);
  }

  assertIdentifier(value, ["id"]);

  return value;
}

function invalidGeneratedId(value: string): BookingError {
  return new BookingError("VALIDATION_FAILED", "ID generator must return a non-empty string", {
    details: { reason: "invalid_generated_id", value },
  });
}
