import { FORMS_LIMITS } from "./limits.ts";
import { isChronologicalFormat, isFormattedValue, isStringFormat } from "./formatted-value.ts";
import type { StringFormat } from "./formatted-value.ts";
import type { CustomAnswer } from "./custom.ts";
import { compareDecimalValues, normalizeDecimal, parseDecimalFormat } from "./decimal.ts";
import type { DecimalFormat } from "./decimal.ts";

export type ScalarAnswer = string | number | boolean;
export type ScalarAnswers = Readonly<Record<string, ScalarAnswer>>;
export interface RepeatItem {
  readonly id: string;
  readonly values: Answers;
}
export type FieldAnswer = ScalarAnswer | readonly string[];
export type AnswerValue = FieldAnswer | CustomAnswer | readonly RepeatItem[];
export type Answers = Readonly<Record<string, AnswerValue>>;
export type FieldType = Field["type"];

interface FieldHeader {
  readonly id: string;
  readonly label: string;
  readonly required?: boolean;
}

export interface ChoiceOption {
  /** Opaque application asset ID and alternative text. */
  readonly image?: { readonly assetId: string; readonly alt: string };
  readonly id: string;
  readonly label: string;
}

export interface ChoiceField extends FieldHeader {
  readonly type: "choice";
  readonly options: readonly ChoiceOption[];
}

export interface TextField extends FieldHeader {
  readonly type: "text";
  readonly constraints?: { readonly minLength?: number; readonly maxLength?: number };
}

export interface NumberField extends FieldHeader {
  readonly type: "number";
  readonly constraints?: {
    readonly min?: number;
    readonly max?: number;
    readonly integer?: boolean;
  };
}

export interface BooleanField extends FieldHeader {
  readonly type: "boolean";
  readonly constraints?: { readonly mustBeTrue?: boolean };
}

export interface DecimalField extends FieldHeader, DecimalFormat {
  readonly type: "decimal";
  readonly constraints?: { readonly min?: string; readonly max?: string };
}

export interface FormattedField extends FieldHeader {
  readonly type: StringFormat;
}

export interface ChronologicalField extends FormattedField {
  readonly type: "date" | "time";
  readonly constraints?: { readonly min?: string; readonly max?: string };
}

type SimpleFormattedField = FormattedField & {
  readonly type: Exclude<StringFormat, ChronologicalField["type"]>;
};

export interface MultiChoiceField extends FieldHeader {
  readonly type: "multi_choice";
  readonly options: readonly ChoiceOption[];
  readonly maxSelections?: number;
}

export interface AttachmentField extends FieldHeader {
  readonly type: "attachment";
  readonly minFiles?: number;
  readonly maxFiles: number;
}

export interface LookupBinding {
  readonly parameter: string;
  /** An earlier single choice or lookup in this scope. */
  readonly field: string;
}

export interface LookupSource {
  /** Read an immutable, respondent-visible lookup table from the tenant library. */
  readonly snapshot?: true;
  readonly id: string;
  readonly version: number;
}

export interface LookupField extends FieldHeader {
  readonly bindings?: readonly LookupBinding[];
  readonly type: "lookup";
  readonly source: LookupSource;
}

export interface MultiLookupField extends FieldHeader {
  readonly bindings?: readonly LookupBinding[];
  readonly type: "multi_lookup";
  readonly source: LookupSource;
  readonly minSelections?: number;
  readonly maxSelections?: number;
}

export interface RatingField extends FieldHeader {
  readonly type: "rating";
  readonly max: number;
}

export type Field =
  | TextField
  | NumberField
  | BooleanField
  | ChoiceField
  | DecimalField
  | SimpleFormattedField
  | ChronologicalField
  | MultiChoiceField
  | RatingField
  | AttachmentField
  | LookupField
  | MultiLookupField;

export interface FlatDefinition {
  readonly formatVersion: 1;
  readonly fields: readonly Field[];
}

