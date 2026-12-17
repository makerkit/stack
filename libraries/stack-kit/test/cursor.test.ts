import { describe, expect, test } from "vite-plus/test";
import { decodeCursor, encodeCursor, maxCursorLength } from "../src/index.ts";
import type { JsonObject } from "../src/index.ts";

function encodeRaw(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

describe("cursors", () => {
  test("round-trip JSON objects, including non-ASCII text, as URL-safe strings", () => {
    const position = { createdAt: "2026-12-08T10:00:00.000Z", id: "ünï/+?👍", n: 3, flags: [true] };
    const cursor = encodeCursor(position);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor)).toEqual(position);
  });

  test.each([
    ["non-string", 42],
    ["empty", ""],
    ["non-base64url", "abc+def"],
    ["padded", `${encodeCursor({ a: 1 })}=`],
    ["impossible length", "abcde"],
    ["not JSON", encodeRaw("not json")],
    ["JSON array", encodeRaw("[1,2]")],
    ["JSON scalar", encodeRaw("12")],
    ["JSON null", encodeRaw("null")],
    ["malformed UTF-8", btoa("\xff\xfe").replace(/=+$/, "")],
    ["too long", "a".repeat(maxCursorLength + 1)],
  ])("returns null for a %s cursor", (_label, cursor) => {
    expect(decodeCursor(cursor)).toBeNull();
  });

  test("a guard checks the decoded shape", () => {
    const isPosition = (value: JsonObject): value is { id: string } => typeof value.id === "string";
    expect(decodeCursor(encodeCursor({ id: "a" }), isPosition)).toEqual({ id: "a" });
    expect(decodeCursor(encodeCursor({ id: 1 }), isPosition)).toBeNull();
  });
});
