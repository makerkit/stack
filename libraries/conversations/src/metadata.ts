import type { JsonObject, JsonValue } from "@makerkit/stack-kit";
import { invalidInput } from "./errors.ts";

function validText(value: string) {
  return !value.includes("\0") && value.isWellFormed();
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Copy before the first await. JSON.stringify alone would silently drop undefined
// fields, turn non-finite numbers into null and run user-defined toJSON hooks.
function copyValue(value: unknown, depth: number): JsonValue {
  if (depth > 64) throw invalidInput("patch", "too_deep");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && validText(value)) return value;
  if (Array.isArray(value)) return Array.from(value, (item) => copyValue(item, depth + 1));
  if (isObject(value)) return copyObject(value, depth);
  throw invalidInput("patch", "not_json");
}

function copyObject(value: Record<string, unknown>, depth: number): JsonObject {
  const entries = Object.entries(value).map(([key, item]) => {
    if (!validText(key)) throw invalidInput("patch", "invalid_key");
    return [key, copyValue(item, depth + 1)] as const;
  });
  return Object.fromEntries(entries);
}

export function copyMetadataPatch(value: unknown): JsonObject {
  if (!isObject(value)) throw invalidInput("patch", "not_object");
  return copyObject(value, 0);
}
