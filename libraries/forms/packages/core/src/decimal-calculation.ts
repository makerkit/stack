import { chooseCase, parseAlternatives } from "./alternatives.ts";
import type { Coalesce, Switch } from "./alternatives.ts";
import { FORMS_LIMITS } from "./limits.ts";
import { evaluateFormulaCondition, parseFormulaCondition } from "./condition.ts";
import type { Condition, ConditionContext, ConditionValues } from "./condition.ts";
import {
  alignDecimal,
  divideDecimal,
  fitDecimal,
  isDecimalRounding,
  parseDecimalFormat,
  readDecimalValue,
} from "./decimal.ts";
import type { DecimalFormat, DecimalRounding, DecimalValue } from "./decimal.ts";
import { hasOnly, isFieldId, isRecord, parseField } from "./fields.ts";
import type { AnswerValue } from "./fields.ts";

import type { RepeatGroups, RepeatCount, RepeatStatistic, RepeatSum } from "./repeat.ts";

const MAX_DEPTH = FORMS_LIMITS.formulaDepth;
const MAX_NODES = FORMS_LIMITS.formulaNodes;

type Operator = "add" | "subtract" | "multiply";

interface Rounding {
  readonly scale: number;
  readonly rounding: DecimalRounding;
}

function parseRounding(node: Record<string, unknown>): Rounding | null {
  const format = parseDecimalFormat(38, node.scale);
  if (!format || !isDecimalRounding(node.rounding)) return null;

  return { scale: format.scale, rounding: node.rounding };
}

export type DecimalFormula =
  | Coalesce<DecimalFormula>
  | Switch<DecimalFormula>
  | { readonly op: "value"; readonly value: string }
  | { readonly op: "field"; readonly field: string }
  | { readonly op: "fallback"; readonly value: DecimalFormula; readonly otherwise: DecimalFormula }
  | {
      readonly op: "if";
      readonly when: Condition;
      readonly value: DecimalFormula;
      readonly otherwise: DecimalFormula;
    }
  | RepeatStatistic
  | RepeatSum
  | RepeatCount
  | { readonly op: Operator; readonly left: DecimalFormula; readonly right: DecimalFormula }
  | ({
      readonly op: "divide";
      readonly left: DecimalFormula;
      readonly right: DecimalFormula;
    } & Rounding)
  | { readonly op: "abs"; readonly value: DecimalFormula }
  | { readonly op: "modulo"; readonly left: DecimalFormula; readonly right: DecimalFormula }
  | ({ readonly op: "round"; readonly value: DecimalFormula } & Rounding);

export interface CalculatedDecimalField extends DecimalFormat {
  readonly type: "calculated_decimal";
  readonly id: string;
  readonly label: string;
  readonly formula: DecimalFormula;
}

interface DecimalReferences {
  readonly decimals: ReadonlyMap<string, DecimalFormat>;
  readonly groups: RepeatGroups;
  readonly conditions?: ConditionContext;
}

