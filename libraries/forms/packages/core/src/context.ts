import type { Formula } from "./calculation.ts";
import type { DecimalFormula } from "./decimal-calculation.ts";
import type { AnswerCheck } from "./checks.ts";
import type { Condition, ConditionValues, ScopedConditionValues } from "./condition.ts";
import type { DecimalFormat } from "./decimal.ts";
import type { Definition, FlowField } from "./definition.ts";
import { isRecord, parseField, validateFieldAnswers } from "./fields.ts";
import type {
  AttachmentField,
  Checked,
  Field,
  FieldAnswer,
  LookupField,
  MultiLookupField,
} from "./fields.ts";

export const MAX_CONTEXT_FIELDS = 32;

export type ContextValues = Readonly<Record<string, FieldAnswer>>;

export type ContextField = Exclude<Field, AttachmentField | LookupField | MultiLookupField> & {
  readonly exposure?: "client" | "server";
  readonly defaultValue?: FieldAnswer;
  readonly queryParameter?: string;
};

function contextFields(definition: Definition): readonly ContextField[] {
  return definition.formatVersion === 2 ? (definition.context ?? []) : [];
}

export function conditionValues(
  definition: Definition,
  values: ContextValues,
  answers: ReadonlyMap<string, unknown>,
): ConditionValues & { readonly form: ScopedConditionValues } {
  const decimals = new Map<string, DecimalFormat>();
  const rowDecimals = new Map<string, ReadonlyMap<string, DecimalFormat>>();
  if (definition.formatVersion === 2) {
    for (const step of definition.steps) {
      for (const field of step.fields) {
        if (field.type === "decimal" || field.type === "calculated_decimal") {
          decimals.set(field.id, field);
        }
        if (field.type === "repeat") {
          const formats = new Map<string, DecimalFormat>();
          for (const child of field.fields) {
            if (child.type === "decimal" || child.type === "calculated_decimal")
              formats.set(child.id, child);
          }
          rowDecimals.set(field.id, formats);
        }
      }
    }
  }

  return {
    host: {
      fields: new Map(contextFields(definition).map((field) => [field.id, field])),
      values: new Map(Object.entries(values)),
    },
    rowDecimals,
    form: { answers, decimals },
  };
}

function parseContextField(raw: unknown): ContextField | null {
  if (!isRecord(raw)) return null;

  const { exposure, defaultValue, queryParameter, ...input } = raw;
  const field = parseField(input);
  if (
    !field ||
    field.type === "attachment" ||
    field.type === "lookup" ||
    field.type === "multi_lookup"
  ) {
    return null;
  }
  if (exposure !== undefined && exposure !== "client" && exposure !== "server") return null;
  if (
    queryParameter !== undefined &&
    (typeof queryParameter !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(queryParameter) ||
      /\s/.test(queryParameter))
  ) {
    return null;
  }

  let normalizedDefault: FieldAnswer | undefined;
  if (defaultValue !== undefined) {
    const checked = validateFieldAnswers([field], { [field.id]: defaultValue }, true);
    if (!checked.ok) return null;

    normalizedDefault = checked.value[field.id];
  }

  return {
    ...field,
    ...(exposure !== undefined && { exposure }),
    ...(normalizedDefault !== undefined && { defaultValue: normalizedDefault }),
    ...(queryParameter !== undefined && { queryParameter }),
  };
}

export function parseContextFields(input: unknown): readonly ContextField[] | null {
  if (!Array.isArray(input) || input.length > MAX_CONTEXT_FIELDS) return null;

  const fields: ContextField[] = [];
  const ids = new Set<string>();
  const parameters = new Set<string>();
  for (const raw of input as unknown[]) {
    const field = parseContextField(raw);
    if (!field || ids.has(field.id)) return null;

    if (field.queryParameter !== undefined) {
      if (parameters.has(field.queryParameter)) return null;
      parameters.add(field.queryParameter);
    }
    ids.add(field.id);
    fields.push(field);
  }
  return fields;
}

export function respondentContextSchema(fields: readonly ContextField[]): readonly ContextField[] {
  return fields.map((field) => {
    if (field.exposure === "client" || field.defaultValue === undefined) return field;

    const { defaultValue: _defaultValue, ...visible } = field;
    return visible;
  });
}

export function projectHiddenFields(definition: Definition, values: ContextValues): ContextValues {
  const entries: [string, FieldAnswer][] = [];
  for (const field of contextFields(definition)) {
    if (field.exposure !== "client" || !Object.hasOwn(values, field.id)) continue;

    const value = values[field.id];
    if (value !== undefined) entries.push([field.id, value]);
  }
  return Object.fromEntries(entries);
}

function checkContext(
  fields: readonly ContextField[],
  input: Readonly<Record<string, unknown>>,
  complete: boolean,
): Checked<ContextValues> {
  const checked = validateFieldAnswers(fields, input, complete);
  if (checked.ok) return checked;

  return {
    ok: false,
    issues: checked.issues.map((issue) => ({ ...issue, path: ["context", ...issue.path] })),
  };
}

export function validateContext(
  definition: Definition,
  input: Readonly<Record<string, unknown>> = {},
): Checked<ContextValues> {
  if (!isRecord(input) || Object.keys(input).length > MAX_CONTEXT_FIELDS) {
    return { ok: false, issues: [{ code: "invalid", path: ["context"] }] };
  }

  const fields = contextFields(definition);
  const resolved = { ...input };
  for (const field of fields) {
    if (field.defaultValue !== undefined && !Object.hasOwn(input, field.id)) {
      resolved[field.id] = field.defaultValue;
    }
  }
  return checkContext(fields, resolved, true);
}

