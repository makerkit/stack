import type { StandardSchemaV1 } from "@standard-schema/spec";

export interface PayloadBounds {
  /** Characters (code points) in any string, object keys included. */
  readonly maxStringLength: number;
  /** Keys in any one object. */
  readonly maxKeys: number;
  /** Nested objects and arrays: `{}` is depth 1, `{"a":[]}` depth 2. */
  readonly maxDepth: number;
  /** Items in any one array. */
  readonly maxArrayItems: number;
  /** UTF-8 bytes of the whole body. */
  readonly maxBytes: number;
}

export const DEFAULT_PAYLOAD_BOUNDS: PayloadBounds = Object.freeze({
  maxStringLength: 4_000,
  maxKeys: 64,
  maxDepth: 6,
  maxArrayItems: 256,
  maxBytes: 32 * 1024,
});

export type PayloadFailure =
  | "payload_too_large"
  | "invalid_utf8"
  | "invalid_json"
  | "string_too_long"
  | "too_many_keys"
  | "too_deep"
  | "too_many_items"
  | "schema_rejected"
  // the schema threw or broke the Standard Schema contract: a wiring bug
  | "schema_faulted"
  | "unknown_key"
  | "async_schema";

export type ParsedPayload<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: PayloadFailure };

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Strict UTF-8, JSON, structural bounds, then the schema. Bounds run before
 * the schema so a validator never walks an oversized or deep value.
 */
export function parsePayload<T>(
  raw: Uint8Array,
  schema: StandardSchemaV1<unknown, T>,
  bounds: PayloadBounds,
): ParsedPayload<T> {
  if (raw.byteLength > bounds.maxBytes) {
    return { ok: false, reason: "payload_too_large" };
  }

  let text: string;
  try {
    text = utf8.decode(raw);
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }

  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  const outOfBounds = checkBounds(input, bounds);
  if (outOfBounds) {
    return { ok: false, reason: outOfBounds };
  }

  let result: unknown;
  try {
    result = schema["~standard"].validate(input);
  } catch {
    return { ok: false, reason: "schema_faulted" };
  }
  if (typeof result !== "object" || result === null) {
    return { ok: false, reason: "schema_faulted" };
  }
  if ("then" in result) {
    // parse is synchronous by contract; an async schema is a wiring mistake.
    // Settle it so its rejection is never unhandled.
    Promise.resolve(result).catch(() => undefined);
    return { ok: false, reason: "async_schema" };
  }
  const outcome = result as StandardSchemaV1.Result<T>;
  if (outcome.issues) {
    return { ok: false, reason: "schema_rejected" };
  }
  if (!keepsEveryKey(input, outcome.value)) {
    return { ok: false, reason: "unknown_key" };
  }
  return { ok: true, value: outcome.value };
}

type BoundsFailure = Extract<
  PayloadFailure,
  "string_too_long" | "too_many_keys" | "too_deep" | "too_many_items"
>;

function checkBounds(value: unknown, bounds: PayloadBounds, depth = 0): BoundsFailure | null {
  if (typeof value === "string") {
    return tooLong(value, bounds.maxStringLength) ? "string_too_long" : null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  if (depth + 1 > bounds.maxDepth) {
    return "too_deep";
  }

  if (Array.isArray(value)) {
    if (value.length > bounds.maxArrayItems) {
      return "too_many_items";
    }
    for (const item of value) {
      const failure = checkBounds(item, bounds, depth + 1);
      if (failure) {
        return failure;
      }
    }
    return null;
  }

  const keys = Object.keys(value);
  if (keys.length > bounds.maxKeys) {
    return "too_many_keys";
  }
  for (const key of keys) {
    if (tooLong(key, bounds.maxStringLength)) {
      return "string_too_long";
    }
    const failure = checkBounds((value as Record<string, unknown>)[key], bounds, depth + 1);
    if (failure) {
      return failure;
    }
  }
  return null;
}

function tooLong(text: string, max: number): boolean {
  // UTF-16 length is an upper bound on code points: count only when needed
  if (text.length <= max) {
    return false;
  }
  let count = 0;
  for (const _ of text) {
    count += 1;
    if (count > max) {
      return true;
    }
  }
  return false;
}

/**
 * Refuses unknown keys that a stripping schema (a plain `z.object`) would
 * otherwise drop silently: every key of every input object must survive into
 * the validated output. Two limits, by design of Standard Schema:
 * - a schema that passes unknown keys through (`z.looseObject`) keeps them,
 *   so they survive; use strict or stripping object schemas.
 * - a transform that renames keys is refused as `unknown_key`.
 */
function keepsEveryKey(input: unknown, output: unknown): boolean {
  if (Array.isArray(input)) {
    return (
      Array.isArray(output) && input.every((item, index) => keepsEveryKey(item, output[index]))
    );
  }
  if (typeof input !== "object" || input === null) {
    return true;
  }
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return false;
  }
  return Object.keys(input).every(
    (key) =>
      Object.hasOwn(output, key) &&
      keepsEveryKey(
        (input as Record<string, unknown>)[key],
        (output as Record<string, unknown>)[key],
      ),
  );
}
