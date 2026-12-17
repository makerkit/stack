import { expressionValue } from "./custom.ts";
import type { CheckTrace } from "./checks.ts";
import { FORMS_LIMITS } from "./limits.ts";
import { isChronologicalFormat, isFormattedValue } from "./formatted-value.ts";
import {
  hasOnly,
  invalidAt,
  isFieldId,
  isLookupId,
  isRecord,
  isWellFormedText,
  MAX_TEXT_LENGTH,
} from "./fields.ts";
import type {
  Checked,
  Field,
  FieldAnswer,
  FieldType,
  RatingField,
  ScalarAnswer,
} from "./fields.ts";
import { compareDecimalValues, normalizeDecimal } from "./decimal.ts";
import type { DecimalFormat } from "./decimal.ts";

const MAX_RULE_DEPTH = FORMS_LIMITS.conditionDepth;
const MAX_RULE_NODES = FORMS_LIMITS.conditionNodes;
const MAX_RULE_CHILDREN = 10;
const MAX_MEMBERS = 50;
const MAX_CONDITION_OPERANDS = 4_096;
const MAX_CONDITION_TEXT_LENGTH = 65_536;

interface AnswerConditionFields {
  readonly earlier: ReadonlyMap<string, FieldType>;
  readonly ratings: ReadonlyMap<string, RatingField>;
  readonly decimals: ReadonlyMap<string, DecimalFormat>;
  readonly choiceOptions: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ConditionContext extends AnswerConditionFields {
  readonly rows?: ReadonlyMap<string, AnswerConditionFields>;
  readonly contextFields?: ReadonlyMap<string, Field>;
  readonly form?: AnswerConditionFields;
  readonly parent?: AnswerConditionFields;
  readonly chargeLegacyEquality?: boolean;
  spendOperand(value: ScalarAnswer): boolean;
}

export function conditionOperandBudget(): ConditionContext["spendOperand"] {
  let operands = 0;
  let textLength = 0;
  return (value) => {
    operands += 1;
    if (typeof value === "string") textLength += value.length;
    return operands <= MAX_CONDITION_OPERANDS && textLength <= MAX_CONDITION_TEXT_LENGTH;
  };
}

type Comparison = "lt" | "lte" | "gt" | "gte";

export interface ConditionReference {
  readonly field: string;
  readonly source?: "context" | "form" | "parent";
}

export type Condition =
  | (ConditionReference & { readonly equals: ScalarAnswer })
  | { readonly op: "all" | "any"; readonly conditions: readonly Condition[] }
  | { readonly op: "not"; readonly condition: Condition }
  | {
      readonly op: "compare_fields";
      readonly left: ConditionReference;
      readonly right: ConditionReference;
      readonly comparison: "eq" | Comparison;
    }
  | {
      readonly op: "some_row" | "every_row" | "no_row";
      readonly field: string;
      readonly source?: never;
      readonly condition: Condition;
    }
  | (ConditionReference & { readonly op: "present" | "empty" })
  | (ConditionReference & {
      readonly op: "contains" | "starts_with" | "ends_with";
      readonly value: string;
    })
  | (ConditionReference & {
      readonly op: "includes_any" | "includes_all";
      readonly values: readonly string[];
    })
  | (ConditionReference & {
      readonly op: "between";
      readonly min: string | number;
      readonly max: string | number;
    })
  | (ConditionReference & {
      readonly op: "size_between";
      readonly min: number;
      readonly max: number;
    })
  | (ConditionReference & { readonly op: "includes"; readonly value: string })
  | (ConditionReference & { readonly op: "in"; readonly values: readonly ScalarAnswer[] })
  | (ConditionReference & { readonly op: Comparison; readonly value: number | string });

export interface ConditionValues {
  readonly checkTrace?: CheckTrace[];
  readonly rowDecimals?: ReadonlyMap<string, ReadonlyMap<string, DecimalFormat>>;
  readonly localDecimals?: ReadonlyMap<string, DecimalFormat>;
  readonly host?: {
    readonly fields: ReadonlyMap<string, Field>;
    readonly values: ReadonlyMap<string, FieldAnswer>;
  };
  readonly form?: ScopedConditionValues;
  readonly parent?: ScopedConditionValues;
}

export interface ScopedConditionValues {
  readonly answers: ReadonlyMap<string, unknown>;
  readonly decimals: ReadonlyMap<string, DecimalFormat>;
}

function allowsValue(
  type: FieldType | undefined,
  value: unknown,
  options: ReadonlySet<string> | undefined,
): value is ScalarAnswer {
  switch (type) {
    case "boolean":
      return typeof value === "boolean";
    case "rating":
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "choice":
      return typeof value === "string" && options?.has(value) === true;
    case "lookup":
      return isLookupId(value);
    case "email":
    case "date":
    case "time":
    case "url":
      return (
        typeof value === "string" &&
        value.length <= MAX_TEXT_LENGTH &&
        isWellFormedText(value) &&
        isFormattedValue(type, value)
      );
    case "text":
      return (
        typeof value === "string" && value.length <= MAX_TEXT_LENGTH && isWellFormedText(value)
      );
    default:
      return false;
  }
}

function isComparison(value: unknown): value is Comparison {
  return value === "lt" || value === "lte" || value === "gt" || value === "gte";
}

function parseReference(input: unknown): ConditionReference | null {
  if (!isRecord(input) || !hasOnly(input, ["field", "source"])) return null;
  return referenceFor(input.field, input.source);
}

function referenceFor(field: unknown, source: unknown): ConditionReference | null {
  if (!isFieldId(field)) return null;
  if (source === undefined) return { field };
  if (source === "context" || source === "form" || source === "parent") return { field, source };
  return null;
}

function answerScope(
  source: ConditionReference["source"],
  context: ConditionContext,
): AnswerConditionFields | undefined {
  if (source === "parent" || source === "form") return context[source];
  return context;
}

function referenceType(
  reference: ConditionReference,
  context: ConditionContext,
): FieldType | undefined {
  if (reference.source === "context") return context.contextFields?.get(reference.field)?.type;
  return answerScope(reference.source, context)?.earlier.get(reference.field);
}

function parseFieldComparison(
  raw: Record<string, unknown>,
  context: ConditionContext,
): Condition | null {
  if (!hasOnly(raw, ["op", "left", "right", "comparison"])) return null;

  const left = parseReference(raw.left);
  const right = parseReference(raw.right);
  const { comparison } = raw;
  if (!left || !right || (comparison !== "eq" && !isComparison(comparison))) return null;

  const leftType = referenceType(left, context);
  const rightType = referenceType(right, context);
  if (!leftType || !rightType) return null;
  const bothNumeric =
    (leftType === "number" || leftType === "rating") &&
    (rightType === "number" || rightType === "rating");
  const bothOrdered =
    bothNumeric ||
    (leftType === rightType && (leftType === "decimal" || isChronologicalFormat(leftType)));
  const bothComparable =
    bothOrdered ||
    (leftType === rightType &&
      leftType !== "multi_choice" &&
      leftType !== "attachment" &&
      leftType !== "lookup" &&
      leftType !== "multi_lookup");

  if (comparison === "eq" ? !bothComparable : !bothOrdered) return null;
  if (!context.spendOperand(left.field) || !context.spendOperand(right.field)) return null;

  return { op: "compare_fields", left, right, comparison };
}

/** Whether any field reference in a raw condition names no field available in `context`. */
function hasUnknownReference(input: unknown, context: ConditionContext, depth = 0): boolean {
  if (depth > MAX_RULE_DEPTH || !isRecord(input)) return false;

  const children: unknown[] = [];
  if (Array.isArray(input.conditions))
    children.push(...(input.conditions as unknown[]).slice(0, MAX_RULE_CHILDREN));
  if (input.op === "some_row" || input.op === "no_row" || input.op === "every_row") {
    if (!isFieldId(input.field)) return false;
    const scope = context.rows?.get(input.field);
    if (!scope) return true;
    return hasUnknownReference(input.condition, { ...context, ...scope, form: context }, depth + 1);
  }
  if (input.condition !== undefined) children.push(input.condition);
  if (children.some((child) => hasUnknownReference(child, context, depth + 1))) return true;

  const references = input.op === "compare_fields" ? [input.left, input.right] : [input];
  return references.some((raw) => {
    if (!isRecord(raw) || raw.field === undefined) return false;
    const reference = referenceFor(raw.field, raw.source);
    return reference !== null && referenceType(reference, context) === undefined;
  });
}

/**
 * The issue for a condition `parseCondition` refused at `path`, with the reason
 * `unknown_field_reference` when it names a field that is not defined earlier in scope.
 */
export function conditionIssue(
  input: unknown,
  context: ConditionContext,
  path: readonly string[],
): Checked<never> {
  const reason = hasUnknownReference(input, context) ? "unknown_field_reference" : undefined;
  return invalidAt(path, reason);
}

export function parseCondition(input: unknown, root: ConditionContext): Condition | null {
  let remaining: number = MAX_RULE_NODES;
  // Existing standalone equality rules retain their original limits.
  const usesNewOperators = isRecord(input) && input.op !== undefined;

  function visit(raw: unknown, depth: number, context: ConditionContext): Condition | null {
    if (depth > MAX_RULE_DEPTH || remaining === 0 || !isRecord(raw)) return null;
    remaining -= 1;

    const op = raw.op;
    if (op === "all" || op === "any") {
      const children = raw.conditions;
      if (
        !hasOnly(raw, ["op", "conditions"]) ||
        !Array.isArray(children) ||
        children.length === 0 ||
        children.length > MAX_RULE_CHILDREN
      ) {
        return null;
      }

      const conditions: Condition[] = [];
      for (const child of children as unknown[]) {
        const condition = visit(child, depth + 1, context);
        if (!condition) return null;
        conditions.push(condition);
      }
      return { op, conditions };
    }
    if (op === "not") {
      if (!hasOnly(raw, ["op", "condition"])) return null;

      const condition = visit(raw.condition, depth + 1, context);
      return condition ? { op, condition } : null;
    }

    if (op === "compare_fields") return parseFieldComparison(raw, context);
    if (op === "some_row" || op === "every_row" || op === "no_row") {
      if (!hasOnly(raw, ["op", "field", "condition"]) || !isFieldId(raw.field) || context.form)
        return null;
      const scope = context.rows?.get(raw.field);
      if (!scope || !context.spendOperand(raw.field)) return null;
      const condition = visit(raw.condition, depth + 1, { ...context, ...scope, form: context });
      return condition ? { op, field: raw.field, condition } : null;
    }

    const reference = referenceFor(raw.field, raw.source);
    if (!reference) return null;

    const { field, source } = reference;
    const contextField = source === "context" ? context.contextFields?.get(field) : undefined;
    const type = referenceType(reference, context);
    if (!type) return null;

    const keys = Object.keys(reference);
    let options: ReadonlySet<string> | undefined;
    let decimal: DecimalFormat | undefined;
    let rating: RatingField | undefined;
    if (contextField) {
      if (contextField.type === "choice" || contextField.type === "multi_choice") {
        options = new Set(contextField.options.map((option) => option.id));
      }
      if (contextField.type === "decimal") decimal = contextField;
      if (contextField.type === "rating") rating = contextField;
    } else {
      const scope = answerScope(source, context);
      options = scope?.choiceOptions.get(field);
      decimal = scope?.decimals.get(field);
      rating = scope?.ratings.get(field);
    }
    function operand(value: unknown): ScalarAnswer | null {
      if (decimal) return normalizeDecimal(value, decimal);
      if (type === "rating") {
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 1 ||
          !rating ||
          value > rating.max
        ) {
          return null;
        }
      }
      return allowsValue(type, value, options) ? value : null;
    }

    if ((op === "present" || op === "empty") && hasOnly(raw, [...keys, "op"]))
      return { op, ...reference };
    if (op === "contains" || op === "starts_with" || op === "ends_with") {
      if (!hasOnly(raw, [...keys, "op", "value"])) return null;
      if (type !== "text" && type !== "email" && type !== "url") return null;
      const { value } = raw;
      if (
        typeof value !== "string" ||
        !value ||
        !allowsValue("text", value, undefined) ||
        !context.spendOperand(value)
      )
        return null;
      return { op, ...reference, value };
    }
    if (op === "size_between") {
      if (!hasOnly(raw, [...keys, "op", "min", "max"])) return null;
      if (
        type !== "text" &&
        type !== "attachment" &&
        type !== "multi_lookup" &&
        type !== "multi_choice"
      )
        return null;
      const { min, max } = raw;
      if (
        typeof min !== "number" ||
        typeof max !== "number" ||
        !Number.isSafeInteger(min) ||
        !Number.isSafeInteger(max) ||
        min < 0 ||
        max < min
      )
        return null;
      if (!context.spendOperand(min) || !context.spendOperand(max)) return null;
      return { op, ...reference, min, max };
    }
    if (op === "between") {
      if (!hasOnly(raw, [...keys, "op", "min", "max"])) return null;
      if (
        type !== "number" &&
        type !== "rating" &&
        type !== "decimal" &&
        !isChronologicalFormat(type)
      )
        return null;
      const min = operand(raw.min);
      const max = operand(raw.max);
      if (typeof min !== "number" && typeof min !== "string") return null;
      if (typeof max !== "number" && typeof max !== "string") return null;
      const order = compare(min, max);
      if (
        order === undefined ||
        order > 0 ||
        !context.spendOperand(min) ||
        !context.spendOperand(max)
      )
        return null;
      return { op, ...reference, min, max };
    }
    if (op === "includes_any" || op === "includes_all") {
      if (!hasOnly(raw, [...keys, "op", "values"])) return null;
      const { values } = raw;
      if (!Array.isArray(values) || !values.length || values.length > MAX_MEMBERS) return null;
      const selected = new Set<string>();
      for (const value of values as unknown[]) {
        if (typeof value !== "string" || selected.has(value)) return null;
        const allowed =
          (type === "multi_choice" && options?.has(value)) ||
          (type === "multi_lookup" && isLookupId(value));
        if (!allowed || !context.spendOperand(value)) return null;
        selected.add(value);
      }
      return { op, ...reference, values: [...selected] };
    }
    if (op === "includes" && hasOnly(raw, [...keys, "op", "value"])) {
      const { value } = raw;
      if (typeof value !== "string") return null;
      const isSelectable =
        (type === "multi_choice" && options?.has(value)) ||
        (type === "multi_lookup" && isLookupId(value));
      if (!isSelectable) return null;
      return context.spendOperand(value) ? { op, ...reference, value } : null;
    }
    if (op === "in" && hasOnly(raw, [...keys, "op", "values"])) {
      const values = raw.values;
      if (!Array.isArray(values) || values.length === 0 || values.length > MAX_MEMBERS) return null;

      const members: ScalarAnswer[] = [];
      for (const member of values as unknown[]) {
        const value = operand(member);
        if (value === null || !context.spendOperand(value)) return null;
        members.push(value);
      }
      return { op, ...reference, values: members };
    }
    if (isComparison(op) && hasOnly(raw, [...keys, "op", "value"])) {
      if (
        type !== "number" &&
        type !== "decimal" &&
        type !== "rating" &&
        !isChronologicalFormat(type)
      )
        return null;

      const value =
        type === "rating" && typeof raw.value === "number" && Number.isFinite(raw.value)
          ? raw.value
          : operand(raw.value);
      if (typeof value !== "number" && typeof value !== "string") return null;
      return context.spendOperand(value) ? { op, ...reference, value } : null;
    }

    const equals = operand(raw.equals);
    if (hasOnly(raw, [...keys, "equals"]) && equals !== null) {
      if (
        (usesNewOperators || source !== undefined || decimal || context.chargeLegacyEquality) &&
        !context.spendOperand(equals)
      )
        return null;
      return { ...reference, equals };
    }
    return null;
  }