export interface Issue {
  readonly code:
    | "invalid"
    | "duplicate"
    | "unknown_field"
    | "invalid_type"
    | "invalid_choice"
    | "invalid_attachment"
    | "invalid_lookup"
    | "too_many_files"
    | "too_few_files"
    | "invalid_format"
    | "too_many_selections"
    | "too_few_selections"
    | "invalid_decimal"
    | "invalid_custom_value"
    | "unsupported_extension"
    | "extension_failed"
    | "required"
    | "too_long"
    | "too_short"
    | "out_of_range"
    | "not_integer"
    | "must_be_true"
    | "too_few_items"
    | "too_many_items"
    | "read_only"
    | "checkpoint_unavailable"
    | "check_failed"
    | "calculation_incomplete"
    | "calculation_out_of_range";
  readonly path: readonly string[];
  readonly checkId?: string;
  /**
   * Why the value or definition was refused, when known: `too_few_options` or
   * `too_many_options` for a choice, `unknown_field_reference` for a rule that names no
   * earlier field in scope, or the stable reason a custom field extension returned.
   */
  readonly reason?: string;
}

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly Issue[] };

export function invalidAt(path: readonly string[], reason?: string): Checked<never> {
  const issue: Issue =
    reason === undefined ? { code: "invalid", path } : { code: "invalid", path, reason };
  return { ok: false, issues: [issue] };
}

/** The reason a choice field's options are refused by count, or `undefined`. */
export function choiceOptionsReason(input: unknown): string | undefined {
  if (!isRecord(input) || (input.type !== "choice" && input.type !== "multi_choice")) {
    return undefined;
  }
  const { options } = input;
  if (!Array.isArray(options)) return undefined;
  if (options.length < 2) return "too_few_options";
  if (options.length > MAX_CHOICE_OPTIONS) return "too_many_options";
  return undefined;
}

export const MAX_FIELDS = FORMS_LIMITS.fields;
export const MAX_TEXT_LENGTH = 4_096;
export const MAX_CHOICE_OPTIONS = FORMS_LIMITS.choiceOptions;

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reject text that cannot round-trip losslessly through the storage contract. */
export function isWellFormedText(value: string): boolean {
  return !value.includes("\0") && !/\p{Surrogate}/u.test(value);
}

export function waitingForLookup(
  field: { readonly type: string; readonly bindings?: readonly LookupBinding[] },
  active: ReadonlyMap<string, unknown>,
): boolean {
  if (field.type !== "lookup" && field.type !== "multi_lookup") return false;
  return field.bindings?.some(({ field: id }) => !isLookupId(active.get(id))) ?? false;
}

export function isLookupId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    isWellFormedText(value)
  );
}

export const MAX_FIELD_ID_LENGTH = 64;

export function isFieldId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_FIELD_ID_LENGTH &&
    /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

