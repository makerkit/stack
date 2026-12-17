import type { CheckTrace } from "./checks.ts";
import { hasConditionalOptions, resolveChoiceOptions } from "./choice.ts";
import { waitingForLookup, checkFieldValue, validateFieldAnswers } from "./fields.ts";
import type { Answers, AnswerValue, Checked, Field, Issue } from "./fields.ts";
import type { Branch, Definition, FlowDefinition, FlowField, Step } from "./definition.ts";
import { appendCheckIssues } from "./checks.ts";

import { conditionValues, validateContext } from "./context.ts";
import type { ContextValues } from "./context.ts";
import { evaluateCondition, matches } from "./condition.ts";
import type { ConditionValues, UnresolvedConditionInput } from "./condition.ts";
import { evaluateDecimal } from "./decimal-calculation.ts";
import type { DecimalFormat } from "./decimal.ts";
import { checkCustomFields } from "./definition.ts";
import { CustomFieldConfigurationError, normalizeCustomAnswer } from "./custom.ts";
import type { CustomField, CustomFields } from "./custom.ts";
import { evaluateFormula } from "./calculation.ts";
import type { RepeatGroups } from "./repeat.ts";
import { evaluatePrivateOutcome, scoreActiveAnswers } from "./scores.ts";
import type { PrivateScores } from "./scores.ts";
import {
  listRepeatGroups,
  parseRepeatItems,
  projectRepeatAnswers,
  requiredFieldIds,
  validateGroupAnswers,
} from "./repeat.ts";
import type { RepeatField, RepeatItemProgress } from "./repeat.ts";

type CollectableField = Field | RepeatField | CustomField;

export interface AnswerEvaluationOptions {
  readonly context?: ContextValues;
}

export interface ProgressOptions extends AnswerEvaluationOptions {
  readonly source?: "finalized";
  readonly explain?: boolean;
  readonly includeStepIssues?: boolean;
  readonly includeDraftIssues?: boolean;
}

export interface FinalAnswers {
  readonly answers: Answers;
  readonly outcomeId?: string;
}

export interface FinalEvaluation extends FinalAnswers {
  readonly privateScores: PrivateScores;
}

export interface CheckpointAnswers {
  readonly answers: Answers;
  readonly stepIds: readonly string[];
}

export interface CheckpointEvaluation {
  readonly draftAnswers: Answers;
  readonly checkpoint: CheckpointAnswers;
}

export interface ProgressStep {
  readonly id: string;
  readonly fieldIds: readonly string[];
  readonly requiredFieldIds: readonly string[];
  /** Available option IDs for active fields that declare conditional options. */
  readonly availableOptionIds?: Readonly<Record<string, readonly string[]>>;
  readonly repeatItems?: readonly RepeatItemProgress[];
  readonly complete: boolean;
  readonly issues?: readonly Issue[];
}

export interface UnresolvedBranch {
  /** Zero-based index in the step's authored branches. */
  readonly branchIndex: number;
  readonly inputs: readonly UnresolvedConditionInput[];
}

export interface BranchTrace {
  readonly stepId: string;
  /** Results in authored order, ending at the first match. */
  readonly results: readonly ("matched" | "not_matched" | "unresolved")[];
  readonly unresolved?: readonly UnresolvedBranch[];
}

export interface Progress {
  readonly steps: readonly ProgressStep[];
  readonly branchTrace?: readonly BranchTrace[];
  readonly checkTrace?: readonly CheckTrace[];
  readonly complete: boolean;
  readonly issues?: readonly Issue[];
  /** Issues that would prevent a regular draft save, when requested. */
  readonly draftIssues?: readonly Issue[];
  readonly outcomeId?: string;
  readonly calculations?: Readonly<Record<string, number>>;
  readonly decimalCalculations?: Readonly<Record<string, string>>;
}

interface ActiveStep {
  readonly id: string;
  readonly fields: readonly CollectableField[];
  readonly fieldIds: readonly string[];
  readonly stepIssues: readonly Issue[];
  readonly availableOptionIds: Readonly<Record<string, readonly string[]>>;
}

