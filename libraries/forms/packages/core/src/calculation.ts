import { expressionValue } from "./custom.ts";
import { chooseCase, parseAlternatives } from "./alternatives.ts";
import type { Coalesce, Switch } from "./alternatives.ts";
import { FORMS_LIMITS } from "./limits.ts";
import { evaluateFormulaCondition, parseFormulaCondition } from "./condition.ts";
import type { Condition, ConditionContext, ConditionValues } from "./condition.ts";
import { isFormattedValue, isStringFormat } from "./formatted-value.ts";
import type { RepeatGroups, RepeatCount, RepeatStatistic, RepeatSum } from "./repeat.ts";
import {
  checkFieldValue,
  hasOnly,
  isFieldId,
  isRecord,
  isScalarAnswer,
  parseField,
} from "./fields.ts";
import type { AnswerValue, FieldType, RatingField, ScalarAnswer } from "./fields.ts";

const MAX_DEPTH = FORMS_LIMITS.formulaDepth;
const MAX_NODES = FORMS_LIMITS.formulaNodes;

type BinaryOperator = "add" | "subtract" | "multiply" | "divide" | "modulo";

export type Formula =
  | Coalesce<Formula>
  | Switch<Formula>
  | { readonly op: "abs" | "floor" | "ceiling" | "round"; readonly value: Formula }
  | { readonly op: "value"; readonly value: number }
  | { readonly op: "days_between"; readonly start: string; readonly end: string }
  | { readonly op: "text_length"; readonly field: string }
  | { readonly op: "field"; readonly field: string }
  | { readonly op: "fallback"; readonly value: Formula; readonly otherwise: Formula }
  | {
      readonly op: "if";
      readonly when: Condition;
      readonly value: Formula;
      readonly otherwise: Formula;
    }
  | RepeatStatistic
  | RepeatSum
  | RepeatCount
  | { readonly op: "match"; readonly field: string; readonly equals: ScalarAnswer }
  | {
      readonly op: BinaryOperator;
      readonly left: Formula;
      readonly right: Formula;
    };

export interface CalculatedField {
  readonly type: "calculated";
  readonly id: string;
  readonly label: string;
  readonly formula: Formula;
}

export interface FormulaReferences {
  readonly numbers: ReadonlySet<string>;
  readonly groups: RepeatGroups;
  readonly conditions?: ConditionContext;
  readonly ifConditions?: ConditionContext;
  readonly matchFields?: ReadonlyMap<string, FieldType>;
  readonly ratings?: ReadonlyMap<string, RatingField>;
  readonly choices?: ReadonlyMap<string, ReadonlySet<string>>;
}

