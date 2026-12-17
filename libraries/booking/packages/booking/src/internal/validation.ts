import { BookingError, isBookingError } from "@makerkit/booking-core";
import type { ValidationFailedReason } from "@makerkit/booking-core";

/** Field location in a public input, including indices in plural fields. */
export type ValidationPath = readonly (string | number)[];

/** Bounds diagnostics without serializing caller objects or invoking their hooks. */
export function describeValue(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return value === null ? "null" : typeof value;
}

/** Bounds both path depth and individual segments in transported diagnostics. */
export function boundedPath(path: ValidationPath): (string | number)[] {
  return path.slice(0, 32).map((segment) => {
    if (typeof segment === "string") {
      return segment.slice(0, 64);
    }

    return Number.isSafeInteger(segment) ? segment : "index";
  });
}

/** Builds a sanitized field error; caller data is described by type, never echoed. */
export function validationError(
  reason: ValidationFailedReason,
  value: unknown,
  path: ValidationPath = [],
): BookingError<"VALIDATION_FAILED"> {
  return new BookingError("VALIDATION_FAILED", "Invalid booking input", {
    details: { reason, value: describeValue(value), path: boundedPath(path) },
  });
}

/** Requires an object wrapper before reading operation fields. */
export function assertInput(
  value: unknown,
  path: ValidationPath = [],
): asserts value is Record<string, unknown> {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw validationError("invalid_input", value, path);
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      return;
    }
  } catch {
    // Reflection on caller proxies must not expose their exceptions.
  }

  throw validationError("invalid_input", value, path);
}

/** Requires an array wrapper before inspecting elements. */
export function assertArray(value: unknown, path: ValidationPath): asserts value is unknown[] {
  try {
    if (Array.isArray(value)) {
      return;
    }
  } catch {
    throw validationError("invalid_input", value, path);
  }

  throw validationError("invalid_field", value, path);
}

/** Requires a nonempty string without trimming or changing its identity. */
export function assertString(value: unknown, path: ValidationPath): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw validationError("invalid_field", value, path);
  }
}

/** Requires an actual boolean, without truthiness coercion. */
export function assertBoolean(value: unknown, path: ValidationPath): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw validationError("invalid_field", value, path);
  }
}

/** Requires integer minutes up to 2147483647; buffers and notice may be zero. */
export function validateMinutes(
  value: unknown,
  path: ValidationPath,
  options: { allowZero?: boolean } = {},
): number {
  const minimum = options.allowZero === true ? 0 : 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
    throw validationError("invalid_field", value, path);
  }

  if (value > 2147483647) {
    throw validationError("out_of_range", value, path);
  }

  return value;
}

/** Runs an existing parser, retaining its reason and attaching the service field path. */
export function parseField<Input, Output>(
  value: Input,
  path: ValidationPath,
  parser: (value: Input) => Output,
): Output {
  try {
    return parser(value);
  } catch (error) {
    if (!isBookingError(error, "VALIDATION_FAILED")) {
      throw error;
    }

    const reason = error.details.reason;
    throw validationError(typeof reason === "string" ? reason : "invalid_field", value, path);
  }
}

/** Copies own data properties so validation and dispatch use the same caller values. */
export function snapshotInput<T>(value: T, path: ValidationPath = []): T {
  assertInput(value, path);

  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = typeof key === "string" ? descriptors[key] : undefined;
      if (descriptor === undefined || !("value" in descriptor)) {
        throw validationError("invalid_input", value, path);
      }

      Object.defineProperty(copy, key, {
        value: descriptor.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return copy as T;
  } catch {
    throw validationError("invalid_input", value, path);
  }
}

/** Requires an identifier or slug of at most 255 UTF-8 bytes. */
export function assertIdentifier(value: unknown, path: ValidationPath): asserts value is string {
  assertString(value, path);

  if (new TextEncoder().encode(value).length > 255) {
    throw validationError("out_of_range", value, path);
  }
}

/** Snapshots array entries without invoking accessors or caller iteration hooks. */
export function snapshotArray(
  value: unknown,
  path: ValidationPath,
  validateLength?: (length: number) => void,
): unknown[] {
  assertArray(value, path);

  let length: unknown;
  try {
    length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  } catch {
    throw validationError("invalid_input", value, path);
  }
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    throw validationError("invalid_input", value, path);
  }
  validateLength?.(length);

  try {
    const copy: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !("value" in descriptor)) {
        throw validationError("invalid_input", value, [...path, index]);
      }

      copy.push(descriptor.value);
    }

    return copy;
  } catch {
    throw validationError("invalid_input", value, path);
  }
}
