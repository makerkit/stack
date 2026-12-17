import type { Definition, FlowField } from "./definition.ts";
import type { WritableFieldIdFor } from "./authoring.ts";
import { readParameter } from "./context.ts";
import type { ContextField } from "./context.ts";
import { listFields } from "./flow.ts";
import {
  isRecord,
  MAX_CHOICE_OPTIONS,
  MAX_FIELDS,
  MAX_TEXT_LENGTH,
  validateFieldAnswers,
} from "./fields.ts";
import type { Answers, Checked, Field, Issue } from "./fields.ts";

function allowed(field: FlowField): field is ContextField {
  switch (field.type) {
    case "repeat":
    case "custom":
    case "attachment":
    case "calculated":
    case "calculated_decimal":
    case "multi_lookup":
    case "lookup":
      return false;
    case "boolean":
      return !field.constraints?.mustBeTrue;
    case "choice":
    case "multi_choice":
      return !field.options.some((option) => "visibleWhen" in option);
    default:
      return true;
  }
}

function decode(field: ContextField, value: unknown): unknown {
  const parameters: unknown[] = Array.isArray(value) ? value : [value];
  if (parameters.length > MAX_CHOICE_OPTIONS) return undefined;
  const strings: string[] = [];
  for (const parameter of parameters) {
    if (typeof parameter !== "string" || parameter.length > MAX_TEXT_LENGTH) return undefined;
    strings.push(parameter);
  }
  return readParameter(field, strings);
}

/** Decode an explicit subset of untrusted string parameters for a new session. */
export function parseFormPrefill<Form extends Definition>(
  definition: Form,
  input: unknown,
  allow: readonly NoInfer<WritableFieldIdFor<Form>>[],
): Checked<Answers> {
  if (
    (!isRecord(input) && !(input instanceof URLSearchParams)) ||
    !Array.isArray(allow) ||
    allow.length > MAX_FIELDS
  )
    return { ok: false, issues: [{ code: "invalid", path: [] }] };
  const fields = new Map(listFields(definition).map((field) => [field.id, field]));
  const issues: Issue[] = [];
  const selected: Field[] = [];
  const values: Record<string, unknown> = {};
  for (const id of new Set(allow)) {
    const field = fields.get(id);
    if (!field || !allowed(field)) {
      issues.push({ code: "invalid", path: [id] });
      continue;
    }
    if (input instanceof URLSearchParams) {
      const parameters = input.getAll(id);
      if (!parameters.length) continue;
      values[id] = decode(field, parameters);
    } else {
      const property = Object.getOwnPropertyDescriptor(input, id);
      if (!property) continue;
      values[id] = decode(field, property.value);
    }
    selected.push(field);
  }
  if (issues.length) return { ok: false, issues };
  return validateFieldAnswers(selected, values, false);
}
