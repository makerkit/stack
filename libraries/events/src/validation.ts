import { assertId, createErrorGuard, StackError } from "@makerkit/stack-kit";
import type { JsonObject, JsonValue } from "@makerkit/stack-kit";

export type EventsErrorCode =
  | "INVALID_INPUT"
  | "KEY_CONFLICT"
  | "TRANSACTION_REQUIRED"
  | "IDENTITY_CONFLICT"
  | "NOT_FOUND"
  | "STORE_ERROR";

export class EventsError extends StackError<EventsErrorCode> {
  override readonly name = "EventsError";
}

export const isEventsError = createErrorGuard<EventsError>("EventsError");

export function invalid(path: string, reason: string): EventsError {
  return new EventsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

export function id(value: unknown, path: string): string {
  assertId(value, path, (issue) => invalid(issue.path, issue.reason));
  return value;
}

export function object(value: unknown, path: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid(path, "not_object");
}

export function count(value: number, path: string, max = 2_147_483_647): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw invalid(path, "out_of_range");
  return value;
}

export function instant(value: Date | string, path: string): Date {
  if (typeof value === "string") {
    const match =
      /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
        value,
      );
    const day = match?.[1];
    if (
      !day ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day
    ) {
      throw invalid(path, "invalid_instant");
    }
    value = new Date(value);
  }
  if (
    !(value instanceof Date) ||
    !Number.isFinite(value.getTime()) ||
    value.getUTCFullYear() < 1 ||
    value.getUTCFullYear() > 9999
  ) {
    throw invalid(path, "invalid_instant");
  }
  return new Date(value.getTime());
}

// Bound the walk before serialization. Reject values JSON would silently discard or coerce,
// including sparse arrays, getters, cycles and dates supplied as traits.
export function payload(input: unknown, path: string): JsonObject {
  object(input, path);
  let remaining = 16_384;
  const fail = () => invalid(path, "invalid_json");
  function text(value: string) {
    remaining -= value.length;
    if (remaining < 0 || !value.isWellFormed() || value.includes("\0")) throw fail();
    return value;
  }
  function visit(value: unknown, depth: number): JsonValue {
    if (--remaining < 0 || depth > 16) throw fail();
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") return text(value);
    if (typeof value !== "object") throw fail();
    const keys = Object.keys(value);
    if (keys.length > remaining || Object.getOwnPropertySymbols(value).length) throw fail();
    const child = (key: string) => {
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (!entry?.enumerable || !("value" in entry)) throw fail();
      return visit(entry.value, depth + 1);
    };
    if (Array.isArray(value)) {
      if (keys.length !== value.length) throw fail();
      return Array.from({ length: value.length }, (_, i) => child(String(i)));
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw fail();
    return Object.fromEntries(keys.sort().map((key) => [text(key), child(key)]));
  }
  const output = visit(input, 0) as JsonObject;
  if (new TextEncoder().encode(JSON.stringify(output)).length > 16_384)
    throw invalid(path, "too_large");
  return output;
}
