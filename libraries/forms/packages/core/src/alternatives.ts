import { evaluateFormulaCondition, parseFormulaCondition } from "./condition.ts";
import type { Condition, ConditionContext, ConditionValues } from "./condition.ts";
import { hasOnly, isRecord } from "./fields.ts";
import { FORMS_LIMITS } from "./limits.ts";

export interface Coalesce<T> {
  readonly op: "coalesce";
  readonly values: readonly T[];
}
export interface Switch<T> {
  readonly op: "switch";
  readonly cases: readonly { readonly when: Condition; readonly value: T }[];
  readonly otherwise: T;
}

export function parseAlternatives<T>(
  node: Record<string, unknown>,
  conditions: ConditionContext | undefined,
  parse: (input: unknown) => T | null,
): Coalesce<T> | Switch<T> | null {
  if (node.op === "coalesce") {
    const { values } = node;
    if (
      !hasOnly(node, ["op", "values"]) ||
      !Array.isArray(values) ||
      values.length < 2 ||
      values.length >= FORMS_LIMITS.formulaNodes
    )
      return null;
    const parsed: T[] = [];
    for (const item of values as unknown[]) {
      const value = parse(item);
      if (value === null) return null;
      parsed.push(value);
    }
    return { op: "coalesce", values: parsed };
  }
  const { cases } = node;
  if (
    !hasOnly(node, ["op", "cases", "otherwise"]) ||
    !Array.isArray(cases) ||
    !cases.length ||
    cases.length >= FORMS_LIMITS.formulaNodes
  )
    return null;
  const parsed: { when: Condition; value: T }[] = [];
  for (const item of cases as unknown[]) {
    if (!isRecord(item) || !hasOnly(item, ["when", "value"])) return null;
    const when = parseFormulaCondition(item.when, conditions);
    if (!when) return null;
    const value = parse(item.value);
    if (value === null) return null;
    parsed.push({ when, value });
  }
  const otherwise = parse(node.otherwise);
  if (otherwise === null) return null;
  return { op: "switch", cases: parsed, otherwise };
}

export function chooseCase<T>(
  formula: Switch<T>,
  answers: ReadonlyMap<string, unknown>,
  context?: ConditionValues,
): T | undefined {
  for (const branch of formula.cases) {
    const result = evaluateFormulaCondition(branch.when, answers, context);
    if (result === undefined) return undefined;
    if (result) return branch.value;
  }
  return formula.otherwise;
}