  return visit(input, 1, root);
}

function chronologicalFormat(value: string): "date" | "time" | undefined {
  if (isFormattedValue("date", value)) return "date";
  if (isFormattedValue("time", value)) return "time";
  return undefined;
}

function compare(answer: unknown, value: string | number): number | undefined {
  if (typeof value === "string") {
    const format = chronologicalFormat(value);
    if (!format) return compareDecimalValues(answer, value);
    if (typeof answer !== "string" || !isFormattedValue(format, answer)) return undefined;
    if (answer < value) return -1;
    if (answer > value) return 1;
    return 0;
  }
  if (typeof answer !== "number" || !Number.isFinite(answer)) return undefined;

  if (answer < value) return -1;
  if (answer > value) return 1;
  return 0;
}

function matchesOrder(order: number, comparison: "eq" | Comparison): boolean {
  switch (comparison) {
    case "eq":
      return order === 0;
    case "lt":
      return order < 0;
    case "lte":
      return order <= 0;
    case "gt":
      return order > 0;
    case "gte":
      return order >= 0;
  }
}

type Match = boolean | undefined;

export interface UnresolvedConditionInput {
  readonly source: "answer" | "context";
  readonly fieldId: string;
}

function unresolvedInput(
  reference: ConditionReference,
  unresolved: UnresolvedConditionInput[] | undefined,
): undefined {
  if (unresolved) {
    const source = reference.source === "context" ? "context" : "answer";
    const fieldId = reference.field;
    if (!unresolved.some((input) => input.source === source && input.fieldId === fieldId)) {
      unresolved.push({ source, fieldId });
    }
  }

  return undefined;
}

