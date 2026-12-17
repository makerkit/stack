import { isScalarAnswer, isFieldId, isRecord, isWellFormedText, parseField } from "./fields.ts";
import type { Checked, Issue } from "./fields.ts";

const MAX_JSON_DEPTH = 6;
const MAX_JSON_NODES = 256;
const MAX_JSON_TEXT = 16_384;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface CustomAnswer {
  readonly type: "custom";
  readonly value: JsonValue;
}

export interface CustomField {
  readonly type: "custom";
  readonly id: string;
  readonly label: string;
  readonly required?: boolean;
  /** Declares the normalized scalar type available to conditions and formulas. */
  readonly projection?: "text" | "number" | "boolean";
  readonly extension: string;
  readonly version: number;
  readonly config: JsonValue;
}

export interface CustomFieldExtension {
  readonly id: string;
  readonly version: number;
  validateConfig(this: void, config: JsonValue): boolean;
  /** Additional completeness check on the normalized value for step validation and finalization. */
  isComplete?(
    this: void,
    input: { readonly value: JsonValue; readonly config: JsonValue },
  ): boolean;
  /** Must be deterministic and accept its own normalized output unchanged. */
  normalize(
    this: void,
    input: {
      readonly value: JsonValue;
      readonly config: JsonValue;
    },
  ):
    | { readonly ok: true; readonly value: JsonValue }
    /**
     * `reason` is a stable code such as `"too_long"` that reaches the respondent's
     * issue. It must match `^[a-z][a-z0-9_]{0,63}$` and never contain the answer.
     */
    | { readonly ok: false; readonly reason?: string };
}

export interface CustomFields {
  get(id: string, version: number): CustomFieldExtension | undefined;
}

export class CustomFieldConfigurationError extends Error {
  readonly issues: readonly Issue[];

  constructor(issues: readonly Issue[]) {
    super("A form's custom field configuration could not be validated.");
    this.issues = issues;

    this.name = "CustomFieldConfigurationError";
  }
}

function isExtensionVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function createCustomFields(extensions: readonly CustomFieldExtension[]): CustomFields {
  const byKey = new Map<string, CustomFieldExtension>();
  for (const extension of extensions) {
    const { id, version, validateConfig, normalize, isComplete } = extension;
    const key = `${id}:${version}`;
    if (
      !isFieldId(id) ||
      !isExtensionVersion(version) ||
      typeof validateConfig !== "function" ||
      typeof normalize !== "function" ||
      (isComplete !== undefined && typeof isComplete !== "function") ||
      byKey.has(key)
    ) {
      throw new TypeError("Invalid or duplicate custom field extension.");
    }
    byKey.set(
      key,
      Object.freeze({ id, version, validateConfig, normalize, ...(isComplete && { isComplete }) }),
    );
  }

  return Object.freeze({
    get: (id: string, version: number) => byKey.get(`${id}:${version}`),
  });
}

function readJson(input: unknown): JsonValue | undefined {
  let nodes = 0;
  let text = 0;

  function acceptText(value: string): boolean {
    text += value.length;
    return text <= MAX_JSON_TEXT && isWellFormedText(value);
  }

  function visit(value: unknown, depth: number): JsonValue | undefined {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return undefined;

    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") return acceptText(value) ? value : undefined;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return undefined;
      return Object.is(value, -0) ? 0 : value;
    }

    if (Array.isArray(value)) {
      if (value.length > MAX_JSON_NODES - nodes) return undefined;

      const items: JsonValue[] = [];
      for (const item of value as unknown[]) {
        const parsed = visit(item, depth + 1);
        if (parsed === undefined) return undefined;
        items.push(parsed);
      }
      return Object.freeze(items);
    }

    if (!isRecord(value)) return undefined;
    const keys = Object.keys(value);
    if (keys.length > MAX_JSON_NODES - nodes) return undefined;

    // JSON object order does not affect idempotency. Array order does.
    const entries: [string, JsonValue][] = [];
    for (const key of keys.sort()) {
      if (!acceptText(key)) return undefined;

      const parsed = visit(value[key], depth + 1);
      if (parsed === undefined) return undefined;
      entries.push([key, parsed]);
    }
    return Object.freeze(Object.fromEntries(entries));
  }

  return visit(input, 0);
}