export function isScalarAnswer(value: unknown): value is ScalarAnswer {
  if (typeof value === "string") {
    return value.length <= MAX_TEXT_LENGTH && isWellFormedText(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  return typeof value === "boolean";
}

function parseIdList(
  input: unknown,
  isId: (value: unknown) => value is string,
): readonly string[] | null {
  if (!Array.isArray(input) || input.length > MAX_CHOICE_OPTIONS) return null;

  const selected = new Set<string>();
  for (const id of input as unknown[]) {
    if (!isId(id) || selected.has(id)) return null;
    selected.add(id);
  }
  return Object.freeze([...selected].sort());
}

export function parseSelection(input: unknown): readonly string[] | null {
  return parseIdList(input, isFieldId);
}

export function parseLookupIds(input: unknown): readonly string[] | null {
  return parseIdList(input, isLookupId);
}

export function parseAttachmentIds(value: unknown): readonly string[] | null {
  const ids = parseSelection(value);
  if (!ids || ids.some((id) => !/^file_[A-Za-z0-9_-]{1,59}$/.test(id))) return null;

  return ids;
}

function parseChoiceOptions(input: unknown): readonly ChoiceOption[] | null {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_CHOICE_OPTIONS) return null;

  const ids = new Set<string>();
  const options: ChoiceOption[] = [];
  for (const option of input as unknown[]) {
    if (!isRecord(option) || !isFieldId(option.id) || ids.has(option.id)) return null;
    if (!hasOnly(option, ["id", "label", "image"])) return null;

    const { id, label } = option;
    if (
      typeof label !== "string" ||
      !label.trim() ||
      label.length > 200 ||
      !isWellFormedText(label)
    ) {
      return null;
    }
    ids.add(id);
    const { image } = option;
    if (image === undefined) {
      options.push({ id, label });
      continue;
    }
    if (
      !isRecord(image) ||
      !hasOnly(image, ["assetId", "alt"]) ||
      typeof image.assetId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(image.assetId) ||
      typeof image.alt !== "string" ||
      !image.alt.trim() ||
      image.alt.length > 300 ||
      !isWellFormedText(image.alt)
    )
      return null;
    options.push({ id, label, image: { assetId: image.assetId, alt: image.alt } });
  }

  return options;
}

/** True when every own key of `value` is one of `keys`. */
export function hasOnly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isLength(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_TEXT_LENGTH
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function withConstraints<
  F extends TextField | NumberField | BooleanField | DecimalField | ChronologicalField,
>(field: F, raw: unknown): F | null {
  if (raw === undefined) return field;
  if (!isRecord(raw)) return null;

  const { min, max } = raw;
  switch (field.type) {
    case "text": {
      const { minLength, maxLength } = raw;
      if (!hasOnly(raw, ["minLength", "maxLength"])) return null;
      if (minLength !== undefined && !isLength(minLength)) return null;
      if (maxLength !== undefined && !isLength(maxLength)) return null;
      if (field.required && maxLength === 0) return null;
      if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) return null;
      return { ...field, constraints: { ...raw } };
    }
    case "number": {
      if (!hasOnly(raw, ["min", "max", "integer"])) return null;
      if (min !== undefined && !isFiniteNumber(min)) return null;
      if (max !== undefined && !isFiniteNumber(max)) return null;
      if (min !== undefined && max !== undefined && min > max) return null;
      if (raw.integer !== undefined && typeof raw.integer !== "boolean") return null;
      if (raw.integer === true) {
        const smallest = Math.max(
          Number.MIN_SAFE_INTEGER,
          Math.ceil(min ?? Number.MIN_SAFE_INTEGER),
        );
        const largest = Math.min(
          Number.MAX_SAFE_INTEGER,
          Math.floor(max ?? Number.MAX_SAFE_INTEGER),
        );
        if (smallest > largest) return null;
      }
      return { ...field, constraints: { ...raw } };
    }
    case "boolean": {
      if (!hasOnly(raw, ["mustBeTrue"])) return null;
      if (raw.mustBeTrue !== undefined && typeof raw.mustBeTrue !== "boolean") return null;
      return { ...field, constraints: { ...raw } };
    }
    case "date":
    case "time": {
      if (!hasOnly(raw, ["min", "max"])) return null;
      if (min !== undefined && (typeof min !== "string" || !isFormattedValue(field.type, min))) {
        return null;
      }
      if (max !== undefined && (typeof max !== "string" || !isFormattedValue(field.type, max))) {
        return null;
      }
      if (min !== undefined && max !== undefined && min > max) return null;
      return { ...field, constraints: { ...raw } };
    }
    case "decimal": {
      if (!hasOnly(raw, ["min", "max"])) return null;
      const lower = min === undefined ? undefined : normalizeDecimal(min, field);
      const upper = max === undefined ? undefined : normalizeDecimal(max, field);
      if (lower === null || upper === null) return null;
      if (lower !== undefined && upper !== undefined && compareDecimalValues(lower, upper) === 1) {
        return null;
      }

      const constraints: { min?: string; max?: string } = {};
      if (lower !== undefined) constraints.min = lower;
      if (upper !== undefined) constraints.max = upper;
      return { ...field, constraints };
    }
  }
}

export function parseField(input: unknown): Field | null {
  if (!isRecord(input) || !isFieldId(input.id)) return null;

  const { id, label, type, required } = input;
  if (
    typeof label !== "string" ||
    !label.trim() ||
    label.length > 200 ||
    !isWellFormedText(label)
  ) {
    return null;
  }
  if (required !== undefined && typeof required !== "boolean") return null;

  const known = ["id", "label", "type", "required"];
  const header = { id, label, required: required === true };
  if (isChronologicalFormat(type)) {
    return hasOnly(input, [...known, "constraints"])
      ? withConstraints({ ...header, type }, input.constraints)
      : null;
  }
  if (isStringFormat(type)) {
    return hasOnly(input, known) ? { ...header, type } : null;
  }
  if (type === "lookup" || type === "multi_lookup") {
    const { source } = input;
    if (!isRecord(source)) return null;
    if (!hasOnly(source, ["id", "version", "snapshot"]) || !isFieldId(source.id)) return null;
    if (source.snapshot !== undefined && source.snapshot !== true) return null;
    const { version } = source;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      return null;
    }
    if (source.snapshot && version > 2147483647) return null;
    const catalog: LookupSource = {
      id: source.id,
      version,
      ...(source.snapshot && { snapshot: true }),
    };
    const bindings: LookupBinding[] = [];
    if (input.bindings !== undefined) {
      if (
        !Array.isArray(input.bindings) ||
        input.bindings.length === 0 ||
        input.bindings.length > 8
      )
        return null;
      const names = new Set<string>();
      for (const item of input.bindings as unknown[]) {
        if (
          !isRecord(item) ||
          !hasOnly(item, ["field", "parameter"]) ||
          !isFieldId(item.parameter) ||
          !isFieldId(item.field) ||
          names.has(item.parameter)
        )
          return null;
        names.add(item.parameter);
        bindings.push({ parameter: item.parameter, field: item.field });
      }
    }
    const lookup = { ...header, source: catalog, ...(bindings.length && { bindings }) };
    if (type === "lookup") {
      if (!hasOnly(input, [...known, "source", "bindings"])) return null;
      return { ...lookup, type };
    }

    if (!hasOnly(input, [...known, "source", "bindings", "minSelections", "maxSelections"]))
      return null;
    const { minSelections = 0, maxSelections = MAX_CHOICE_OPTIONS } = input;
    if (typeof maxSelections !== "number" || !Number.isInteger(maxSelections)) return null;
    if (maxSelections < 1 || maxSelections > MAX_CHOICE_OPTIONS) return null;
    if (typeof minSelections !== "number" || !Number.isInteger(minSelections)) return null;
    if (minSelections < 0 || minSelections > maxSelections) return null;
    return { ...lookup, type, minSelections, maxSelections };
  }
  if (type === "attachment") {
    const { maxFiles, minFiles = 0 } = input;
    if (
      !hasOnly(input, [...known, "minFiles", "maxFiles"]) ||
      !isFiniteNumber(maxFiles) ||
      !Number.isInteger(maxFiles) ||
      maxFiles < 1 ||
      maxFiles > 20 ||
      !isFiniteNumber(minFiles) ||
      !Number.isInteger(minFiles) ||
      minFiles < 0 ||
      minFiles > maxFiles
    )
      return null;

    return { ...header, type, minFiles, maxFiles };
  }
  if (type === "rating") {
    const { max } = input;
    if (
      !hasOnly(input, [...known, "max"]) ||
      !isFiniteNumber(max) ||
      !Number.isInteger(max) ||
      max < 2 ||
      max > 10
    )
      return null;
    return { ...header, type, max };
  }
  if (type === "choice" || type === "multi_choice") {
    const allowed = [...known, "options"];
    if (type === "multi_choice") allowed.push("maxSelections");
    if (!hasOnly(input, allowed)) return null;

    const options = parseChoiceOptions(input.options);
    if (!options) return null;
    if (type === "choice") return { ...header, type, options };

    const { maxSelections } = input;
    if (maxSelections === undefined) return { ...header, type, options };
    if (
      !isFiniteNumber(maxSelections) ||
      !Number.isInteger(maxSelections) ||
      maxSelections < 1 ||
      maxSelections > MAX_CHOICE_OPTIONS
    )
      return null;
    return { ...header, type, options, maxSelections };
  }

  known.push("constraints");
  if (type === "decimal") {
    if (!hasOnly(input, [...known, "precision", "scale"])) return null;

    const format = parseDecimalFormat(input.precision, input.scale);
    if (!format) return null;

    return withConstraints(
      { id, label, type, required: required === true, ...format },
      input.constraints,
    );
  }

  if (type !== "text" && type !== "number" && type !== "boolean") return null;
  if (!hasOnly(input, known)) return null;

  switch (type) {
    case "text":
      return withConstraints({ ...header, type }, input.constraints);
    case "number":
      return withConstraints({ ...header, type }, input.constraints);
    case "boolean":
      return withConstraints({ ...header, type }, input.constraints);
  }
}