function equalAnswer(
  answer: unknown,
  expected: ScalarAnswer,
  decimal: DecimalFormat | undefined,
): boolean {
  if (!decimal) return answer === expected;

  const operand = normalizeDecimal(expected, decimal);
  return operand !== null && answer === operand;
}

function match(
  condition: Condition,
  answers: ReadonlyMap<string, unknown>,
  decimals: ReadonlyMap<string, DecimalFormat>,
  depth: number,
  context?: ConditionValues,
  unresolved?: UnresolvedConditionInput[],
): Match {
  if (depth > MAX_RULE_DEPTH) throw new TypeError("Condition exceeds the allowed depth.");

  function valueOf(reference: ConditionReference): unknown {
    const { source, field } = reference;
    if (source === "context") return context?.host?.values.get(field);
    if (source === "form" || source === "parent")
      return expressionValue(context?.[source]?.answers.get(field));
    return expressionValue(answers.get(reference.field));
  }

  function decimalOf(reference: ConditionReference): DecimalFormat | undefined {
    const { source, field: fieldId } = reference;
    if (source === "parent" || source === "form") return context?.[source]?.decimals.get(fieldId);
    if (source !== "context") return decimals.get(fieldId);
    const field = context?.host?.fields.get(fieldId);
    return field?.type === "decimal" ? field : undefined;
  }

  if (!("op" in condition)) {
    const answer = valueOf(condition);
    if (answer === undefined) return unresolvedInput(condition, unresolved);
    return equalAnswer(answer, condition.equals, decimalOf(condition));
  }

  switch (condition.op) {
    case "all":
    case "any": {
      const decisiveValue = condition.op === "any";
      const inputCount = unresolved?.length ?? 0;
      let missing = false;
      for (const child of condition.conditions) {
        const result = match(child, answers, decimals, depth + 1, context, unresolved);
        if (result === decisiveValue) {
          // A decisive child makes unresolved siblings irrelevant to this group.
          if (unresolved) unresolved.length = inputCount;
          return decisiveValue;
        }
        if (result === undefined) missing = true;
      }
      return missing ? undefined : !decisiveValue;
    }
    case "not": {
      const result = match(condition.condition, answers, decimals, depth + 1, context, unresolved);
      return result === undefined ? undefined : !result;
    }
    case "compare_fields": {
      const left = valueOf(condition.left);
      const right = valueOf(condition.right);
      if (left === undefined || right === undefined) {
        if (left === undefined) unresolvedInput(condition.left, unresolved);
        if (right === undefined) unresolvedInput(condition.right, unresolved);
        return undefined;
      }

      const decimal = decimalOf(condition.left);
      if (condition.comparison === "eq" && !decimal) return left === right;
      let order: number | undefined;
      if (decimal) {
        order = compareDecimalValues(left, right);
      } else if (typeof right === "number" || typeof right === "string") {
        order = compare(left, right);
      }
      return order === undefined ? undefined : matchesOrder(order, condition.comparison);
    }
    case "some_row":
    case "every_row":
    case "no_row": {
      const rows = answers.get(condition.field);
      if (!Array.isArray(rows)) return unresolvedInput({ field: condition.field }, unresolved);
      const rowDecimals = context?.rowDecimals?.get(condition.field) ?? emptyDecimalFormats;
      const decisive = condition.op !== "every_row";
      const inputCount = unresolved?.length ?? 0;
      let missing = false;
      for (const row of rows as unknown[]) {
        if (!isRecord(row) || !isRecord(row.values))
          return unresolvedInput({ field: condition.field }, unresolved);
        const values = new Map(Object.entries(row.values));
        const result = match(
          condition.condition,
          values,
          rowDecimals,
          depth + 1,
          context,
          unresolved,
        );
        if (result === decisive) {
          if (unresolved) unresolved.length = inputCount;
          return condition.op === "some_row";
        }
        if (result === undefined) missing = true;
      }
      return missing ? undefined : condition.op !== "some_row";
    }
    case "present":
      return valueOf(condition) !== undefined;
    case "empty": {
      const answer = valueOf(condition);
      return answer === undefined || answer === "" || (Array.isArray(answer) && !answer.length);
    }
    case "contains":
    case "starts_with":
    case "ends_with": {
      const answer = valueOf(condition);
      if (typeof answer !== "string") return unresolvedInput(condition, unresolved);
      if (condition.op === "contains") return answer.includes(condition.value);
      if (condition.op === "starts_with") return answer.startsWith(condition.value);
      return answer.endsWith(condition.value);
    }
    case "between": {
      const answer = valueOf(condition);
      const lower = compare(answer, condition.min);
      const upper = compare(answer, condition.max);
      if (lower === undefined || upper === undefined) return unresolvedInput(condition, unresolved);
      return lower >= 0 && upper <= 0;
    }
    case "size_between": {
      const answer = valueOf(condition);
      if (typeof answer !== "string" && !Array.isArray(answer))
        return unresolvedInput(condition, unresolved);
      const size = typeof answer === "string" ? Array.from(answer).length : answer.length;
      return size >= condition.min && size <= condition.max;
    }
    case "includes_any":
    case "includes_all": {
      const answer = valueOf(condition);
      if (!Array.isArray(answer)) return unresolvedInput(condition, unresolved);
      const matches = (value: string) => answer.includes(value);
      return condition.op === "includes_any"
        ? condition.values.some(matches)
        : condition.values.every(matches);
    }
    case "includes": {
      const answer = valueOf(condition);
      if (!Array.isArray(answer)) return unresolvedInput(condition, unresolved);
      return answer.includes(condition.value);
    }
    case "in": {
      const answer = valueOf(condition);
      if (answer === undefined) return unresolvedInput(condition, unresolved);
      const decimal = decimalOf(condition);
      return condition.values.some((value) => equalAnswer(answer, value, decimal));
    }
    default: {
      const answer = valueOf(condition);
      const order = compare(answer, condition.value);
      if (order === undefined) return unresolvedInput(condition, unresolved);

      return matchesOrder(order, condition.op);
    }
  }
}

export function evaluateCondition(
  condition: Condition,
  answers: ReadonlyMap<string, unknown>,
  decimals: ReadonlyMap<string, DecimalFormat>,
  context?: ConditionValues,
  unresolved?: UnresolvedConditionInput[],
): Match {
  return match(condition, answers, decimals, 1, context, unresolved);
}

export function matches(
  condition: Condition,
  answers: ReadonlyMap<string, unknown>,
  decimals: ReadonlyMap<string, DecimalFormat>,
  context?: ConditionValues,
): boolean {
  return evaluateCondition(condition, answers, decimals, context) === true;
}

const emptyDecimalFormats: ReadonlyMap<string, DecimalFormat> = new Map();

export function parseFormulaCondition(
  input: unknown,
  context: ConditionContext | undefined,
): Condition | null {
  if (!context) return null;
  return parseCondition(input, { ...context, chargeLegacyEquality: true });
}

export function evaluateFormulaCondition(
  condition: Condition,
  answers: ReadonlyMap<string, unknown>,
  context?: ConditionValues,
): Match {
  return evaluateCondition(
    condition,
    answers,
    context?.localDecimals ?? context?.form?.decimals ?? emptyDecimalFormats,
    context,
  );
}