export function parseFormula(input: unknown, references: FormulaReferences): Formula | null {
  let remaining: number = MAX_NODES;

  function visit(node: unknown, depth: number): Formula | null {
    if (depth > MAX_DEPTH || remaining <= 0 || !isRecord(node)) return null;

    remaining -= 1;
    switch (node.op) {
      case "value": {
        if (!hasOnly(node, ["op", "value"])) return null;
        if (typeof node.value !== "number" || !Number.isFinite(node.value)) return null;
        return { op: "value", value: node.value };
      }
      case "days_between": {
        const { start, end } = node;
        if (!hasOnly(node, ["op", "start", "end"]) || !isFieldId(start) || !isFieldId(end))
          return null;
        const types = references.conditions?.earlier;
        if (types?.get(start) !== "date" || types.get(end) !== "date") return null;
        return { op: "days_between", start, end };
      }
      case "text_length": {
        if (!hasOnly(node, ["op", "field"]) || !isFieldId(node.field)) return null;
        if (references.conditions?.earlier.get(node.field) !== "text") return null;
        return { op: "text_length", field: node.field };
      }
      case "field": {
        if (!hasOnly(node, ["op", "field"])) return null;
        if (!isFieldId(node.field) || !references.numbers.has(node.field)) return null;
        return { op: "field", field: node.field };
      }
      case "match": {
        if (!references.matchFields || !hasOnly(node, ["op", "field", "equals"])) return null;
        if (!isFieldId(node.field) || !isScalarAnswer(node.equals)) return null;

        const type = references.matchFields.get(node.field);
        let expected: string | undefined = type;
        if (type === "text" || type === "choice" || isStringFormat(type)) {
          expected = "string";
        } else if (type === "rating") {
          expected = "number";
        }
        if (typeof node.equals !== expected) return null;
        if (type === "rating") {
          const field = references.ratings?.get(node.field);
          if (!field || "error" in checkFieldValue(field, node.equals)) return null;
        }
        if (isStringFormat(type)) {
          if (typeof node.equals !== "string" || !isFormattedValue(type, node.equals)) return null;
        }
        if (type === "choice") {
          if (typeof node.equals !== "string") return null;

          const options = references.choices?.get(node.field);
          if (!options?.has(node.equals)) return null;
        }

        return { op: "match", field: node.field, equals: node.equals };
      }
      case "min":
      case "max":
      case "average":
      case "distinct_count":
      case "count":
      case "sum":
        return references.groups.parse(node, "number", references.conditions);
      case "coalesce":
      case "switch":
        return parseAlternatives(node, references.ifConditions ?? references.conditions, (child) =>
          visit(child, depth + 1),
        );
      case "if": {
        if (!hasOnly(node, ["op", "when", "value", "otherwise"])) return null;

        const when = parseFormulaCondition(
          node.when,
          references.ifConditions ?? references.conditions,
        );
        if (!when) return null;

        const selected = visit(node.value, depth + 1);
        const otherwise = visit(node.otherwise, depth + 1);
        if (!selected || !otherwise) return null;

        return { op: "if", when, value: selected, otherwise };
      }
      case "fallback": {
        if (!hasOnly(node, ["op", "value", "otherwise"])) return null;

        const value = visit(node.value, depth + 1);
        const otherwise = visit(node.otherwise, depth + 1);
        if (!value || !otherwise) return null;

        return { op: "fallback", value, otherwise };
      }
      case "abs":
      case "round":
      case "floor":
      case "ceiling": {
        if (!hasOnly(node, ["op", "value"])) return null;
        const operand = visit(node.value, depth + 1);
        return operand ? { op: node.op, value: operand } : null;
      }
      case "divide":
      case "modulo":
      case "add":
      case "subtract":
      case "multiply": {
        if (!hasOnly(node, ["op", "left", "right"])) return null;

        const left = visit(node.left, depth + 1);
        const right = visit(node.right, depth + 1);
        if (!left || !right) return null;

        return { op: node.op, left, right };
      }
      default:
        return null;
    }
  }

  return visit(input, 1);
}

export function parseCalculatedField(
  input: Record<string, unknown>,
  references: FormulaReferences,
): CalculatedField | null {
  if (!hasOnly(input, ["id", "label", "type", "formula"])) return null;

  const field = parseField({ id: input.id, label: input.label, type: "number" });
  const formula = parseFormula(input.formula, references);
  if (!field || !formula) return null;

  return { id: field.id, label: field.label, type: "calculated", formula };
}

type Calculation =
  | { readonly status: "value"; readonly value: number }
  | { readonly status: "incomplete" | "out_of_range" };

function numericResult(value: number): Calculation {
  if (!Number.isFinite(value)) return { status: "out_of_range" };

  // JSON round-trips negative zero as zero.
  return { status: "value", value: value === 0 ? 0 : value };
}

function sumItems(values: readonly (number | string | boolean)[] | null): Calculation {
  if (!values) return { status: "incomplete" };

  let total = 0;
  for (const amount of values) {
    if (typeof amount !== "number") return { status: "incomplete" };

    total += amount;
    if (!Number.isFinite(total)) return { status: "out_of_range" };
  }
  return numericResult(total);
}

function combine(operator: BinaryOperator, left: number, right: number): number {
  switch (operator) {
    case "add":
      return left + right;
    case "subtract":
      return left - right;
    case "multiply":
      return left * right;
    case "divide":
      return left / right;
    case "modulo":
      return left % right;
  }
}