interface CalculationResults {
  readonly numbers: Record<string, number>;
  readonly decimals: Record<string, string>;
  readonly outOfRange: Set<string>;
}

interface ActiveFlow {
  readonly context: ConditionValues;
  readonly outcomeId?: string;
  readonly steps: readonly ActiveStep[];
  readonly answers: Answers;
  readonly calculations: Readonly<Record<string, number>>;
  readonly decimalCalculations: Readonly<Record<string, string>>;
}

export function listFields(definition: Definition): readonly FlowField[] {
  if (definition.formatVersion === 1) return definition.fields;

  return definition.steps.flatMap((step) => step.fields);
}

function nextStep(
  step: Step,
  index: number,
  indices: ReadonlyMap<string, number>,
  answers: ReadonlyMap<string, unknown>,
  decimals: ReadonlyMap<string, DecimalFormat>,
  context: ConditionValues,
  trace?: BranchTrace[],
): number | { readonly outcome: string } | null {
  const branches = step.branches;
  if (!branches?.length) return index + 1;

  const results: BranchTrace["results"][number][] = [];
  const unresolved: UnresolvedBranch[] = [];
  let selected: Branch | undefined;
  for (const [branchIndex, branch] of branches.entries()) {
    const inputs: UnresolvedConditionInput[] | undefined = trace ? [] : undefined;
    const result = evaluateCondition(branch.when, answers, decimals, context, inputs);
    if (trace) {
      if (result === undefined) {
        results.push("unresolved");
        if (inputs?.length) unresolved.push({ branchIndex, inputs });
      } else {
        results.push(result ? "matched" : "not_matched");
      }
    }

    if (result === true) {
      selected = branch;
      break;
    }
  }
  if (trace && results.length > 0) {
    trace.push({ stepId: step.id, results, ...(unresolved.length > 0 && { unresolved }) });
  }
  if (!selected) return index + 1;
  if (selected.to === null || typeof selected.to === "object") return selected.to;

  const destination = indices.get(selected.to);
  if (destination === undefined || destination <= index) {
    throw new TypeError("A form branch must target an existing later step.");
  }
  return destination;
}

function readActiveAnswer(
  field: CollectableField,
  submitted: Answers,
  context: ConditionValues,
): AnswerValue | undefined {
  if (!Object.hasOwn(submitted, field.id)) return undefined;

  const value = submitted[field.id];
  if (field.type === "repeat") {
    if (value === undefined) return undefined;
    return projectRepeatAnswers(field, value, context);
  }
  if (field.type === "custom") return value;

  const checked = checkFieldValue(field, value);
  if ("error" in checked) return undefined;
  return checked.value;
}

function evaluateStep(
  step: Step,
  submitted: Answers,
  activeAnswers: Map<string, AnswerValue>,
  results: CalculationResults,
  decimals: ReadonlyMap<string, DecimalFormat>,
  repeatGroups: RepeatGroups,
  context: ConditionValues,
): ActiveStep {
  const fields: CollectableField[] = [];
  const fieldIds: string[] = [];
  const stepIssues: Issue[] = [];
  const availableOptionIds: Record<string, readonly string[]> = {};

  for (const field of step.fields) {
    if (field.visibleWhen && !matches(field.visibleWhen, activeAnswers, decimals, context))
      continue;

    if (waitingForLookup(field, activeAnswers)) continue;
    fieldIds.push(field.id);
    if (field.type === "calculated" || field.type === "calculated_decimal") {
      const result =
        field.type === "calculated"
          ? evaluateFormula(field.formula, activeAnswers, results.outOfRange, repeatGroups, context)
          : evaluateDecimal(field, activeAnswers, repeatGroups, results.outOfRange, context);
      if (result.status === "value") {
        if (typeof result.value === "string") results.decimals[field.id] = result.value;
        else results.numbers[field.id] = result.value;

        activeAnswers.set(field.id, result.value);
      } else {
        if (result.status === "out_of_range") results.outOfRange.add(field.id);
        const code =
          result.status === "incomplete" ? "calculation_incomplete" : "calculation_out_of_range";
        stepIssues.push({ code, path: [field.id] });
      }
      continue;
    }

    const required =
      field.required === true ||
      (field.requiredWhen !== undefined &&
        matches(field.requiredWhen, activeAnswers, decimals, context));
    let active = { ...field, required };
    if (
      (field.type === "choice" || field.type === "multi_choice") &&
      hasConditionalOptions(field.options)
    ) {
      const options = resolveChoiceOptions(field.options, activeAnswers, decimals, context);
      availableOptionIds[field.id] = options.map((option) => option.id);
      active = { ...field, required, options };
    }
    fields.push(active);

    const answer = readActiveAnswer(active, submitted, context);
    if (answer !== undefined) activeAnswers.set(field.id, answer);
  }

  if (step.checks?.length) {
    appendCheckIssues(
      step.checks,
      {
        answers: activeAnswers,
        decimals,
        context,
        fieldIds,
        fieldPath: [],
        fallbackPath: ["steps", step.id],
      },
      stepIssues,
    );
  }

  return { id: step.id, fields, fieldIds, stepIssues, availableOptionIds };
}

