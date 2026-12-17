import type { FormFields } from "./authoring.ts";
import { listFields } from "./flow.ts";
import type { Progress, ProgressStep } from "./flow.ts";
import type { Definition, FlowField } from "./definition.ts";
import {
  checkFieldValue,
  invalidAt,
  isFieldId,
  isRecord,
  isScalarAnswer,
  isWellFormedText,
} from "./fields.ts";
import type { Answers, Checked, ScalarAnswer } from "./fields.ts";
import { expressionValue } from "./custom.ts";

export interface FormTextValues {
  readonly answers: Answers;
  /** Evaluation of these same answers against the same publication. */
  readonly progress: Progress;
  /** Restrict recall to a subset of active fields, such as earlier screens. */
  readonly allowedFields?: readonly string[];
  /** Return plain text. Decimal values arrive as exact strings. */
  readonly format?: (field: FlowField, value: ScalarAnswer) => string;
}

export interface FormText {
  readonly references: readonly string[];
  render(values: FormTextValues): string;
}

type RecallId<Field extends FlowField> = Field extends {
  type: "lookup" | "multi_lookup" | "repeat" | "attachment";
}
  ? never
  : Field extends { type: "custom" }
    ? Field extends { projection: string }
      ? Field["id"]
      : never
    : Field["id"];

/** Structured copy uses literal field IDs and treats every string as plain text. */
export type FormTextPart<Form extends Definition> =
  | string
  | { readonly field: RecallId<FormFields<Form>>; readonly fallback?: string };

type Token = string | { field: FlowField; fallback: string };

function supportsRecall(field: FlowField) {
  switch (field.type) {
    case "lookup":
    case "multi_lookup":
    case "attachment":
    case "repeat":
      return false;
    case "custom":
      return !!field.projection;
    default:
      return true;
  }
}

function read(
  field: FlowField,
  step: ProgressStep,
  values: FormTextValues,
): ScalarAnswer | undefined {
  const { answers, progress } = values;
  if (field.type === "calculated") return progress.calculations?.[field.id];
  if (field.type === "calculated_decimal") return progress.decimalCalculations?.[field.id];
  if (!Object.hasOwn(answers, field.id) || field.type === "repeat") return;
  const input = answers[field.id];
  if (field.type === "custom") {
    if (!isRecord(input) || input.type !== "custom") return;
    const value = expressionValue(input);
    if (
      isScalarAnswer(value) &&
      typeof value === (field.projection === "text" ? "string" : field.projection)
    )
      return value;
    return;
  }
  const checked = checkFieldValue(field, input);
  if ("error" in checked) return;
  if (field.type === "choice" || field.type === "multi_choice") {
    const ids = Array.isArray(checked.value) ? checked.value : [checked.value];
    const visible = step.availableOptionIds?.[field.id];
    const labels: string[] = [];
    for (const id of ids) {
      const choice = field.options.find((option) => option.id === id);
      if (!choice || (visible ? !visible.includes(choice.id) : "visibleWhen" in choice)) return;
      labels.push(choice.label);
    }
    return labels.join(", ");
  }
  return isScalarAnswer(checked.value) ? checked.value : undefined;
}

function render(tokens: readonly Token[], values: FormTextValues) {
  const active = new Map<string, ProgressStep>();
  for (const step of values.progress.steps) {
    for (const id of step.fieldIds) active.set(id, step);
  }
  const invalid = new Set<string>();
  for (const issue of [
    ...(values.progress.issues ?? []),
    ...(values.progress.draftIssues ?? []),
    ...values.progress.steps.flatMap((step) => step.issues ?? []),
  ]) {
    if (issue.path[0]) invalid.add(issue.path[0]);
  }
  return tokens
    .map((token) => {
      if (typeof token === "string") return token;
      const { field, fallback } = token;
      const step = active.get(field.id);
      if (
        !step ||
        invalid.has(field.id) ||
        (values.allowedFields && !values.allowedFields.includes(field.id))
      )
        return fallback;
      const value = read(field, step, values);
      if (value === undefined || (typeof value === "string" && !value.trim())) return fallback;
      return values.format ? values.format(field, value) : String(value);
    })
    .join("");
}

function parseTemplate(template: string): Checked<readonly FormTextPart<Definition>[]> {
  if (template.length > 8192 || !isWellFormedText(template)) return invalidAt([]);
  const parts: FormTextPart<Definition>[] = [];
  let cursor = 0;
  let placeholders = 0;
  while (cursor < template.length) {
    const open = template.indexOf("{{", cursor);
    const literal = template.slice(cursor, open < 0 ? undefined : open);
    if (literal.includes("}}")) return invalidAt([String(cursor)]);
    parts.push(literal);
    if (open < 0) break;
    const close = template.indexOf("}}", open + 2);
    const path = [String(open)];
    if (close < 0 || ++placeholders > 32) return invalidAt(path);
    const content = template.slice(open + 2, close);
    if (/[{}]/.test(content)) return invalidAt(path);
    const pipe = content.indexOf("|");
    const id = content.slice(0, pipe < 0 ? undefined : pipe).trim();
    const fallback = pipe < 0 ? "" : content.slice(pipe + 1);
    parts.push({ field: id, fallback });
    cursor = close + 2;
  }
  return { ok: true, value: parts };
}

/** Compile plain text with {{field}} or {{field|fallback}} references, or typed parts. */
export function compileFormText<Form extends Definition>(
  definition: Form,
  template: string | readonly NoInfer<FormTextPart<Form>>[],
): Checked<FormText> {
  let parts: readonly unknown[];
  if (typeof template === "string") {
    const parsed = parseTemplate(template);
    if (!parsed.ok) return parsed;
    parts = parsed.value;
  } else if (Array.isArray(template) && template.length <= 65) {
    parts = template;
  } else return invalidAt([]);

  const fields = new Map(listFields(definition).map((field) => [field.id, field]));
  const tokens: Token[] = [];
  const references = new Set<string>();
  let length = 0;
  let count = 0;
  for (const [index, part] of parts.entries()) {
    const path = [String(index)];
    if (typeof part === "string") {
      length += part.length;
      if (length > 8192 || !isWellFormedText(part)) return invalidAt(path);
      tokens.push(part);
      continue;
    }

    if (!isRecord(part) || ++count > 32) return invalidAt(path);
    const { field: id, fallback = "" } = part;
    if (!isFieldId(id) || typeof fallback !== "string") return invalidAt(path);
    const field = fields.get(id);
    if (!field) return { ok: false, issues: [{ code: "unknown_field", path }] };
    length += id.length + fallback.length;
    if (length > 8192 || !isWellFormedText(fallback) || !supportsRecall(field))
      return invalidAt(path);
    tokens.push({ field, fallback });
    references.add(id);
  }

  return {
    ok: true,
    value: {
      references: Object.freeze([...references]),
      render: (values) => render(tokens, values),
    },
  };
}