export function parseCustomAnswer(input: unknown): CustomAnswer | null {
  if (!isRecord(input) || input.type !== "custom" || Object.keys(input).length !== 2) return null;

  const value = readJson(input.value);
  if (value === undefined) return null;

  return Object.freeze({ type: "custom", value });
}

export function parseCustomField(input: Record<string, unknown>): CustomField | null {
  const { extension, version, projection, config: rawConfig, ...header } = input;
  if (
    projection !== undefined &&
    projection !== "number" &&
    projection !== "boolean" &&
    projection !== "text"
  )
    return null;
  if (!isFieldId(extension) || !isExtensionVersion(version)) return null;

  if (Object.hasOwn(header, "constraints")) return null;

  const field = parseField({ ...header, type: "text" });
  const config = readJson(rawConfig);
  if (!field || config === undefined) return null;

  return {
    ...field,
    type: "custom",
    extension,
    version,
    config,
    ...(projection && { projection }),
  };
}

export function checkCustomConfig(
  field: CustomField,
  registry: CustomFields | undefined,
  path: readonly string[],
): Issue | null {
  const extension = registry?.get(field.extension, field.version);
  if (!extension) return { code: "unsupported_extension", path };

  const { validateConfig } = extension;
  try {
    if (validateConfig(field.config) === true) return null;
    return { code: "invalid", path };
  } catch {
    return { code: "extension_failed", path };
  }
}

// Reasons travel to respondents and logs, so only short codes pass, never free text.
const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/;

function extensionReason(reason: unknown): string | undefined {
  return typeof reason === "string" && reasonPattern.test(reason) ? reason : undefined;
}

export function normalizeCustomAnswer(
  field: CustomField,
  input: unknown,
  registry: CustomFields | undefined,
  path: readonly string[],
  complete: boolean,
): Checked<CustomAnswer> {
  const extension = registry?.get(field.extension, field.version);
  if (!extension) return { ok: false, issues: [{ code: "unsupported_extension", path }] };

  const answer = parseCustomAnswer(input);
  if (!answer) return { ok: false, issues: [{ code: "invalid_type", path }] };

  const { normalize, isComplete } = extension;
  try {
    const result = normalize({ value: answer.value, config: field.config });
    if (result.ok === false) {
      const reason = extensionReason(result.reason);
      const issue: Issue =
        reason === undefined
          ? { code: "invalid_custom_value", path }
          : { code: "invalid_custom_value", path, reason };
      return { ok: false, issues: [issue] };
    }
    if (result.ok === true) {
      const value = readJson(result.value);
      if (field.projection) {
        const expected = field.projection === "text" ? "string" : field.projection;
        if (!isScalarAnswer(value) || typeof value !== expected)
          return { ok: false, issues: [{ code: "extension_failed", path }] };
      }
      if (value !== undefined) {
        if (complete && isComplete && isComplete({ value, config: field.config }) !== true) {
          return {
            ok: false,
            issues: [{ code: "invalid_custom_value", path, reason: "incomplete" }],
          };
        }
        return { ok: true, value: Object.freeze({ type: "custom", value }) };
      }
    }
  } catch {
    // The extension may include answer data in its exception.
  }

  return { ok: false, issues: [{ code: "extension_failed", path }] };
}

/** Definition validation limits expression references to declared scalar projections. */
export function expressionValue(value: unknown): unknown {
  if (!isRecord(value) || value.type !== "custom") return value;
  return isScalarAnswer(value.value) ? value.value : undefined;
}