function activeFlow(
  definition: FlowDefinition,
  answers: Answers,
  values: ContextValues,
  options?: { trace?: BranchTrace[]; stopAfterStep?: string },
): ActiveFlow {
  const indices = new Map(definition.steps.map((step, index) => [step.id, index]));
  const repeatGroups = listRepeatGroups(definition.steps);
  const activeAnswers = new Map<string, AnswerValue>();
  const context = {
    ...conditionValues(definition, values, activeAnswers),
    ...(options?.trace && { checkTrace: [] as CheckTrace[] }),
  };
  const { decimals } = context.form;
  const results: CalculationResults = { numbers: {}, decimals: {}, outOfRange: new Set() };
  const steps: ActiveStep[] = [];
  let index: number | null = 0;
  let outcomeId = definition.defaultOutcome;

  while (index !== null) {
    const step: Step | undefined = definition.steps[index];
    if (!step) break;

    steps.push(
      evaluateStep(step, answers, activeAnswers, results, decimals, repeatGroups, context),
    );
    if (step.id === options?.stopAfterStep) break;

    const destination = nextStep(
      step,
      index,
      indices,
      activeAnswers,
      decimals,
      context,
      options?.trace,
    );
    if (destination !== null && typeof destination === "object") {
      outcomeId = destination.outcome;
      break;
    }
    index = destination;
  }

  if (
    outcomeId !== undefined &&
    !definition.outcomes?.some((outcome) => outcome.id === outcomeId)
  ) {
    throw new TypeError("A form must end at a declared outcome.");
  }

  return {
    context,
    steps,
    ...(outcomeId !== undefined && { outcomeId }),
    answers: Object.fromEntries(activeAnswers),
    calculations: results.numbers,
    decimalCalculations: results.decimals,
  };
}

function stepAnswers(fields: readonly CollectableField[], answers: Answers): Answers {
  const entries: [string, AnswerValue][] = [];
  for (const field of fields) {
    if (!Object.hasOwn(answers, field.id)) continue;

    const value = answers[field.id];
    if (value !== undefined) entries.push([field.id, value]);
  }
  return Object.fromEntries(entries);
}

function checkStep(
  step: ActiveStep,
  answers: Answers,
  context: ConditionValues,
  customFields: CustomFields | undefined,
  repeatItems?: RepeatItemProgress[],
): readonly Issue[] {
  const checked = validateGroupAnswers(step.fields, stepAnswers(step.fields, answers), {
    complete: true,
    customFields,
    context,
    repeatItems,
  });
  if (checked.ok) return step.stepIssues;

  return [...step.stepIssues, ...checked.issues];
}

function validateFlowInput(
  definition: FlowDefinition,
  input: Readonly<Record<string, unknown>>,
  customFields?: CustomFields,
): Checked<Answers> {
  // Drafts retain valid inactive values. Routing sees only answers on the active path.
  const fields = listFields(definition);
  const writable: CollectableField[] = [];
  const readOnlyIssues: Issue[] = [];
  for (const field of fields) {
    if (field.type !== "calculated" && field.type !== "calculated_decimal") {
      writable.push(field);
      continue;
    }
    if (Object.hasOwn(input, field.id)) {
      readOnlyIssues.push({ code: "read_only", path: [field.id] });
    }
  }
  if (readOnlyIssues.length > 0) return { ok: false, issues: readOnlyIssues };

  return validateGroupAnswers(writable, input, { complete: false, customFields });
}