function parseFormula(input: unknown, references: DecimalReferences): DecimalFormula | null {
  let remaining: number = MAX_NODES;

  function visit(node: unknown, depth: number): DecimalFormula | null {
    if (depth > MAX_DEPTH || remaining === 0 || !isRecord(node)) return null;
    remaining -= 1;

    const { op, field, value } = node;
    switch (op) {
      case "value": {
        if (!hasOnly(node, ["op", "value"]) || typeof value !== "string") return null;

        const literal = readDecimalValue(value);
        if (
          !literal ||
          literal.scale > 38 ||
          !fitDecimal(literal, { precision: 38, scale: literal.scale })
        ) {
          return null;
        }
        return { op, value };
      }
      case "field":
        if (
          !hasOnly(node, ["op", "field"]) ||
          !isFieldId(field) ||
          !references.decimals.has(field)
        ) {
          return null;
        }
        return { op, field };
      case "min":
      case "max":
      case "average":
      case "distinct_count":
      case "count":
      case "sum":
        return references.groups.parse(node, "decimal", references.conditions);
      case "coalesce":
      case "switch":
        return parseAlternatives(node, references.conditions, (child) => visit(child, depth + 1));
      case "if": {
        if (!hasOnly(node, ["op", "when", "value", "otherwise"])) return null;

        const when = parseFormulaCondition(node.when, references.conditions);
        if (!when) return null;

        const selected = visit(node.value, depth + 1);
        const otherwise = visit(node.otherwise, depth + 1);
        if (!selected || !otherwise) return null;

        return { op: "if", when, value: selected, otherwise };
      }
      case "fallback": {
        if (!hasOnly(node, ["op", "value", "otherwise"])) return null;

        const primary = visit(value, depth + 1);
        const otherwise = visit(node.otherwise, depth + 1);
        if (!primary || !otherwise) return null;

        return { op, value: primary, otherwise };
      }
      case "abs": {
        if (!hasOnly(node, ["op", "value"])) return null;
        const operand = visit(value, depth + 1);
        return operand ? { op, value: operand } : null;
      }
      case "round": {
        if (!hasOnly(node, ["op", "value", "scale", "rounding"])) return null;

        const rounding = parseRounding(node);
        const operand = visit(value, depth + 1);
        if (!rounding || !operand) return null;

        return { op, value: operand, ...rounding };
      }
      case "divide": {
        if (!hasOnly(node, ["op", "left", "right", "scale", "rounding"])) return null;

        const rounding = parseRounding(node);
        const left = visit(node.left, depth + 1);
        const right = visit(node.right, depth + 1);
        if (!rounding || !left || !right) return null;

        return { op, left, right, ...rounding };
      }
      case "modulo":
      case "add":
      case "subtract":
      case "multiply": {
        if (!hasOnly(node, ["op", "left", "right"])) return null;

        const left = visit(node.left, depth + 1);
        const right = visit(node.right, depth + 1);
        if (!left || !right) return null;
        return { op, left, right };
      }
      default:
        return null;
    }
  }

  return visit(input, 1);
}

export function parseCalculatedDecimalField(
  input: Record<string, unknown>,
  references: DecimalReferences,
): CalculatedDecimalField | null {
  if (!hasOnly(input, ["id", "label", "type", "precision", "scale", "formula"])) return null;

  const field = parseField({ id: input.id, label: input.label, type: "number" });
  const format = parseDecimalFormat(input.precision, input.scale);
  const formula = parseFormula(input.formula, references);
  if (!field || !format || !formula) return null;

  return { id: field.id, label: field.label, type: "calculated_decimal", ...format, formula };
}

function combine(op: Operator, left: DecimalValue, right: DecimalValue): DecimalValue {
  if (op === "multiply") {
    return { units: left.units * right.units, scale: left.scale + right.scale };
  }

  const scale = Math.max(left.scale, right.scale);
  const a = alignDecimal(left, scale);
  const b = alignDecimal(right, scale);
  return { units: op === "add" ? a + b : a - b, scale };
}

function sumItems(values: readonly (number | string | boolean)[] | null): DecimalValue | null {
  if (!values) return null;

  let total: DecimalValue = { units: 0n, scale: 0 };
  for (const value of values) {
    const amount = readDecimalValue(value);
    if (!amount) return null;

    total = combine("add", total, amount);
  }
  return total;
}

