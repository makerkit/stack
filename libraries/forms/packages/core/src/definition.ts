import { FORMS_LIMITS } from "./limits.ts";
import { parseChecks } from "./checks.ts";
import type { AnswerCheck } from "./checks.ts";
import {
  hasOnly,
  invalidAt,
  isFieldId,
  isRecord,
  MAX_FIELDS,
  parseField,
  validateFlatDefinition,
} from "./fields.ts";
import type { Checked, FieldType, FlatDefinition, Issue, RatingField } from "./fields.ts";

import { parseConditionalField } from "./choice.ts";
import type { ConditionalField } from "./choice.ts";
import { parseContextFields } from "./context.ts";
import type { ContextField } from "./context.ts";
import { conditionIssue, conditionOperandBudget, parseCondition } from "./condition.ts";
import type { Condition, ConditionContext } from "./condition.ts";
import { checkCustomConfig, parseCustomField } from "./custom.ts";
import type { CustomField, CustomFields } from "./custom.ts";
import { parseCalculatedDecimalField } from "./decimal-calculation.ts";
import type { CalculatedDecimalField } from "./decimal-calculation.ts";
import type { DecimalFormat } from "./decimal.ts";
import { parseCalculatedField } from "./calculation.ts";
import type { CalculatedField, FormulaReferences } from "./calculation.ts";
import { parsePrivateOutcomeRules, parseScores } from "./scores.ts";
import type { PrivateOutcomeRule, Score } from "./scores.ts";
import {
  repeatConditionFields,
  RepeatGroups,
  MAX_ANSWER_SLOTS,
  parseRepeatField,
  repeatAnswerSlots,
} from "./repeat.ts";
import type { RepeatField } from "./repeat.ts";
import { parseLayout } from "./layout.ts";
import type { LayoutNode } from "./layout.ts";

const MAX_STEPS = FORMS_LIMITS.steps;
const MAX_BRANCHES = FORMS_LIMITS.branchesPerStep;
const MAX_OUTCOMES = FORMS_LIMITS.outcomes;

type WritableFlowField = (ConditionalField | RepeatField | CustomField) & {
  readonly visibleWhen?: Condition;
  readonly requiredWhen?: Condition;
};

export type FlowField =
  | WritableFlowField
  | ((CalculatedField | CalculatedDecimalField) & {
      readonly visibleWhen?: Condition;
    });

export interface Outcome {
  readonly id: string;
  readonly label: string;
}

export interface Branch {
  readonly when: Condition;
  /** A later step ID, a named outcome, or null to finish with the default. */
  readonly to: string | { readonly outcome: string } | null;
}

export type StepCheck = AnswerCheck;

export interface Step {
  readonly id: string;
  readonly checkpoint?: true;
  readonly fields: readonly FlowField[];
  readonly checks?: readonly StepCheck[];
  /** Display order. Defaults to field order when omitted. */
  readonly layout?: readonly LayoutNode[];
  /** The first matching branch wins. Otherwise proceed to the next step. */
  readonly branches?: readonly Branch[];
}

export interface FlowDefinition {
  readonly formatVersion: 2;
  readonly steps: readonly Step[];
  /** Schema for host-supplied values, separate from respondent answers. */
  readonly context?: readonly ContextField[];
  readonly outcomes?: readonly Outcome[];
  readonly defaultOutcome?: string;
  readonly privateScores?: readonly Score[];
  readonly privateOutcomeRules?: readonly PrivateOutcomeRule[];
}

export type Definition = FlatDefinition | FlowDefinition;