function validateCollection(
  definition: Definition,
  input: Readonly<Record<string, unknown>>,
  complete: boolean,
  customFields?: CustomFields,
  options?: AnswerEvaluationOptions,
): Checked<FinalAnswers & { readonly context?: ContextValues }> {
  const context = validateContext(definition, options?.context);
  if (!context.ok) return context;

  if (definition.formatVersion === 1) {
    const checked = validateFieldAnswers(definition.fields, input, complete);
    if (!checked.ok) return checked;
    return { ok: true, value: { answers: checked.value } };
  }

  const extensionIssues = checkCustomFields(definition, customFields);
  if (extensionIssues.length > 0) return { ok: false, issues: extensionIssues };

  const checked = validateFlowInput(definition, input, customFields);
  if (!checked.ok) return checked;
  if (!complete) return { ok: true, value: { answers: checked.value } };

  const flow = activeFlow(definition, checked.value, context.value);
  const issues = flow.steps.flatMap((step) =>
    checkStep(step, checked.value, flow.context, customFields),
  );
  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    value: {
      answers: flow.answers,
      context: context.value,
      ...(flow.outcomeId !== undefined && { outcomeId: flow.outcomeId }),
    },
  };
}

export function validateCheckpointAnswers(
  definition: Definition,
  stepId: string,
  input: Readonly<Record<string, unknown>>,
  customFields?: CustomFields,
  options?: AnswerEvaluationOptions,
): Checked<CheckpointEvaluation> {
  const unavailable = { code: "checkpoint_unavailable", path: ["steps", stepId] } as const;
  if (
    definition.formatVersion !== 2 ||
    !definition.steps.some((step) => step.id === stepId && step.checkpoint)
  ) {
    return { ok: false, issues: [unavailable] };
  }

  const context = validateContext(definition, options?.context);
  if (!context.ok) return context;
  const extensionIssues = checkCustomFields(definition, customFields);
  if (extensionIssues.length > 0) return { ok: false, issues: extensionIssues };

  const checked = validateFlowInput(definition, input, customFields);
  if (!checked.ok) return checked;

  const flow = activeFlow(definition, checked.value, context.value, { stopAfterStep: stepId });
  if (flow.steps.at(-1)?.id !== stepId) return { ok: false, issues: [unavailable] };

  const issues = flow.steps.flatMap((step) =>
    checkStep(step, checked.value, flow.context, customFields),
  );
  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    value: {
      draftAnswers: checked.value,
      checkpoint: { answers: flow.answers, stepIds: flow.steps.map((step) => step.id) },
    },
  };
}

export function validateAnswers(
  definition: Definition,
  input: Readonly<Record<string, unknown>>,
  complete: boolean,
  customFields?: CustomFields,
  options?: AnswerEvaluationOptions,
): Checked<Answers> {
  const checked = validateCollection(definition, input, complete, customFields, options);
  if (!checked.ok) return checked;
  return { ok: true, value: checked.value.answers };
}

export function validateFinalAnswers(
  definition: Definition,
  input: Readonly<Record<string, unknown>>,
  customFields?: CustomFields,
  options?: AnswerEvaluationOptions,
): Checked<FinalAnswers> {
  const checked = evaluateFinalResult(definition, input, customFields, options);
  if (!checked.ok) return checked;

  const { answers, outcomeId } = checked.value;
  return { ok: true, value: { answers, ...(outcomeId !== undefined && { outcomeId }) } };
}

export function evaluateFinalResult(
  definition: Definition,
  input: Readonly<Record<string, unknown>>,
  customFields?: CustomFields,
  options?: AnswerEvaluationOptions,
): Checked<FinalEvaluation> {
  const checked = validateCollection(definition, input, true, customFields, options);
  if (!checked.ok) return checked;

  const { answers } = checked.value;
  const privateScores =
    definition.formatVersion === 2
      ? scoreActiveAnswers(definition, answers, checked.value.context ?? {})
      : {};
  const outcomeId = evaluatePrivateOutcome(definition, privateScores) ?? checked.value.outcomeId;

  return {
    ok: true,
    value: { answers, privateScores, ...(outcomeId !== undefined && { outcomeId }) },
  };
}