function evaluate(
  formula: DecimalFormula,
  answers: ReadonlyMap<string, AnswerValue>,
  groups: RepeatGroups,
  outOfRange: ReadonlySet<string>,
  context: ConditionValues | undefined,
  depth: number,
): DecimalValue | "out_of_range" | null {
  if (depth > MAX_DEPTH) throw new TypeError("Decimal formula exceeds the allowed depth.");

  switch (formula.op) {
    case "value":
      return readDecimalValue(formula.value);
    case "coalesce": {
      for (const operand of formula.values) {
        const result = evaluate(operand, answers, groups, outOfRange, context, depth + 1);
        if (result !== null) return result;
      }
      return null;
    }
    case "switch": {
      const branch = chooseCase(formula, answers, context);
      return branch ? evaluate(branch, answers, groups, outOfRange, context, depth + 1) : null;
    }
    case "field":
      if (outOfRange.has(formula.field)) return "out_of_range";
      return readDecimalValue(answers.get(formula.field));
    case "count": {
      const result = groups.evaluate(formula, answers, context);
      return result ? { units: BigInt(result.count), scale: 0 } : null;
    }
    case "min":
    case "max":
    case "average":
    case "distinct_count": {
      const result = groups.evaluate(formula, answers, context);
      if (!result) return null;
      if (formula.op === "distinct_count")
        return { units: BigInt(new Set(result.values).size), scale: 0 };
      if (!result.values.length) return null;
      if (formula.op === "average") {
        const total = sumItems(result.values);
        if (!total) return null;
        const count = { units: BigInt(result.values.length), scale: 0 };
        // Never introduce rounding in an exact formula. Use divide(sum,count)
        // with an explicit rounding mode for repeating fractions.
        return divideDecimal(total, count, 38, "exact") ?? "out_of_range";
      }
      let selected: DecimalValue | null = null;
      for (const raw of result.values) {
        const value = readDecimalValue(raw);
        if (!value) return null;
        if (!selected) {
          selected = value;
          continue;
        }
        const diff = combine("subtract", value, selected).units;
        if (formula.op === "min" ? diff < 0n : diff > 0n) selected = value;
      }
      return selected;
    }
    case "sum":
      return sumItems(groups.evaluate(formula, answers, context)?.values ?? null);
    case "if": {
      const result = evaluateFormulaCondition(formula.when, answers, context);
      if (result === undefined) return null;

      const branch = result ? formula.value : formula.otherwise;
      return evaluate(branch, answers, groups, outOfRange, context, depth + 1);
    }
    case "fallback": {
      const result = evaluate(formula.value, answers, groups, outOfRange, context, depth + 1);
      return result ?? evaluate(formula.otherwise, answers, groups, outOfRange, context, depth + 1);
    }
    case "abs": {
      const operand = evaluate(formula.value, answers, groups, outOfRange, context, depth + 1);
      if (!operand || operand === "out_of_range") return operand;
      return operand.units < 0n ? { ...operand, units: -operand.units } : operand;
    }
    case "round": {
      const value = evaluate(formula.value, answers, groups, outOfRange, context, depth + 1);
      if (!value || value === "out_of_range") return value;

      const one = { units: 1n, scale: 0 };
      return divideDecimal(value, one, formula.scale, formula.rounding) ?? "out_of_range";
    }
    default: {
      const left = evaluate(formula.left, answers, groups, outOfRange, context, depth + 1);
      if (left === "out_of_range") return left;

      const right = evaluate(formula.right, answers, groups, outOfRange, context, depth + 1);
      if (right === "out_of_range") return right;

      if (!left || !right) return null;
      if (formula.op === "modulo") {
        if (right.units === 0n) return "out_of_range";
        const scale = Math.max(left.scale, right.scale);
        return { units: alignDecimal(left, scale) % alignDecimal(right, scale), scale };
      }
      if (formula.op === "divide") {
        return divideDecimal(left, right, formula.scale, formula.rounding) ?? "out_of_range";
      }
      return combine(formula.op, left, right);
    }
  }
}

export function evaluateDecimal(
  field: CalculatedDecimalField,
  answers: ReadonlyMap<string, AnswerValue>,
  groups: RepeatGroups,
  outOfRange: ReadonlySet<string>,
  context?: ConditionValues,
):
  | { readonly status: "value"; readonly value: string }
  | { readonly status: "incomplete" | "out_of_range" } {
  const result = evaluate(field.formula, answers, groups, outOfRange, context, 1);
  if (result === "out_of_range") return { status: "out_of_range" };
  if (!result) return { status: "incomplete" };

  const fitted = fitDecimal(result, field);
  if (fitted === null) return { status: "out_of_range" };

  return { status: "value", value: fitted };
}
