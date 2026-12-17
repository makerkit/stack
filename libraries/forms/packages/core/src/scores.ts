import { listRepeatGroups } from "./repeat.ts";
import { evaluateFormula, parseFormula } from "./calculation.ts";
import type { Formula, FormulaReferences } from "./calculation.ts";
import { matches, parseCondition } from "./condition.ts";
import type { Condition, ConditionContext } from "./condition.ts";
import { conditionValues, respondentContextSchema } from "./context.ts";
import type { ContextValues } from "./context.ts";
import type { Definition, FlowDefinition } from "./definition.ts";
import type { DecimalFormat } from "./decimal.ts";
import { hasOnly, isFieldId, isRecord } from "./fields.ts";
import type { Answers, Checked, FieldType } from "./fields.ts";

const MAX_SCORES = 32;
const MAX_PRIVATE_OUTCOME_RULES = 32;

export interface Score {
  readonly id: string;
  readonly formula: Formula;
}

export type PrivateScores = Readonly<Record<string, number>>;

export interface PrivateOutcomeRule {
  readonly when: Condition;
  readonly outcomeId: string;
}

export function parseScores(
  input: unknown,
  references: FormulaReferences,
  fieldIds: ReadonlySet<string>,
): Checked<readonly Score[]> {
  if (!Array.isArray(input) || input.length > MAX_SCORES) {
    return { ok: false, issues: [{ code: "invalid", path: ["privateScores"] }] };
  }

  const ids = new Set(fieldIds);
  const numericReferences = new Set(references.numbers);
  const conditionalFields = new Map(references.conditions?.earlier);
  const ifConditions = references.conditions && {
    ...references.conditions,
    earlier: conditionalFields,
  };
  const scores: Score[] = [];

  for (const [index, raw] of (input as unknown[]).entries()) {
    const path = ["privateScores", String(index)];
    if (!isRecord(raw) || !isFieldId(raw.id)) {
      return { ok: false, issues: [{ code: "invalid", path }] };
    }
    if (!hasOnly(raw, ["id", "formula"])) {
      return { ok: false, issues: [{ code: "invalid", path }] };
    }
    if (ids.has(raw.id)) {
      return { ok: false, issues: [{ code: "duplicate", path: [...path, "id"] }] };
    }

    const formula = parseFormula(raw.formula, {
      ...references,
      numbers: numericReferences,
      ...(ifConditions && { ifConditions }),
    });
    if (!formula) {
      return { ok: false, issues: [{ code: "invalid", path: [...path, "formula"] }] };
    }
    ids.add(raw.id);
    numericReferences.add(raw.id);
    conditionalFields.set(raw.id, "number");
    scores.push({ id: raw.id, formula });
  }

  return { ok: true, value: scores };
}

export function parsePrivateOutcomeRules(
  input: unknown,
  scores: readonly Score[],
  outcomeIds: ReadonlySet<string>,
  spendOperand: ConditionContext["spendOperand"],
): Checked<readonly PrivateOutcomeRule[]> {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_PRIVATE_OUTCOME_RULES) {
    return { ok: false, issues: [{ code: "invalid", path: ["privateOutcomeRules"] }] };
  }

  const earlier = new Map<string, FieldType>(scores.map(({ id }) => [id, "number"]));
  const scope: ConditionContext = {
    earlier,
    ratings: new Map(),
    decimals: new Map(),
    choiceOptions: new Map(),
    spendOperand,
    chargeLegacyEquality: true,
  };
  const rules: PrivateOutcomeRule[] = [];
  for (const [index, raw] of (input as unknown[]).entries()) {
    const path = ["privateOutcomeRules", String(index)];
    if (!isRecord(raw) || !hasOnly(raw, ["when", "outcomeId"])) {
      return { ok: false, issues: [{ code: "invalid", path }] };
    }

    if (!isFieldId(raw.outcomeId) || !outcomeIds.has(raw.outcomeId)) {
      return { ok: false, issues: [{ code: "invalid", path: [...path, "outcomeId"] }] };
    }

    const when = parseCondition(raw.when, scope);
    if (!when) return { ok: false, issues: [{ code: "invalid", path: [...path, "when"] }] };

    rules.push({ when, outcomeId: raw.outcomeId });
  }

  return { ok: true, value: rules };
}

export function evaluatePrivateOutcome(
  definition: Definition,
  scores: PrivateScores,
): string | undefined {
  if (definition.formatVersion !== 2 || !definition.privateOutcomeRules?.length) return undefined;

  const operands = new Map(Object.entries(scores));
  const decimals = new Map<string, DecimalFormat>();
  const matched = definition.privateOutcomeRules.find((rule) =>
    matches(rule.when, operands, decimals),
  );
  return matched?.outcomeId;
}

/** The caller has projected answers through the active flow. */
export function scoreActiveAnswers(
  definition: FlowDefinition,
  answers: Answers,
  values: ContextValues,
): PrivateScores {
  if (!definition.privateScores?.length) return {};

  // Row predicates read earlier scores through the same form scope as formulas.
  const operands = new Map(Object.entries(answers));
  const context = conditionValues(definition, values, operands);
  const scores: Record<string, number> = {};
  const outOfRange = new Set<string>();
  const repeatGroups = listRepeatGroups(definition.steps);
  for (const score of definition.privateScores) {
    const result = evaluateFormula(score.formula, operands, outOfRange, repeatGroups, context);
    if (result.status !== "value") {
      if (result.status === "out_of_range") outOfRange.add(score.id);
      continue;
    }

    scores[score.id] = result.value;
    operands.set(score.id, result.value);
  }
  return scores;
}

export function projectRespondentDefinition(definition: Definition): Definition {
  if (definition.formatVersion === 1) return definition;

  return {
    formatVersion: 2,
    steps: definition.steps,
    ...(definition.context && { context: respondentContextSchema(definition.context) }),
    ...(definition.outcomes && { outcomes: definition.outcomes }),
    ...(definition.defaultOutcome !== undefined && { defaultOutcome: definition.defaultOutcome }),
  };
}
