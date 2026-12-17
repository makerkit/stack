import { BookingError } from "@makerkit/booking";
import { fromEpochMs } from "@makerkit/booking/adapter";
import type { Instant, JsonObject } from "@makerkit/booking";
import { sql } from "kysely";

/** Rejects incompatible storage data without exposing row values. */
export function rowDecodeFailed(field: string): never {
  throw new BookingError("ADAPTER_ERROR", "Booking database row could not be decoded.", {
    details: { reason: "row_decode_failed", value: field },
  });
}

/** Decodes a projected row or child row as a plain record. */
export function decodeRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return rowDecodeFailed(field);
  }
  return value as Record<string, unknown>;
}

/** Projects exact epoch milliseconds as text before drivers can truncate timestamps. */
export function timestampProjection(column: string) {
  return sql<unknown>`(extract(epoch from ${sql.ref(column)}) * 1000)::text`;
}

/** Decodes projected numeric text, rejecting fractional milliseconds and unsupported years. */
export function decodeTimestamp(value: unknown, field: string): Instant {
  if (typeof value !== "string" || /^-?\d+(?:\.0+)?$/.exec(value)?.[0] !== value) {
    return rowDecodeFailed(field);
  }
  const ms = Number(value);
  if (!Number.isSafeInteger(ms)) return rowDecodeFailed(field);
  try {
    return fromEpochMs(ms);
  } catch {
    return rowDecodeFailed(field);
  }
}

/** Decodes an explicitly nullable projected timestamp; missing fields remain invalid. */
export function decodeNullableTimestamp(value: unknown, field: string): Instant | null {
  return value === null ? null : decodeTimestamp(value, field);
}

/** Decodes a safe integer no smaller than `min`, such as a row version. */
export function decodeInteger(value: unknown, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    return rowDecodeFailed(field);
  }
  return value;
}

/** Decodes a required SQL text field without coercion. */
export function decodeString(value: unknown, field: string): string {
  return typeof value === "string" ? value : rowDecodeFailed(field);
}

/** Decodes nullable SQL text, distinguishing null from missing data. */
export function decodeNullableString(value: unknown, field: string): string | null {
  return value === null ? null : decodeString(value, field);
}

type JsonTask = { value: unknown; depth: number } | { leave: object };

function enqueueJsonChildren(value: object, depth: number, tasks: JsonTask[]): boolean {
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value) && keys.length !== value.length + 1) return false;

  for (const key of keys) {
    if (Array.isArray(value) && key === "length") continue;
    if (typeof key !== "string") return false;
    if (Array.isArray(value) && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) {
      return false;
    }

    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor))
      return false;

    tasks.push({ value: descriptor.value, depth: depth + 1 });
  }
  return true;
}

function jsonValue(root: unknown): boolean {
  const tasks: JsonTask[] = [{ value: root, depth: 1 }];
  const ancestors = new Set<object>();

  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if ("leave" in task) {
      ancestors.delete(task.leave);
      continue;
    }

    const { value, depth } = task;
    if (value === null || typeof value === "string" || typeof value === "boolean") continue;
    if (typeof value === "number" && Number.isFinite(value)) continue;
    if (typeof value !== "object" || value === null || ancestors.has(value) || depth > 64) {
      return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;

    ancestors.add(value);
    tasks.push({ leave: value });

    if (!enqueueJsonChildren(value, depth, tasks)) return false;
  }

  return true;
}

function jsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) && jsonValue(value);
}

/** Validates JSON objects iteratively with at most 64 container levels; rejects driver objects, cycles and non-JSON values. */
export function decodeJsonObject(value: unknown, field: string): JsonObject {
  try {
    if (jsonObject(value)) {
      return value;
    }
  } catch {
    // Includes hostile getters/proxies; never expose their diagnostics.
  }
  return rowDecodeFailed(field);
}

/** Omits the default count to keep legacy public resource and allocation shapes. */
export function decodeNonDefaultSeatCount(
  value: unknown,
  field: "capacity" | "seats",
): number | undefined {
  if (value === undefined || value === 1) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 32767) {
    return rowDecodeFailed(field);
  }
  return value;
}