export function readParameter(field: ContextField, values: readonly string[]): unknown {
  if (field.type === "multi_choice") return values;
  const [value] = values;
  if (values.length !== 1 || value === undefined) return undefined;

  if (field.type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    return undefined;
  }
  if (field.type === "number" || field.type === "rating") {
    if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value) || /\s/.test(value)) return undefined;

    const integer = field.type === "rating" || field.constraints?.integer === true;
    const fraction = value.split(".")[1];
    if (integer && fraction !== undefined && /[1-9]/.test(fraction)) return undefined;

    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  return value;
}

/** Read only explicitly bound, unverified hidden values from a link. */
export function readHiddenFields(
  definition: Definition,
  parameters: Pick<URLSearchParams, "getAll">,
): Checked<ContextValues> {
  const fields = contextFields(definition);
  const entries: [string, unknown][] = [];
  for (const field of fields) {
    if (field.queryParameter === undefined) continue;

    const values = parameters.getAll(field.queryParameter);
    if (values.length === 0) continue;

    const value = readParameter(field, values);
    if (value === undefined || values.length > 50) {
      return { ok: false, issues: [{ code: "invalid_format", path: ["context", field.id] }] };
    }
    entries.push([field.id, value]);
  }

  return checkContext(fields, Object.fromEntries(entries), false);
}

function readsServerContext(condition: Condition, clientFields: ReadonlySet<string>): boolean {
  if ("condition" in condition) return readsServerContext(condition.condition, clientFields);
  if ("field" in condition) {
    return condition.source === "context" && !clientFields.has(condition.field);
  }
  if (condition.op === "compare_fields") {
    return [condition.left, condition.right].some(
      (reference) => reference.source === "context" && !clientFields.has(reference.field),
    );
  }

  return condition.conditions.some((child) => readsServerContext(child, clientFields));
}

function checksReadServerContext(
  checks: readonly AnswerCheck[] | undefined,
  clientFields: ReadonlySet<string>,
): boolean {
  return (
    checks?.some(
      (check) =>
        readsServerContext(check.assert, clientFields) ||
        (check.when && readsServerContext(check.when, clientFields)),
    ) ?? false
  );
}

function formulaReadsServerContext(
  formula: Formula | DecimalFormula,
  clientFields: ReadonlySet<string>,
): boolean {
  if (formula.op === "coalesce")
    return formula.values.some((child) => formulaReadsServerContext(child, clientFields));
  if (formula.op === "switch") {
    return (
      formula.cases.some(
        (branch) =>
          readsServerContext(branch.when, clientFields) ||
          formulaReadsServerContext(branch.value, clientFields),
      ) || formulaReadsServerContext(formula.otherwise, clientFields)
    );
  }
  if ("group" in formula) {
    return formula.where !== undefined && readsServerContext(formula.where, clientFields);
  }
  if (formula.op === "if") {
    return (
      readsServerContext(formula.when, clientFields) ||
      formulaReadsServerContext(formula.value, clientFields) ||
      formulaReadsServerContext(formula.otherwise, clientFields)
    );
  }
  if (
    formula.op === "round" ||
    formula.op === "abs" ||
    formula.op === "floor" ||
    formula.op === "ceiling"
  )
    return formulaReadsServerContext(formula.value, clientFields);
  if (formula.op === "fallback") {
    return (
      formulaReadsServerContext(formula.value, clientFields) ||
      formulaReadsServerContext(formula.otherwise, clientFields)
    );
  }
  if ("left" in formula) {
    return (
      formulaReadsServerContext(formula.left, clientFields) ||
      formulaReadsServerContext(formula.right, clientFields)
    );
  }
  return false;
}

function fieldReadsServerContext(field: FlowField, clientFields: ReadonlySet<string>): boolean {
  if (field.visibleWhen && readsServerContext(field.visibleWhen, clientFields)) return true;
  if (
    "requiredWhen" in field &&
    field.requiredWhen &&
    readsServerContext(field.requiredWhen, clientFields)
  ) {
    return true;
  }
  if (field.type === "calculated" || field.type === "calculated_decimal") {
    return formulaReadsServerContext(field.formula, clientFields);
  }
  if (field.type === "choice" || field.type === "multi_choice") {
    return field.options.some(
      (option) => option.visibleWhen && readsServerContext(option.visibleWhen, clientFields),
    );
  }
  if (field.type === "repeat") {
    return (
      checksReadServerContext(field.checks, clientFields) ||
      field.fields.some((child) => fieldReadsServerContext(child, clientFields))
    );
  }

  return false;
}

/** Let a client defer routing whenever the form has a rule that depends on server-only context. */
export function requiresServerContext(definition: Definition): boolean {
  if (definition.formatVersion === 1) return false;

  const clientIds = new Set<string>();
  for (const field of contextFields(definition)) {
    if (field.exposure === "client") {
      clientIds.add(field.id);
      continue;
    }

    if (field.required || (field.type === "boolean" && field.constraints?.mustBeTrue)) {
      return true;
    }
  }
  for (const step of definition.steps) {
    if (step.fields.some((field) => fieldReadsServerContext(field, clientIds))) return true;
    if (step.branches?.some((branch) => readsServerContext(branch.when, clientIds))) return true;
    if (checksReadServerContext(step.checks, clientIds)) return true;
  }
  return (
    definition.privateScores?.some((score) =>
      formulaReadsServerContext(score.formula, clientIds),
    ) ?? false
  );
}
