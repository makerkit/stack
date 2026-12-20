import type { StandardSchemaV1 } from "@standard-schema/spec";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_PAYLOAD_BOUNDS as BOUNDS, isRefusal } from "../src/index.ts";
import { anything, arrayOf, asyncSchema, strictObject, strippingObject } from "./schemas.ts";
import { bytes, setup } from "./support.ts";

const json = (value: unknown) => bytes(JSON.stringify(value));

function parse(raw: Uint8Array, schema: StandardSchemaV1<unknown, unknown> = anything) {
  return setup().guard.parse(raw, schema, BOUNDS);
}

function nested(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level++) {
    value = [value];
  }
  return value;
}

describe("parse bounds (accepted at the limit, refused one past it)", () => {
  it("limits characters per string, counting code points", () => {
    expect(parse(json({ a: "x".repeat(4_000) }))).toEqual({
      a: "x".repeat(4_000),
    });
    expect(isRefusal(parse(json({ a: "x".repeat(4_001) })))).toBe(true);
    // 4,000 emoji are 8,000 UTF-16 units but 4,000 characters
    expect(isRefusal(parse(json(["😀".repeat(4_000)])))).toBe(false);
  });

  it("limits object keys, and the length of a key", () => {
    const keys = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

    expect(isRefusal(parse(json(keys(64))))).toBe(false);
    expect(isRefusal(parse(json(keys(65))))).toBe(true);
    expect(isRefusal(parse(json({ ["k".repeat(4_001)]: 1 })))).toBe(true);
  });

  it("limits nesting depth", () => {
    expect(isRefusal(parse(json(nested(6))))).toBe(false);
    expect(isRefusal(parse(json(nested(7))))).toBe(true);
  });

  it("limits array items", () => {
    expect(isRefusal(parse(json(Array.from({ length: 256 }, () => 0))))).toBe(false);
    expect(isRefusal(parse(json(Array.from({ length: 257 }, () => 0))))).toBe(true);
  });

  it("limits total bytes", () => {
    const value = Array.from({ length: 10 }, () => "x".repeat(3_000));
    const text = JSON.stringify(value);
    const exact = bytes(text + " ".repeat(BOUNDS.maxBytes - text.length));
    const over = bytes(text + " ".repeat(BOUNDS.maxBytes - text.length + 1));

    expect(exact.byteLength).toBe(32 * 1024);
    expect(parse(exact)).toEqual(value);
    const refused = parse(over);
    expect(isRefusal(refused) && refused.kind).toBe("too_large");
  });
});

describe("parse decoding and schema", () => {
  const answer = strippingObject(["question", "choice"]);

  it("returns the validated value", () => {
    expect(parse(json({ question: "q1", choice: "yes" }), answer)).toEqual({
      question: "q1",
      choice: "yes",
    });
  });

  it("refuses unknown keys even when the schema would strip them", () => {
    const top = json({ question: "q1", choice: "yes", extra: 1 });
    const inArray = json([{ question: "q1", choice: "yes", extra: 1 }]);

    expect(isRefusal(parse(top, answer))).toBe(true);
    expect(isRefusal(parse(top, strictObject(["question", "choice"])))).toBe(true);
    expect(isRefusal(parse(inArray, arrayOf(answer)))).toBe(true);
  });

  it("refuses, rather than throws, when a schema throws or misbehaves", () => {
    const throwing = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: () => {
          throw new Error("schema bug");
        },
      },
    } as const;
    const empty = {
      "~standard": { version: 1, vendor: "test", validate: () => undefined },
    } as never;

    expect(isRefusal(parse(json({ a: 1 }), throwing as never))).toBe(true);
    expect(isRefusal(parse(json({ a: 1 }), empty))).toBe(true);
  });

  it("refuses a value the schema rejects", () => {
    expect(isRefusal(parse(json({ question: "q1", choice: 3 }), answer))).toBe(true);
  });

  it("refuses invalid UTF-8 rather than replacing it", () => {
    const raw = new Uint8Array([0x22, 0xff, 0x22]); // "\xff"
    expect(isRefusal(parse(raw))).toBe(true);
  });

  it("refuses malformed JSON", () => {
    expect(isRefusal(parse(bytes('{"a":')))).toBe(true);
  });

  it("refuses an async schema instead of returning a promise", () => {
    expect(isRefusal(parse(json("x"), asyncSchema))).toBe(true);
  });
});
