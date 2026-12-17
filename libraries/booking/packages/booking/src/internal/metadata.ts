import { BookingError } from "@makerkit/booking-core";
import type { JsonObject, JsonValue } from "@makerkit/booking-core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { boundedPath, snapshotInput, validationError } from "./validation.ts";
import type { ValidationPath } from "./validation.ts";

interface MetadataPath {
  parent: MetadataPath | null;
  key: string | number;
}

function pathArray(path: MetadataPath | null): (string | number)[] {
  const segments: (string | number)[] = [];
  for (let current = path; current !== null; current = current.parent) {
    segments.push(current.key);
  }

  return segments.reverse();
}

function linkedPath(path: ValidationPath): MetadataPath | null {
  let parent: MetadataPath | null = null;
  for (const key of path) {
    parent = { parent, key };
  }

  return parent;
}

interface JsonTask {
  value: unknown;
  path: MetadataPath | null;
  depth: number;
  target: Record<string, JsonValue> | JsonValue[];
  key: string;
}

type TraversalTask = JsonTask | { leave: object };

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function setJsonValue(target: JsonTask["target"], key: string, value: JsonValue): void {
  // Defining own properties preserves a JSON key named __proto__ without changing prototypes.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function enqueueChildren(
  task: JsonTask,
  value: object,
  tasks: TraversalTask[],
  ancestors: WeakSet<object>,
): void {
  if (ancestors.has(value) || (!Array.isArray(value) && !isPlainObject(value))) {
    throw validationError("invalid_metadata", value, pathArray(task.path));
  }

  if (task.depth > 64) {
    throw validationError("metadata_too_deep", value, pathArray(task.path));
  }

  const copy: JsonObject | JsonValue[] = Array.isArray(value) ? [] : {};
  setJsonValue(task.target, task.key, copy);
  ancestors.add(value);
  tasks.push({ leave: value });

  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (Array.isArray(value) && keys.length !== value.length + 1) {
    throw validationError("invalid_metadata", value, pathArray(task.path));
  }

  const children: JsonTask[] = [];

  for (const key of keys) {
    if (Array.isArray(value) && key === "length") {
      continue;
    }

    const path = { parent: task.path, key: Array.isArray(value) ? Number(key) : String(key) };
    const descriptor = typeof key === "string" ? descriptors[key] : undefined;
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw validationError("invalid_metadata", value, pathArray(path));
    }

    if (Array.isArray(value) && (String(Number(key)) !== key || Number(key) >= value.length)) {
      throw validationError("invalid_metadata", value, pathArray(path));
    }

    children.push({
      value: descriptor.value,
      path,
      depth: task.depth + 1,
      target: copy,
      key: String(key),
    });
  }

  // The stack pops last-in first, so push in reverse to copy keys in their original order.
  for (const child of children.reverse()) {
    tasks.push(child);
  }
}

function copyJsonObject(value: unknown, path: ValidationPath): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw validationError("invalid_metadata", value, path);
  }

  const root: JsonObject = {};
  const tasks: TraversalTask[] = [
    { value, path: linkedPath(path), depth: 1, target: root, key: "value" },
  ];
  const ancestors = new WeakSet<object>();

  // Parent pointers keep traversal linear; paths are materialized only for diagnostics.
  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if ("leave" in task) {
      ancestors.delete(task.leave);
      continue;
    }

    const current = task.value;
    if (typeof current === "object" && current !== null) {
      enqueueChildren(task, current, tasks, ancestors);
      continue;
    }

    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean" ||
      (typeof current === "number" && Number.isFinite(current))
    ) {
      setJsonValue(task.target, task.key, current);
      continue;
    }

    throw validationError("invalid_metadata", current, pathArray(task.path));
  }

  return root.value as JsonObject;
}

/** Validates and detaches JSON metadata, capped at 64 container levels including the root, without calling getters, toJSON or serializers. */
export function validateMetadata(value: unknown, path: ValidationPath = ["metadata"]): JsonObject {
  const metadata = value === undefined ? {} : value;
  try {
    return copyJsonObject(metadata, path);
  } catch (error) {
    if (error instanceof BookingError) {
      throw error;
    }

    // Proxies may throw from reflection. Never expose their exception or attached data.
    throw validationError("invalid_metadata", metadata, path);
  }
}

function metadataIssueKey(segment: unknown): string | number {
  let key = segment;
  if (typeof segment === "object" && segment !== null) {
    key = (snapshotInput(segment) as Record<string, unknown>).key;
  }

  if (typeof key === "symbol") {
    return "key";
  }

  if (typeof key !== "string" && (typeof key !== "number" || !Number.isSafeInteger(key))) {
    throw new TypeError("Invalid schema issue key");
  }

  return key as string | number;
}

function metadataIssuePath(issue: unknown, path: ValidationPath): ValidationPath {
  const data = snapshotInput(issue) as Record<string, unknown>;
  const issuePath = data.path === undefined ? [] : data.path;
  if (!Array.isArray(issuePath)) {
    throw new TypeError("Invalid schema issue path");
  }

  const segments = Array.from(issuePath.slice(0, 32), metadataIssueKey);
  return boundedPath([...path, ...segments]);
}

function metadataIssuePaths(
  issues: unknown,
  path: ValidationPath,
): { path: ValidationPath; message: string }[] {
  if (!Array.isArray(issues)) {
    throw new TypeError("Invalid schema issues");
  }

  return Array.from(issues.slice(0, 20), (issue: unknown) => ({
    path: metadataIssuePath(issue, path),
    message: "Invalid metadata field",
  }));
}

/** Separates raw JSON for hashing from schema output for persistence; validation runs once. */
export async function validateBookingMetadata<
  Input extends JsonObject = JsonObject,
  Output extends JsonObject = JsonObject,
>(
  value: unknown,
  schema?: StandardSchemaV1<Input, Output>,
  path: ValidationPath = ["metadata"],
): Promise<{ input: Input; output: Output }> {
  const input = validateMetadata(value, path);
  return transformBookingMetadata<Input, Output>(input as Input, schema, path);
}

/** Applies a schema to validated metadata while preserving the detached hash input. */
export async function transformBookingMetadata<
  Input extends JsonObject = JsonObject,
  Output extends JsonObject = JsonObject,
>(
  input: Input,
  schema?: StandardSchemaV1<Input, Output>,
  path: ValidationPath = ["metadata"],
): Promise<{ input: Input; output: Output }> {
  if (schema === undefined) {
    return { input: input as Input, output: input as unknown as Output };
  }

  let outputValue: unknown;
  let diagnostics: ReturnType<typeof metadataIssuePaths> | undefined;
  try {
    // A transforming schema may mutate its argument. Keep the hash input detached.
    const raw: unknown = await schema["~standard"].validate(structuredClone(input));
    const result = snapshotInput(raw) as Record<string, unknown>;
    const issues = result.issues;
    if (issues !== undefined) {
      diagnostics = metadataIssuePaths(issues, path);
    } else {
      outputValue = result.value;
    }
  } catch {
    throw validationError("metadata_validation_failed", undefined, path);
  }

  if (diagnostics !== undefined) {
    throw new BookingError("VALIDATION_FAILED", "Metadata validation failed", {
      details: {
        reason: "metadata_invalid",
        value: "metadata",
        path: boundedPath(path),
        issues: diagnostics,
      },
    });
  }

  // Unlike absent caller metadata, undefined schema output is never a default object.
  if (outputValue === undefined) {
    throw validationError("invalid_metadata", outputValue, path);
  }

  const output = validateMetadata(outputValue, path) as Output;
  return { input: input as Input, output };
}