function parseFlowField(
  input: unknown,
  conditions: ConditionContext,
  references: FormulaReferences,
  path: readonly string[],
): Checked<FlowField> {
  if (!isRecord(input)) return invalidAt(path);

  const { visibleWhen, ...rawField } = input;
  let visibility: Condition | undefined;
  if (visibleWhen !== undefined) {
    const condition = parseCondition(visibleWhen, conditions);
    if (!condition) return conditionIssue(visibleWhen, conditions, [...path, "visibleWhen"]);

    visibility = condition;
  }

  if (rawField.type === "calculated_decimal") {
    const field = parseCalculatedDecimalField(rawField, {
      decimals: conditions.decimals,
      groups: references.groups,
      conditions,
    });
    if (!field) return invalidAt(path);

    return { ok: true, value: visibility ? { ...field, visibleWhen: visibility } : field };
  }
  if (rawField.type === "calculated") {
    const field = parseCalculatedField(rawField, references);
    if (!field) return invalidAt(path);

    return { ok: true, value: visibility ? { ...field, visibleWhen: visibility } : field };
  }

  const { requiredWhen, ...writable } = rawField;
  let field: ConditionalField | RepeatField | CustomField | null;
  if (writable.type === "repeat") {
    const repeat = parseRepeatField(writable, conditions, path);
    if (!repeat.ok) return repeat;
    field = repeat.value;
  } else if (writable.type === "custom") {
    field = parseCustomField(writable);
  } else {
    const parsed = parseConditionalField(writable, conditions, path);
    if (!parsed.ok) return parsed;
    field = parsed.value;
  }
  if (!field) return invalidAt(path);

  const result: (ConditionalField | RepeatField | CustomField) & {
    visibleWhen?: Condition;
    requiredWhen?: Condition;
  } = {
    ...field,
  };
  if (visibility) result.visibleWhen = visibility;

  if (requiredWhen !== undefined) {
    const requiredPath = [...path, "requiredWhen"];
    if (field.type === "text" && field.constraints?.maxLength === 0) {
      return invalidAt(requiredPath);
    }

    const condition = parseCondition(requiredWhen, conditions);
    if (!condition) return conditionIssue(requiredWhen, conditions, requiredPath);

    result.requiredWhen = condition;
  }
  return { ok: true, value: result };
}

function parseBranches(
  input: unknown,
  conditions: ConditionContext,
  laterSteps: ReadonlySet<string>,
  outcomes: ReadonlySet<string>,
  path: readonly string[],
): Checked<readonly Branch[]> {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input) || input.length > MAX_BRANCHES) return invalidAt(path);

  const branches: Branch[] = [];
  for (const [index, raw] of (input as unknown[]).entries()) {
    const branchPath = [...path, String(index)];
    if (!isRecord(raw) || !hasOnly(raw, ["when", "to"])) return invalidAt(branchPath);

    const when = parseCondition(raw.when, conditions);
    if (!when) return conditionIssue(raw.when, conditions, [...branchPath, "when"]);

    const { to } = raw;
    if (to === null || (typeof to === "string" && laterSteps.has(to))) {
      branches.push({ when, to });
      continue;
    }

    if (
      !isRecord(to) ||
      !hasOnly(to, ["outcome"]) ||
      !isFieldId(to.outcome) ||
      !outcomes.has(to.outcome)
    ) {
      return invalidAt([...branchPath, "to"]);
    }
    branches.push({ when, to: { outcome: to.outcome } });
  }
  return { ok: true, value: branches };
}

interface RawStep {
  readonly id: string;
  readonly checkpoint?: true;
  readonly fields: readonly unknown[];
  readonly branches: unknown;
  readonly checks: unknown;
  readonly layout: unknown;
}

function parseStepShape(input: unknown): RawStep | null {
  if (
    !isRecord(input) ||
    !isFieldId(input.id) ||
    !hasOnly(input, ["id", "fields", "branches", "checks", "layout", "checkpoint"]) ||
    (input.checkpoint !== undefined && input.checkpoint !== true) ||
    !Array.isArray(input.fields) ||
    input.fields.length > MAX_FIELDS
  ) {
    return null;
  }
  return {
    id: input.id,
    fields: input.fields,
    branches: input.branches,
    checks: input.checks,
    layout: input.layout,
    ...(input.checkpoint && { checkpoint: true }),
  };
}