// A validation error discards the normalized group. During editing, keep
// invalid input for issue reporting and normalize independent projections,
// including siblings in the same row.
function normalizePreviewFields(
  fields: readonly FlowField[],
  input: Answers,
  registry: CustomFields,
  rejected: Issue[],
  path: readonly string[] = [],
): Answers {
  const answers = { ...input };
  for (const field of fields) {
    if (!Object.hasOwn(input, field.id)) continue;
    const value = input[field.id];
    if (field.type === "custom" && field.projection) {
      const result = normalizeCustomAnswer(field, value, registry, [...path, field.id], false);
      if (result.ok) answers[field.id] = result.value;
      else {
        delete answers[field.id];
        rejected.push(...result.issues);
      }
    }
    if (field.type === "repeat") {
      const parsed = parseRepeatItems(value, [field.id]);
      if (!parsed.ok) continue;
      answers[field.id] = parsed.value.map((row) => ({
        id: row.id,
        values: normalizePreviewFields(field.fields, row.values, registry, rejected, [
          ...path,
          field.id,
          row.id,
        ]),
      }));
    }
  }
  return answers;
}

function previewAnswers(
  definition: FlowDefinition,
  submitted: Answers,
  customFields: CustomFields | undefined,
  checked: Checked<Answers>,
  rejected: Issue[] = [],
): Answers {
  if (checked.ok) return checked.value;
  if (!customFields) return submitted;
  return normalizePreviewFields(listFields(definition), submitted, customFields, rejected);
}

/** Project answers onto the active path. Pass customFields for unnormalized custom answers. */
export function evaluatePrivateScores(
  definition: Definition,
  answers: Answers,
  options?: AnswerEvaluationOptions & { readonly customFields?: CustomFields },
): PrivateScores {
  if (definition.formatVersion === 1 || !definition.privateScores?.length) return {};

  const context = validateContext(definition, options?.context);
  if (options?.context !== undefined && !context.ok) {
    throw new TypeError("Invalid context for private scores.");
  }
  const values = context.ok ? context.value : {};
  let submitted = answers;
  if (options?.customFields) {
    const input = writableSnapshot(listFields(definition), answers);
    const checked = validateFlowInput(definition, input, options.customFields);
    submitted = previewAnswers(definition, input, options.customFields, checked);
  }
  const flow = activeFlow(definition, submitted, values);
  return scoreActiveAnswers(definition, flow.answers, values);
}

function writableSnapshot(fields: readonly FlowField[], answers: Answers): Answers {
  const submitted = { ...answers };
  for (const field of fields) {
    if (field.type === "calculated" || field.type === "calculated_decimal") {
      delete submitted[field.id];
    } else if (field.type === "repeat" && Object.hasOwn(submitted, field.id)) {
      const parsed = parseRepeatItems(submitted[field.id], [field.id]);
      if (!parsed.ok) continue;
      submitted[field.id] = parsed.value.map((row) => ({
        id: row.id,
        values: writableSnapshot(field.fields, row.values),
      }));
    }
  }
  return submitted;
}

function evaluateFlatProgress(
  fields: readonly Field[],
  answers: Answers,
  context: Checked<ContextValues>,
  branchTrace: BranchTrace[] | undefined,
  options?: ProgressOptions,
): Progress {
  const checked = validateFieldAnswers(fields, answers, true);

  let issues: readonly Issue[] = [];
  if (!context.ok) issues = context.issues;
  else if (!checked.ok) issues = checked.issues;

  let draftIssues: readonly Issue[] | undefined;
  if (options?.includeDraftIssues) {
    const draft = context.ok ? validateFieldAnswers(fields, answers, false) : context;
    draftIssues = draft.ok ? [] : draft.issues;
  }

  const step: ProgressStep = {
    id: "form",
    fieldIds: fields.map((field) => field.id),
    requiredFieldIds: requiredFieldIds(fields),
    complete: checked.ok,
    ...(options?.includeStepIssues && !checked.ok && { issues: checked.issues }),
  };
  return {
    steps: [step],
    ...(branchTrace && { branchTrace }),
    complete: issues.length === 0,
    ...(issues.length > 0 && { issues }),
    ...(draftIssues && { draftIssues }),
  };
}

