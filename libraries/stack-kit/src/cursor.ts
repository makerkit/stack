import type { JsonObject } from "./errors.ts";

/** The longest cursor string {@link decodeCursor} accepts. */
export const maxCursorLength = 4096;

const base64Url = /^[A-Za-z0-9_-]+$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const utf8Encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/**
 * Encodes a pagination position as an opaque, URL-safe string (unpadded base64url JSON).
 * Cursors are not signed or encrypted: put only values the caller may see in them, and
 * re-check authorization when a cursor comes back.
 */
export function encodeCursor(position: JsonObject): string {
  return toBase64Url(utf8Encoder.encode(JSON.stringify(position)));
}

/**
 * Decodes a cursor made by {@link encodeCursor}. Returns `null` for anything else: a
 * non-string, an over-long or non-base64url string, malformed UTF-8 or JSON, or JSON that
 * is not an object. Map `null` to the library's `INVALID_INPUT` error.
 */
export function decodeCursor(cursor: unknown): JsonObject | null;
/**
 * Decodes a cursor and checks its shape with `isPosition`, returning `null` when the
 * guard rejects it.
 */
export function decodeCursor<Position extends JsonObject>(
  cursor: unknown,
  isPosition: (position: JsonObject) => position is Position,
): Position | null;
export function decodeCursor(
  cursor: unknown,
  isPosition?: (position: JsonObject) => boolean,
): JsonObject | null {
  if (typeof cursor !== "string" || cursor.length > maxCursorLength) return null;
  // A base64 length of 1 mod 4 cannot come from whole bytes.
  if (!base64Url.test(cursor) || cursor.length % 4 === 1) return null;

  let position: unknown;
  try {
    position = JSON.parse(utf8Decoder.decode(fromBase64Url(cursor)));
  } catch {
    return null;
  }

  if (typeof position !== "object" || position === null || Array.isArray(position)) return null;
  if (isPosition && !isPosition(position as JsonObject)) return null;
  return position as JsonObject;
}