export function evaluateFormula(
  formula: Formula,
  answers: ReadonlyMap<string, AnswerValue>,
  outOfRange: ReadonlySet<string>,
  repeatGroups: RepeatGroups,
  context?: ConditionValues,
  depth = 1,
): Calculation {
  if (depth > MAX_DEPTH) throw new TypeError("Formula exceeds the allowed depth.");

  switch (formula.op) {
    case "value":
      return numericResult(formula.value);
    case "coalesce": {
      for (const operand of formula.values) {
        const result = evaluateFormula(
          operand,
          answers,
          outOfRange,
          repeatGroups,
          context,
          depth + 1,
        );
        if (result.status !== "incomplete") return result;
      }
      return { status: "incomplete" };
    }
    case "switch": {
      const branch = chooseCase(formula, answers, context);
      if (!branch) return { status: "incomplete" };
      return evaluateFormula(branch, answers, outOfRange, repeatGroups, context, depth + 1);
    }
    case "days_between": {
      const start = answers.get(formula.start);
      const end = answers.get(formula.end);
      if (typeof start !== "string" || typeof end !== "string") return { status: "incomplete" };
      // Date-only values are validated ISO calendar days. UTC avoids host DST transitions.
      return numericResult(
        (Date.parse(end + "T00:00:00Z") - Date.parse(start + "T00:00:00Z")) / 86_400_000,
      );
    }
    case "text_length": {
      const text = expressionValue(answers.get(formula.field));
      if (typeof text !== "string") return { status: "incomplete" };
      return numericResult(Array.from(text).length);
    }
    case "field": {
      if (outOfRange.has(formula.field)) return { status: "out_of_range" };

      const value = expressionValue(answers.get(formula.field));
      if (typeof value !== "number") return { status: "incomplete" };

      return numericResult(value);
    }
    case "match": {
      const answer = expressionValue(answers.get(formula.field));
      if (answer === undefined) return { status: "incomplete" };

      return { status: "value", value: answer === formula.equals ? 1 : 0 };
    }
    case "count": {
      const result = repeatGroups.evaluate(formula, answers, context);
      return result ? { status: "value", value: result.count } : { status: "incomplete" };
    }
    case "min":
    case "max":
    case "average":
    case "distinct_count": {
      const result = repeatGroups.evaluate(formula, answers, context);
      if (!result) return { status: "incomplete" };
      if (formula.op === "distinct_count") return numericResult(new Set(result.values).size);
      const numbers = result.values;
      if (!numbers.length || !numbers.every((value) => typeof value === "number"))
        return { status: "incomplete" };
      if (formula.op === "min") return numericResult(Math.min(...numbers));
      if (formula.op === "max") return numericResult(Math.max(...numbers));
      const total = sumItems(numbers);
      return total.status === "value" ? numericResult(total.value / numbers.length) : total;
    }
    case "abs":
    case "floor":
    case "ceiling":
    case "round": {
      const result = evaluateFormula(
        formula.value,
        answers,
        outOfRange,
        repeatGroups,
        context,
        depth + 1,
      );
      if (result.status !== "value") return result;
      const operation = formula.op === "ceiling" ? Math.ceil : Math[formula.op];
      return numericResult(operation(result.value));
    }
    case "sum":
      return sumItems(repeatGroups.evaluate(formula, answers, context)?.values ?? null);
    case "if": {
      const result = evaluateFormulaCondition(formula.when, answers, context);
      if (result === undefined) return { status: "incomplete" };

      const branch = result ? formula.value : formula.otherwise;
      return evaluateFormula(branch, answers, outOfRange, repeatGroups, context, depth + 1);
    }
    case "fallback": {
      const result = evaluateFormula(
        formula.value,
        answers,
        outOfRange,
        repeatGroups,
        context,
        depth + 1,
      );
      if (result.status !== "incomplete") return result;

      return evaluateFormula(
        formula.otherwise,
        answers,
        outOfRange,
        repeatGroups,
        context,
        depth + 1,
      );
    }
    default: {
      const left = evaluateFormula(
        formula.left,
        answers,
        outOfRange,
        repeatGroups,
        context,
        depth + 1,
      );
      if (left.status === "out_of_range") return left;

      const right = evaluateFormula(
        formula.right,
        answers,
        outOfRange,
        repeatGroups,
        context,
        depth + 1,
      );
      if (right.status === "out_of_range") return right;

      if (left.status !== "value") return left;
      if (right.status !== "value") return right;
      return numericResult(combine(formula.op, left.value, right.value));
    }
  }
}