function evaluateStepProgress(
  step: ActiveStep,
  answers: Answers,
  context: ConditionValues,
  customFields: CustomFields | undefined,
  includeIssues: boolean | undefined,
  rejected: readonly Issue[] = [],
): { readonly progress: ProgressStep; readonly issues: readonly Issue[] } {
  const repeatItems: RepeatItemProgress[] = [];
  let issues = checkStep(step, answers, context, customFields, repeatItems);
  // A rejected projection behaves as absent to rules but still has its own
  // validation error on the active field, in place of a missing-value issue.
  if (rejected.length) {
    const visible = new Set(step.fieldIds.map((id) => JSON.stringify([id])));
    for (const row of repeatItems) {
      for (const id of row.fieldIds) visible.add(JSON.stringify([...row.path, id]));
    }
    const failures = rejected.filter((issue) => visible.has(JSON.stringify(issue.path)));
    const paths = new Set(failures.map((issue) => JSON.stringify(issue.path)));
    issues = [...issues.filter((issue) => !paths.has(JSON.stringify(issue.path))), ...failures];
  }
  const progress = {
    id: step.id,
    fieldIds: step.fieldIds,
    requiredFieldIds: requiredFieldIds(step.fields),
    ...(Object.keys(step.availableOptionIds).length > 0 && {
      availableOptionIds: step.availableOptionIds,
    }),
    ...(repeatItems.length > 0 && { repeatItems }),
    complete: issues.length === 0,
    ...(includeIssues && issues.length > 0 && { issues }),
  };
  return { progress, issues };
}

export function evaluateProgress(
  definition: Definition,
  answers: Answers,
  customFields?: CustomFields,
  options?: ProgressOptions,
): Progress {
  const extensionIssues = checkCustomFields(definition, customFields);
  if (extensionIssues.length > 0) throw new CustomFieldConfigurationError(extensionIssues);

  const context = validateContext(definition, options?.context);
  const branchTrace: BranchTrace[] | undefined = options?.explain ? [] : undefined;

  if (definition.formatVersion === 1) {
    return evaluateFlatProgress(definition.fields, answers, context, branchTrace, options);
  }

  const submitted =
    options?.source === "finalized" ? writableSnapshot(listFields(definition), answers) : answers;
  const checked = validateFlowInput(definition, submitted, customFields);
  const draft = context.ok ? checked : context;
  const rejected: Issue[] = [];
  const values = previewAnswers(definition, submitted, customFields, checked, rejected);
  const contextValues = context.ok ? context.value : {};
  const flow = activeFlow(definition, values, contextValues, branchTrace && { trace: branchTrace });
  const steps = flow.steps.map((step) =>
    evaluateStepProgress(
      step,
      values,
      flow.context,
      customFields,
      options?.includeStepIssues,
      rejected,
    ),
  );
  let issues: readonly Issue[];
  if (!context.ok) issues = context.issues;
  else if (!checked.ok) issues = checked.issues;
  else issues = steps.flatMap((step) => step.issues);

  return {
    steps: steps.map((step) => step.progress),
    ...(flow.context.checkTrace?.length && { checkTrace: flow.context.checkTrace }),
    ...(branchTrace && { branchTrace }),
    complete: issues.length === 0,
    ...(issues.length === 0 &&
      !definition.privateOutcomeRules?.length &&
      flow.outcomeId !== undefined && { outcomeId: flow.outcomeId }),
    ...(issues.length > 0 && { issues }),
    ...(options?.includeDraftIssues && { draftIssues: draft.ok ? [] : draft.issues }),
    ...(Object.keys(flow.calculations).length > 0 && { calculations: flow.calculations }),
    ...(Object.keys(flow.decimalCalculations).length > 0 && {
      decimalCalculations: flow.decimalCalculations,
    }),
  };
}