export function validateFlatDefinition(input: unknown): Checked<FlatDefinition> {
  if (
    !isRecord(input) ||
    input.formatVersion !== 1 ||
    !Array.isArray(input.fields) ||
    input.fields.length === 0 ||
    input.fields.length > MAX_FIELDS ||
    !hasOnly(input, ["formatVersion", "fields"])
  ) {
    return { ok: false, issues: [{ code: "invalid", path: [] }] };
  }

  const fields: Field[] = [];
  const ids = new Set<string>();
  const issues: Issue[] = [];

  for (const [index, raw] of (input.fields as unknown[]).entries()) {
    const field = parseField(raw);
    if (!field || ((field.type === "lookup" || field.type === "multi_lookup") && field.bindings)) {
      const path = ["fields", String(index)];
      const reason = choiceOptionsReason(raw);
      issues.push(
        reason === undefined ? { code: "invalid", path } : { code: "invalid", path, reason },
      );
      continue;
    }

    if (ids.has(field.id)) {
      issues.push({ code: "duplicate", path: ["fields", String(index), "id"] });
    }
    ids.add(field.id);
    fields.push(field);
  }

  return issues.length ? { ok: false, issues } : { ok: true, value: { formatVersion: 1, fields } };
}

export function checkFieldValue(
  field: Field,
  value: unknown,
): { readonly value: FieldAnswer } | { readonly error: Issue["code"] } {
  switch (field.type) {
    case "email":
    case "date":
    case "time":
    case "url":
      if (typeof value !== "string") return { error: "invalid_type" };
      if (!isScalarAnswer(value) || !isFormattedValue(field.type, value)) {
        return { error: "invalid_format" };
      }
      if (field.type === "date" || field.type === "time") {
        const { min, max } = field.constraints ?? {};
        if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
          return { error: "out_of_range" };
        }
      }
      return { value };
    case "rating":
      if (!isFiniteNumber(value)) return { error: "invalid_type" };
      if (!Number.isInteger(value)) return { error: "not_integer" };
      if (value < 1 || value > field.max) return { error: "out_of_range" };
      return { value };
    case "attachment": {
      const ids = parseAttachmentIds(value);
      if (!ids) return { error: "invalid_attachment" };
      if (ids.length > field.maxFiles) return { error: "too_many_files" };

      return { value: ids };
    }
    case "lookup":
      return isLookupId(value) ? { value } : { error: "invalid_lookup" };
    case "multi_lookup": {
      const ids = parseLookupIds(value);
      if (!ids) return { error: "invalid_lookup" };
      if (ids.length > (field.maxSelections ?? MAX_CHOICE_OPTIONS)) {
        return { error: "too_many_selections" };
      }
      return { value: ids };
    }
    case "multi_choice": {
      const selected = parseSelection(value);
      if (!selected || selected.some((id) => !field.options.some((option) => option.id === id))) {
        return { error: "invalid_choice" };
      }
      if (selected.length > (field.maxSelections ?? field.options.length)) {
        return { error: "too_many_selections" };
      }
      return { value: selected };
    }
    case "decimal": {
      const normalized = normalizeDecimal(value, field);
      if (normalized === null) return { error: "invalid_decimal" };
      const { min, max } = field.constraints ?? {};
      if (
        compareDecimalValues(normalized, min) === -1 ||
        compareDecimalValues(normalized, max) === 1
      ) {
        return { error: "out_of_range" };
      }
      return { value: normalized };
    }
    case "choice":
      if (typeof value !== "string" || !field.options.some((option) => option.id === value)) {
        return { error: "invalid_choice" };
      }
      return { value };
    case "text": {
      if (typeof value !== "string") return { error: "invalid_type" };
      if (!isWellFormedText(value)) return { error: "invalid" };
      const { minLength = 0, maxLength = MAX_TEXT_LENGTH } = field.constraints ?? {};
      if (value.length < minLength) return { error: "too_short" };
      if (value.length > maxLength) return { error: "too_long" };
      return { value };
    }
    case "number": {
      if (!isFiniteNumber(value)) return { error: "invalid_type" };
      const { min = -Infinity, max = Infinity, integer = false } = field.constraints ?? {};
      if (value < min || value > max) return { error: "out_of_range" };
      if (integer && !Number.isSafeInteger(value)) return { error: "not_integer" };
      return { value };
    }
    case "boolean":
      if (typeof value !== "boolean") return { error: "invalid_type" };
      if (field.constraints?.mustBeTrue && !value) return { error: "must_be_true" };
      return { value };
  }
}