function parseOutcomes(input: unknown): readonly Outcome[] | null {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_OUTCOMES) return null;

  const outcomes: Outcome[] = [];
  const ids = new Set<string>();
  for (const raw of input as unknown[]) {
    if (!isRecord(raw) || !hasOnly(raw, ["id", "label"])) return null;

    const field = parseField({ type: "text", id: raw.id, label: raw.label });
    if (!field || ids.has(field.id)) return null;

    ids.add(field.id);
    outcomes.push({ id: field.id, label: field.label });
  }
  return outcomes;
}

function validateFlowDefinition(input: Record<string, unknown>): Checked<FlowDefinition> {
  if (
    !hasOnly(input, [
      "formatVersion",
      "steps",
      "privateScores",
      "privateOutcomeRules",
      "context",
      "outcomes",
      "defaultOutcome",
    ]) ||
    !Array.isArray(input.steps) ||
    input.steps.length === 0 ||
    input.steps.length > MAX_STEPS
  ) {
    return invalidAt(["steps"]);
  }

  const contextFields = input.context === undefined ? [] : parseContextFields(input.context);
  if (!contextFields) return invalidAt(["context"]);

  const outcomes = parseOutcomes(input.outcomes);
  if (!outcomes) return invalidAt(["outcomes"]);

  const outcomeIds = new Set(outcomes.map((outcome) => outcome.id));
  const { defaultOutcome } = input;
  if (
    defaultOutcome !== undefined &&
    (!isFieldId(defaultOutcome) || !outcomeIds.has(defaultOutcome))
  ) {
    return invalidAt(["defaultOutcome"]);
  }

  const rawSteps: RawStep[] = [];
  const stepIds = new Set<string>();
  let fieldCount = 0;
  for (const [index, raw] of (input.steps as unknown[]).entries()) {
    const step = parseStepShape(raw);
    if (!step) return invalidAt(["steps", String(index)]);
    if (stepIds.has(step.id)) {
      return { ok: false, issues: [{ code: "duplicate", path: ["steps", String(index), "id"] }] };
    }

    fieldCount += step.fields.length;
    if (fieldCount > MAX_FIELDS) return invalidAt(["steps"]);

    rawSteps.push(step);
    stepIds.add(step.id);
  }

  const earlierFields = new Map<string, FieldType>();
  const fieldIds = new Set<string>();
  const earlierNumbers = new Set<string>();
  const earlierGroups = new Map<string, RepeatField>();
  const rows = new Map<string, ReturnType<typeof repeatConditionFields>>();
  const decimals = new Map<string, DecimalFormat>();
  const ratings = new Map<string, RatingField>();
  const choiceOptions = new Map<string, ReadonlySet<string>>();
  const conditions = {
    rows,
    earlier: earlierFields,
    contextFields: new Map(contextFields.map((field) => [field.id, field])),
    choiceOptions,
    ratings,
    decimals,
    spendOperand: conditionOperandBudget(),
  };
  const references = {
    numbers: earlierNumbers,
    groups: new RepeatGroups(earlierGroups),
    conditions,
  };
  let answerSlots = 0;
  const steps: Step[] = [];
  for (const [index, raw] of rawSteps.entries()) {
    stepIds.delete(raw.id);
    const fields: FlowField[] = [];
    for (const [fieldIndex, rawField] of raw.fields.entries()) {
      const path = ["steps", String(index), "fields", String(fieldIndex)];
      const parsed = parseFlowField(rawField, conditions, references, path);
      if (!parsed.ok) return parsed;
      const field = parsed.value;
      if (fieldIds.has(field.id)) {
        return { ok: false, issues: [{ code: "duplicate", path: [...path, "id"] }] };
      }

      fields.push(field);
      fieldIds.add(field.id);

      if (field.type === "repeat") {
        answerSlots += repeatAnswerSlots(field);

        earlierGroups.set(field.id, field);
        rows.set(field.id, repeatConditionFields(field));
      } else if (field.type === "calculated") {
        earlierNumbers.add(field.id);
        earlierFields.set(field.id, "number");
      } else if (field.type === "calculated_decimal") {
        earlierFields.set(field.id, "decimal");
        decimals.set(field.id, field);
      } else if (field.type === "custom") {
        if (field.projection) earlierFields.set(field.id, field.projection);
        if (field.projection === "number") earlierNumbers.add(field.id);
        answerSlots += 1;
      } else {
        answerSlots += 1;
        earlierFields.set(field.id, field.type);

        if (field.type === "number" || field.type === "rating") earlierNumbers.add(field.id);
        if (field.type === "decimal") decimals.set(field.id, field);
        if (field.type === "rating") ratings.set(field.id, field);
        if (field.type === "choice" || field.type === "multi_choice") {
          choiceOptions.set(field.id, new Set(field.options.map((option) => option.id)));
        }
      }
      if (answerSlots > MAX_ANSWER_SLOTS) {
        return invalidAt(path);
      }
    }

    const branches = parseBranches(raw.branches, conditions, stepIds, outcomeIds, [
      "steps",
      String(index),
      "branches",
    ]);
    if (!branches.ok) return branches;
    const checks =
      raw.checks === undefined
        ? undefined
        : parseChecks(raw.checks, conditions, fields, ["steps", String(index), "checks"]);
    if (checks && !checks.ok) return checks;

    const step: Step = {
      id: raw.id,
      fields,
      branches: branches.value,
      ...(checks?.value.length && { checks: checks.value }),
      ...(raw.checkpoint && { checkpoint: true }),
    };
    if (raw.layout === undefined) {
      if (fields.length === 0) {
        return invalidAt(["steps", String(index), "layout"]);
      }
      steps.push(step);
      continue;
    }

    const layout = parseLayout(raw.layout, fields, ["steps", String(index), "layout"]);
    if (!layout.ok) return layout;

    steps.push({ ...step, layout: layout.value });
  }

  const definition: FlowDefinition = {
    formatVersion: 2,
    steps,
    ...(contextFields.length > 0 && { context: contextFields }),
    ...(outcomes.length > 0 && { outcomes }),
    ...(defaultOutcome !== undefined && { defaultOutcome }),
  };
  if (input.privateScores === undefined) {
    if (input.privateOutcomeRules !== undefined) {
      return invalidAt(["privateOutcomeRules"]);
    }
    return { ok: true, value: definition };
  }

  const scoreReferences = {
    ...references,
    matchFields: earlierFields,
    choices: choiceOptions,
    ratings,
  };
  const parsed = parseScores(input.privateScores, scoreReferences, fieldIds);
  if (!parsed.ok) return parsed;

  const scored = { ...definition, privateScores: parsed.value };
  if (input.privateOutcomeRules === undefined) return { ok: true, value: scored };

  const rules = parsePrivateOutcomeRules(
    input.privateOutcomeRules,
    parsed.value,
    outcomeIds,
    conditions.spendOperand,
  );
  if (!rules.ok) return rules;

  return { ok: true, value: { ...scored, privateOutcomeRules: rules.value } };
}

export function checkCustomFields(
  definition: Definition,
  registry: CustomFields | undefined,
): readonly Issue[] {
  if (definition.formatVersion === 1) return [];

  const issues: Issue[] = [];
  function checkFields(fields: readonly FlowField[], parent: readonly string[]): void {
    for (const field of fields) {
      const path = [...parent, field.id];
      if (field.type === "repeat") checkFields(field.fields, path);
      if (field.type === "custom") {
        const issue = checkCustomConfig(field, registry, path);
        if (issue) issues.push(issue);
      }
    }
  }

  for (const step of definition.steps) {
    checkFields(step.fields, ["steps", step.id, "fields"]);
  }
  return issues;
}

export function validateDefinition(
  input: unknown,
  customFields?: CustomFields,
): Checked<Definition> {
  if (isRecord(input) && input.formatVersion === 2) {
    const parsed = validateFlowDefinition(input);
    if (!parsed.ok || !customFields) return parsed;

    const issues = checkCustomFields(parsed.value, customFields);
    if (issues.length) return { ok: false, issues };
    return parsed;
  }
  return validateFlatDefinition(input);
}