export function fieldRequiresAnswer(field: Field): boolean {
  if (field.required) return true;
  if (field.type === "boolean") return field.constraints?.mustBeTrue === true;
  if (field.type === "multi_lookup") return (field.minSelections ?? 0) > 0;
  return field.type === "attachment" && (field.minFiles ?? 0) > 0;
}

function minimumListIssue(field: Field, value: FieldAnswer): Issue["code"] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (field.type === "attachment" && value.length < (field.minFiles ?? 0)) {
    return "too_few_files";
  }
  if (field.type === "multi_lookup" && value.length < (field.minSelections ?? 0)) {
    return "too_few_selections";
  }
  return undefined;
}

export function validateFieldAnswers(
  fields: readonly Field[],
  input: Readonly<Record<string, unknown>>,
  complete: boolean,
): Checked<Readonly<Record<string, FieldAnswer>>> {
  const byId = new Map(fields.map((field) => [field.id, field]));
  const answers: [string, FieldAnswer][] = [];
  const issues: Issue[] = [];

  for (const [id, value] of Object.entries(input)) {
    const field = byId.get(id);
    if (!field) {
      issues.push({ code: "unknown_field", path: [id] });
      continue;
    }

    const checked = checkFieldValue(field, value);
    if ("error" in checked) {
      issues.push({ code: checked.error, path: [id] });
      continue;
    }
    const minimumIssue = complete ? minimumListIssue(field, checked.value) : undefined;
    if (minimumIssue) {
      issues.push({ code: minimumIssue, path: [id] });
      continue;
    }

    answers.push([id, checked.value]);
  }

  if (complete) {
    for (const field of fields) {
      const value = Object.hasOwn(input, field.id) ? input[field.id] : undefined;
      const required = fieldRequiresAnswer(field);
      const empty =
        value === undefined ||
        (typeof value === "string" && !value.trim()) ||
        (Array.isArray(value) && value.length === 0);
      if (required && empty) {
        issues.push({ code: "required", path: [field.id] });
      }
    }
  }

  return issues.length ? { ok: false, issues } : { ok: true, value: Object.fromEntries(answers) };
}
