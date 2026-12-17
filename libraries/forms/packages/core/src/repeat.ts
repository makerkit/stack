import { evaluateFormula, parseCalculatedField } from "./calculation.ts";
import type { CalculatedField } from "./calculation.ts";
import { evaluateDecimal, parseCalculatedDecimalField } from "./decimal-calculation.ts";
import type { CalculatedDecimalField } from "./decimal-calculation.ts";
import { FORMS_LIMITS } from "./limits.ts";
import {
  waitingForLookup,
  checkFieldValue,
  fieldRequiresAnswer,
  hasOnly,
  invalidAt,
  isFieldId,
  isRecord,
  isScalarAnswer,
  MAX_FIELDS,
  MAX_TEXT_LENGTH,
  parseField,
  parseLookupIds,
  validateFieldAnswers,
} from "./fields.ts";
import type {
  Answers,
  AnswerValue,
  Checked,
  Field,
  FieldType,
  Issue,
  RatingField,
  RepeatItem,
} from "./fields.ts";

import { appendCheckIssues, parseChecks } from "./checks.ts";
import type { AnswerCheck } from "./checks.ts";
import { hasConditionalOptions, parseConditionalField, resolveChoiceOptions } from "./choice.ts";
import type { ConditionalField } from "./choice.ts";
import { conditionIssue, evaluateCondition, matches, parseCondition } from "./condition.ts";
import type { Condition, ConditionContext, ConditionValues } from "./condition.ts";
import { conditionValues, validateContext } from "./context.ts";
import type { ContextValues } from "./context.ts";
import type { Definition, Step } from "./definition.ts";
import type { DecimalFormat } from "./decimal.ts";
import {
  expressionValue,
  normalizeCustomAnswer,
  parseCustomAnswer,
  parseCustomField,
} from "./custom.ts";
import type { CustomField, CustomFields } from "./custom.ts";
import { appendRepeatUniqueIssues, parseRepeatUniqueKeys } from "./repeat-unique.ts";
import type { RepeatUniqueKey, RepeatUniqueRow } from "./repeat-unique.ts";

export const MAX_REPEAT_ITEMS = FORMS_LIMITS.repeatItems;
export const MAX_ANSWER_SLOTS = FORMS_LIMITS.answerSlots;
export const MAX_REPEAT_NODES = 3_500;
export const MAX_REPEAT_DEPTH = FORMS_LIMITS.repeatDepth;

export type SpendAnswerBudget = (kind: "answer" | "repeat") => void;
type RowCalculation = (CalculatedField | CalculatedDecimalField) & {
  readonly visibleWhen?: Condition;
  readonly requiredWhen?: never;
  readonly required?: never;
};
export type RepeatChildField =
  | RowCalculation
  | ((ConditionalField | RepeatField | CustomField) & {
      readonly visibleWhen?: Condition;
      readonly requiredWhen?: Condition;
    });
type GroupField = RepeatChildField;

function emptyConditionFields() {
  return {
    earlier: new Map<string, FieldType>(),
    decimals: new Map<string, DecimalFormat>(),
    ratings: new Map<string, RatingField>(),
    choiceOptions: new Map<string, ReadonlySet<string>>(),
  };
}

function addConditionField(
  fields: ReturnType<typeof emptyConditionFields>,
  field: GroupField,
): void {
  if (field.type === "repeat") return;
  if (field.type === "custom") {
    if (field.projection) fields.earlier.set(field.id, field.projection);
    return;
  }
  if (field.type === "calculated") {
    fields.earlier.set(field.id, "number");
    return;
  }
  if (field.type === "calculated_decimal") {
    fields.earlier.set(field.id, "decimal");
    fields.decimals.set(field.id, field);
    return;
  }
  fields.earlier.set(field.id, field.type);
  if (field.type === "decimal") fields.decimals.set(field.id, field);
  if (field.type === "rating") fields.ratings.set(field.id, field);
  if (field.type === "choice" || field.type === "multi_choice") {
    fields.choiceOptions.set(field.id, new Set(field.options.map((option) => option.id)));
  }
}

interface RepeatParseOptions {
  readonly depth?: number;
  readonly capacity?: number;
  readonly parent?: ConditionContext;
}

export interface RepeatField {
  readonly id: string;
  readonly label: string;
  readonly type: "repeat";
  readonly required?: boolean;
  readonly minItems?: number;
  readonly maxItems: number;
  readonly fields: readonly GroupField[];
  readonly checks?: readonly AnswerCheck[];
  readonly uniqueKeys?: readonly RepeatUniqueKey[];
}

export function repeatAnswerSlots(field: RepeatField): number {
  let perItem = 0;
  for (const child of field.fields) {
    perItem += child.type === "repeat" ? repeatAnswerSlots(child) : 1;
  }
  return perItem * field.maxItems;
}

export function parseRepeatField(
  input: Record<string, unknown>,
  formConditions: ConditionContext,
  path: readonly string[],
  options: RepeatParseOptions = {},
): Checked<RepeatField> {
  const { depth = 1, capacity = MAX_ANSWER_SLOTS, parent } = options;
  if (depth > MAX_REPEAT_DEPTH) return invalidAt(path);
  const { minItems = 0, maxItems, fields, checks, uniqueKeys, ...header } = input;
  if (
    typeof maxItems !== "number" ||
    !Number.isInteger(maxItems) ||
    maxItems < 1 ||
    maxItems > MAX_REPEAT_ITEMS
  ) {
    return invalidAt([...path, "maxItems"]);
  }
  if (
    typeof minItems !== "number" ||
    !Number.isInteger(minItems) ||
    minItems < 0 ||
    minItems > maxItems
  ) {
    return invalidAt([...path, "minItems"]);
  }

  if (Object.hasOwn(header, "constraints")) return invalidAt([...path, "constraints"]);

  const base = parseField({ ...header, type: "text" });
  if (!base) return invalidAt(path);
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > MAX_FIELDS) {
    return invalidAt([...path, "fields"]);
  }

  const children: GroupField[] = [];
  const ids = new Set<string>();
  const conditionFields = emptyConditionFields();
  const context: ConditionContext = {
    ...formConditions,
    ...conditionFields,
    form: formConditions,
    ...(parent && { parent }),
    chargeLegacyEquality: true,
  };
  const numbers = new Set<string>();
  let remaining = Math.floor(capacity / maxItems);
  for (const [index, raw] of (fields as unknown[]).entries()) {
    const childPath = [...path, "fields", String(index)];
    if (remaining < 1 || !isRecord(raw)) return invalidAt(childPath);

    const { visibleWhen, requiredWhen, ...definition } = raw;
    let child: GroupField | null;
    if (definition.type === "repeat") {
      const repeat = parseRepeatField(definition, formConditions, childPath, {
        depth: depth + 1,
        capacity: remaining,
        parent: context,
      });
      if (!repeat.ok) return repeat;
      child = repeat.value;
    } else if (definition.type === "calculated" || definition.type === "calculated_decimal") {
      if (requiredWhen !== undefined) return invalidAt([...childPath, "requiredWhen"]);
      const references = {
        numbers,
        decimals: conditionFields.decimals,
        groups: noGroups,
        conditions: context,
      };
      child =
        definition.type === "calculated"
          ? parseCalculatedField(definition, references)
          : parseCalculatedDecimalField(definition, references);
    } else if (definition.type === "custom") {
      child = parseCustomField(definition);
    } else {
      const parsed = parseConditionalField(definition, context, childPath);
      if (!parsed.ok) return parsed;
      child = parsed.value;
    }
    if (!child) return invalidAt(childPath);
    if (ids.has(child.id)) {
      return { ok: false, issues: [{ code: "duplicate", path: [...childPath, "id"] }] };
    }

    const field: GroupField = { ...child };
    if (visibleWhen !== undefined) {
      const condition = parseCondition(visibleWhen, context);
      if (!condition) return conditionIssue(visibleWhen, context, [...childPath, "visibleWhen"]);
      Object.assign(field, { visibleWhen: condition });
    }
    if (requiredWhen !== undefined) {
      const requiredPath = [...childPath, "requiredWhen"];
      if (child.type === "text" && child.constraints?.maxLength === 0) {
        return invalidAt(requiredPath);
      }

      const condition = parseCondition(requiredWhen, context);
      if (!condition) return conditionIssue(requiredWhen, context, requiredPath);
      Object.assign(field, { requiredWhen: condition });
    }

    children.push(field);
    ids.add(child.id);
    addConditionField(conditionFields, child);
    if (
      child.type === "number" ||
      child.type === "rating" ||
      child.type === "calculated" ||
      (child.type === "custom" && child.projection === "number")
    )
      numbers.add(child.id);
    remaining -= child.type === "repeat" ? repeatAnswerSlots(child) : 1;
  }

  const group: RepeatField = { ...base, type: "repeat", minItems, maxItems, fields: children };
  const parsedChecks =
    checks === undefined ? undefined : parseChecks(checks, context, children, [...path, "checks"]);
  if (parsedChecks && !parsedChecks.ok) return parsedChecks;

  const parsedKeys =
    uniqueKeys === undefined
      ? undefined
      : parseRepeatUniqueKeys(uniqueKeys, children, parsedChecks?.value ?? [], [
          ...path,
          "uniqueKeys",
        ]);
  if (parsedKeys && !parsedKeys.ok) return parsedKeys;

  return {
    ok: true,
    value: {
      ...group,
      ...(parsedChecks?.value.length && { checks: parsedChecks.value }),
      ...(parsedKeys?.value.length && { uniqueKeys: parsedKeys.value }),
    },
  };
}

export function isRepeatItemId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}

function readItem(
  input: unknown,
  groupPath: readonly string[],
  index: number,
  depth: number,
  spend: SpendAnswerBudget,
  editing: boolean,
): Checked<RepeatItem> {
  if (!isRecord(input) || !isRepeatItemId(input.id)) {
    return { ok: false, issues: [{ code: "invalid", path: [...groupPath, String(index)] }] };
  }

  const itemPath = [...groupPath, input.id];
  spend("repeat");
  if (!isRecord(input.values) || !hasOnly(input, ["id", "values"])) {
    return { ok: false, issues: [{ code: "invalid", path: itemPath }] };
  }

  const entries = Object.entries(input.values);
  if (entries.length > MAX_FIELDS) {
    return { ok: false, issues: [{ code: "invalid", path: itemPath }] };
  }

  const values: [string, AnswerValue][] = [];
  for (const [id, value] of entries) {
    if (!isFieldId(id)) {
      return { ok: false, issues: [{ code: "invalid", path: itemPath }] };
    }
    if (isScalarAnswer(value) || (editing && typeof value === "string")) {
      spend("answer");
      values.push([id, value]);
      continue;
    }
    if (Array.isArray(value)) {
      const selection = parseLookupIds(value);
      if (selection && selection.length > 0) {
        spend("answer");
        values.push([id, selection]);
        continue;
      }

      const child = readItems(value, [...itemPath, id], depth + 1, spend, editing);
      if (!child.ok) return child;

      values.push([id, child.value]);
      continue;
    }

    const custom = parseCustomAnswer(value);
    if (custom) {
      spend("answer");
      values.push([id, custom]);
      continue;
    }

    const code =
      typeof value === "string" && value.length > MAX_TEXT_LENGTH ? "too_long" : "invalid";
    return { ok: false, issues: [{ code, path: [...itemPath, id] }] };
  }

  // Equivalent edits must fingerprint identically regardless of object key order.
  values.sort(([left], [right]) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });

  const item = Object.freeze({ id: input.id, values: Object.freeze(Object.fromEntries(values)) });
  return { ok: true, value: item };
}

function readItems(
  input: unknown,
  path: readonly string[],
  depth: number,
  spend: SpendAnswerBudget,
  editing: boolean,
): Checked<readonly RepeatItem[]> {
  if (depth > MAX_REPEAT_DEPTH && (!Array.isArray(input) || input.length !== 0)) {
    return { ok: false, issues: [{ code: "invalid", path }] };
  }
  if (!Array.isArray(input)) {
    return { ok: false, issues: [{ code: "invalid_type", path }] };
  }
  if (input.length > MAX_REPEAT_ITEMS) {
    return { ok: false, issues: [{ code: "too_many_items", path }] };
  }

  spend("repeat");
  const seen = new Set<string>();
  const items: RepeatItem[] = [];
  for (const [index, raw] of (input as unknown[]).entries()) {
    const checked = readItem(raw, path, index, depth, spend, editing);
    if (!checked.ok) return checked;

    const item = checked.value;
    if (seen.has(item.id)) {
      return { ok: false, issues: [{ code: "duplicate", path: [...path, item.id] }] };
    }

    seen.add(item.id);
    items.push(item);
  }

  return { ok: true, value: Object.freeze(items) };
}

const budgetExceeded = Symbol("repeat budget exceeded");

export function parseRepeatItems(
  input: unknown,
  path: readonly string[],
  spendRequestBudget?: SpendAnswerBudget,
): Checked<readonly RepeatItem[]> {
  return parseRows(input, path, false, spendRequestBudget);
}

/** Read local repeat edits including unfinished text. Never use for submission validation. */
export function parseRepeatEdits(
  input: unknown,
  path: readonly string[],
): Checked<readonly RepeatItem[]> {
  return parseRows(input, path, true);
}

function parseRows(
  input: unknown,
  path: readonly string[],
  editing: boolean,
  spendRequestBudget?: SpendAnswerBudget,
): Checked<readonly RepeatItem[]> {
  let answerCount = 0;
  let repeatNodes = 0;
  try {
    return readItems(
      input,
      path,
      1,
      (kind) => {
        if (kind === "answer") answerCount += 1;
        else repeatNodes += 1;

        if (answerCount > MAX_ANSWER_SLOTS || repeatNodes > MAX_REPEAT_NODES) {
          throw budgetExceeded;
        }
        spendRequestBudget?.(kind);
      },
      editing,
    );
  } catch (error) {
    if (error !== budgetExceeded) throw error;
    return { ok: false, issues: [{ code: "too_many_items", path }] };
  }
}

function itemScope(field: RepeatField, answers: Answers, context?: ConditionValues) {
  const fields: GroupField[] = [];
  const scalars = new Map<string, AnswerValue>();
  const decimals = new Map<string, DecimalFormat>();
  const availableOptionIds: Record<string, readonly string[]> = {};

  const calculations: Record<string, number> = {};
  const decimalCalculations: Record<string, string> = {};
  const outOfRange = new Set<string>();
  const calculationIssues: Issue[] = [];
  for (const child of field.fields) {
    if (child.visibleWhen && !matches(child.visibleWhen, scalars, decimals, context)) continue;
    if (waitingForLookup(child, scalars)) continue;

    if (child.type === "calculated" || child.type === "calculated_decimal") {
      fields.push(child);
      const rowContext = { ...context, localDecimals: decimals };
      const result =
        child.type === "calculated"
          ? evaluateFormula(child.formula, scalars, outOfRange, noGroups, rowContext)
          : evaluateDecimal(child, scalars, noGroups, outOfRange, rowContext);
      if (result.status === "value") {
        scalars.set(child.id, result.value);
        if (typeof result.value === "number") calculations[child.id] = result.value;
        else decimalCalculations[child.id] = result.value;
        if (child.type === "calculated_decimal") decimals.set(child.id, child);
      } else {
        if (result.status === "out_of_range") outOfRange.add(child.id);
        const code =
          result.status === "out_of_range" ? "calculation_out_of_range" : "calculation_incomplete";
        calculationIssues.push({ code, path: [child.id] });
      }
      continue;
    }
    const conditionallyRequired =
      child.requiredWhen !== undefined && matches(child.requiredWhen, scalars, decimals, context);
    let active = conditionallyRequired ? { ...child, required: true } : child;
    if (
      (active.type === "choice" || active.type === "multi_choice") &&
      hasConditionalOptions(active.options)
    ) {
      const options = resolveChoiceOptions(active.options, scalars, decimals, context);
      availableOptionIds[active.id] = options.map((option) => option.id);
      active = { ...active, options };
    }
    fields.push(active);

    if (active.type === "repeat" || !Object.hasOwn(answers, active.id)) continue;
    if (active.type === "custom") {
      const value = answers[active.id];
      if (active.projection && value !== undefined) scalars.set(active.id, value);
      continue;
    }

    const checked = checkFieldValue(active, answers[active.id]);
    if ("error" in checked) continue;

    scalars.set(child.id, checked.value);
    if (child.type === "decimal") decimals.set(child.id, child);
  }

  return {
    fields,
    scalars,
    decimals,
    availableOptionIds,
    calculations,
    decimalCalculations,
    calculationIssues,
  };
}

function withParent(
  context: ConditionValues | undefined,
  scope: ReturnType<typeof itemScope>,
): ConditionValues {
  return { ...context, parent: { answers: scope.scalars, decimals: scope.decimals } };
}

/** Resolve visible field definitions and conditional requiredness for one item. */
export function getRepeatItemFields(
  field: RepeatField,
  answers: Answers,
  options?: {
    readonly definition: Definition;
    readonly context?: ContextValues;
    readonly activeFormAnswers?: Answers;
    /** The row's enclosing items, ordered from the top-level group to its immediate parent. */
    readonly ancestors?: readonly { readonly group: RepeatField; readonly answers: Answers }[];
  },
): readonly RepeatChildField[] {
  if (!options) return itemScope(field, answers).fields;

  const context = validateContext(options.definition, options.context);
  if (!context.ok) throw new TypeError("Invalid context for repeat item fields.");

  const formAnswers = new Map(Object.entries(options.activeFormAnswers ?? {}));
  const ancestors = options.ancestors ?? [];
  if (ancestors.length >= MAX_REPEAT_DEPTH) {
    throw new TypeError("Too many enclosing repeat rows.");
  }

  let scope: ConditionValues = conditionValues(options.definition, context.value, formAnswers);
  for (const ancestor of ancestors) {
    scope = withParent(scope, itemScope(ancestor.group, ancestor.answers, scope));
  }
  return itemScope(field, answers, scope).fields;
}

export interface RepeatItemProgress {
  readonly calculations?: Readonly<Record<string, number>>;
  readonly decimalCalculations?: Readonly<Record<string, string>>;
  readonly path: readonly string[];
  readonly fieldIds: readonly string[];
  readonly requiredFieldIds: readonly string[];
  readonly availableOptionIds?: Readonly<Record<string, readonly string[]>>;
}

export function requiredFieldIds(fields: readonly GroupField[]): string[] {
  return fields
    .filter((field) => {
      if (field.type === "calculated" || field.type === "calculated_decimal") return false;
      if (field.type === "repeat") return field.required || (field.minItems ?? 0) > 0;
      if (field.type === "custom") return field.required === true;
      return fieldRequiresAnswer(field);
    })
    .map((field) => field.id);
}

function hasLookupBindings(field: GroupField): boolean {
  return (field.type === "lookup" || field.type === "multi_lookup") && field.bindings !== undefined;
}

function hasConditions(field: RepeatField): boolean {
  return field.fields.some(
    (child) =>
      child.type === "calculated" ||
      child.type === "calculated_decimal" ||
      hasLookupBindings(child) ||
      child.visibleWhen !== undefined ||
      child.requiredWhen !== undefined ||
      ((child.type === "choice" || child.type === "multi_choice") &&
        hasConditionalOptions(child.options)) ||
      (child.type === "repeat" && hasConditions(child)),
  );
}

/** Project before formulas run so a retained inactive value cannot reach a sum. */
export function projectRepeatAnswers(
  field: RepeatField,
  input: AnswerValue,
  context?: ConditionValues,
): AnswerValue | undefined {
  // Even unconditional rows feed formulas. Never project unchecked values
  // when a malformed sibling prevented normalization of the entire group.
  const parsed = parseRepeatItems(input, [field.id]);
  if (!parsed.ok || parsed.value.length > field.maxItems) return undefined;
  if (!hasConditions(field)) return input;

  return projectItems(field, parsed.value, context);
}

function projectItems(
  field: RepeatField,
  items: readonly RepeatItem[],
  context: ConditionValues | undefined,
): readonly RepeatItem[] {
  return Object.freeze(
    items.map((item) => {
      const scope = itemScope(field, item.values, context);
      const { fields, scalars } = scope;
      const answers = [...scalars];
      for (const child of fields) {
        if (!Object.hasOwn(item.values, child.id)) continue;
        const value = item.values[child.id];
        if (value === undefined) continue;

        if (child.type === "custom" && !child.projection) answers.push([child.id, value]);
        if (child.type === "repeat") {
          const projected = projectRepeatAnswers(child, value, withParent(context, scope));
          if (projected !== undefined) answers.push([child.id, projected]);
        }
      }
      return Object.freeze({ id: item.id, values: Object.freeze(Object.fromEntries(answers)) });
    }),
  );
}

export function listRepeatGroups(steps: readonly Step[]): RepeatGroups {
  const groups = new Map<string, RepeatField>();
  for (const step of steps) {
    for (const field of step.fields) {
      if (field.type === "repeat") groups.set(field.id, field);
    }
  }
  return new RepeatGroups(groups);
}

type GroupIndex = ReadonlyMap<string, RepeatField>;

// Bind aggregate operations to the groups declared before a formula. Both
// calculation engines depend only on this type, so rows can use the same engines.
export class RepeatGroups {
  private readonly index: GroupIndex;

  constructor(index: GroupIndex) {
    this.index = index;
  }
  parse(
    node: Record<string, unknown>,
    output: "number" | "decimal",
    conditions?: ConditionContext,
  ) {
    return parseRepeatAggregate(node, this.index, output, conditions);
  }
  evaluate(
    aggregate: RepeatAggregate,
    answers: ReadonlyMap<string, AnswerValue>,
    context?: ConditionValues,
  ) {
    return evaluateRepeatAggregate(aggregate, this.index, answers, context);
  }
}
const noGroups = new RepeatGroups(new Map());

interface RepeatAggregateTarget {
  readonly group: string | readonly string[];
  /** Evaluate against each active row of the innermost group. */
  readonly where?: Condition;
}

export interface RepeatSum extends RepeatAggregateTarget {
  readonly op: "sum";
  readonly field: string;
}

export interface RepeatCount extends RepeatAggregateTarget {
  readonly op: "count";
}

export interface RepeatStatistic extends RepeatAggregateTarget {
  readonly op: "min" | "max" | "average" | "distinct_count";
  readonly field: string;
}
type RepeatAggregate = RepeatSum | RepeatCount | RepeatStatistic;

interface AggregateTarget {
  readonly groups: readonly RepeatField[];
  readonly field?: RowCalculation | Exclude<GroupField, { type: "repeat" }>;
  readonly where?: Condition;
}

function aggregateTarget(aggregate: RepeatAggregate, groups: GroupIndex): AggregateTarget | null {
  const path = typeof aggregate.group === "string" ? [aggregate.group] : aggregate.group;
  if (path.length < 1 || path.length > MAX_REPEAT_DEPTH) return null;

  const [root, ...nested] = path;
  if (root === undefined) return null;
  const first = groups.get(root);
  if (!first) return null;

  let group: RepeatField = first;
  const chain = [group];
  for (const id of nested) {
    const next: GroupField | undefined = group.fields.find((field) => field.id === id);
    if (next?.type !== "repeat") return null;

    chain.push(next);
    group = next;
  }

  const target = { groups: chain, ...(aggregate.where && { where: aggregate.where }) };
  if (aggregate.op === "count") return target;

  const field = group.fields.find((child) => child.id === aggregate.field);
  if (field?.type === "custom") {
    if (!field.projection || (aggregate.op !== "distinct_count" && field.projection !== "number"))
      return null;
    return { ...target, field };
  }
  if (aggregate.op === "distinct_count") {
    if (
      !field ||
      field.type === "repeat" ||
      field.type === "attachment" ||
      field.type === "multi_choice" ||
      field.type === "multi_lookup"
    )
      return null;
    return { ...target, field };
  }
  if (
    field?.type !== "calculated" &&
    field?.type !== "calculated_decimal" &&
    field?.type !== "number" &&
    field?.type !== "decimal" &&
    field?.type !== "rating"
  ) {
    return null;
  }
  return { ...target, field };
}

export function repeatConditionFields(group: RepeatField) {
  const fields = emptyConditionFields();
  for (const field of group.fields) addConditionField(fields, field);
  return fields;
}

function parseAggregateFilter(
  input: unknown,
  target: AggregateTarget,
  outer: ConditionContext,
): Condition | null {
  const leaf = target.groups.at(-1);
  if (!leaf) return null;

  const parent = target.groups.at(-2);
  return parseCondition(input, {
    ...outer,
    ...repeatConditionFields(leaf),
    form: outer,
    ...(parent && { parent: repeatConditionFields(parent) }),
    chargeLegacyEquality: true,
  });
}

function parseRepeatAggregate(
  node: Record<string, unknown>,
  groups: GroupIndex,
  outputType: "number" | "decimal",
  conditions?: ConditionContext,
): RepeatAggregate | null {
  const { op, group, field } = node;
  if (
    op !== "sum" &&
    op !== "count" &&
    op !== "min" &&
    op !== "max" &&
    op !== "average" &&
    op !== "distinct_count"
  )
    return null;
  const allowed = op !== "count" ? ["op", "group", "where", "field"] : ["op", "group", "where"];
  if (!hasOnly(node, allowed)) return null;

  let path: string | readonly string[];
  if (isFieldId(group)) {
    path = group;
  } else {
    if (!Array.isArray(group) || group.length < 1 || group.length > MAX_REPEAT_DEPTH) return null;
    const parts: unknown[] = [...group];
    if (!parts.every(isFieldId)) return null;
    path = parts;
  }

  let aggregate: RepeatAggregate;
  if (op === "count") {
    aggregate = { op, group: path };
  } else {
    if (!isFieldId(field)) return null;
    aggregate = { op, group: path, field };
  }

  const target = aggregateTarget(aggregate, groups);
  if (!target) return null;

  if (target.field) {
    const inputType =
      target.field.type === "decimal" || target.field.type === "calculated_decimal"
        ? "decimal"
        : "number";
    if (op !== "distinct_count" && inputType !== outputType) return null;
  }
  if (node.where === undefined) return aggregate;
  if (!conditions) return null;

  const where = parseAggregateFilter(node.where, target, conditions);
  return where ? { ...aggregate, where } : null;
}

interface AggregateResult {
  count: number;
  readonly values: (number | string | boolean)[];
}

function collectAggregate(
  target: AggregateTarget,
  index: number,
  input: unknown,
  context: ConditionValues | undefined,
  result: AggregateResult,
): boolean {
  const group = target.groups[index];
  if (!group || !Array.isArray(input) || input.length > group.maxItems) return false;

  const nested = target.groups[index + 1];
  const child = nested ?? target.field;
  const ids = new Set<string>();
  for (const item of input as unknown[]) {
    if (!isRecord(item) || !isRecord(item.values) || !isRepeatItemId(item.id) || ids.has(item.id)) {
      return false;
    }
    ids.add(item.id);

    const answers = item.values as Answers;
    const scope =
      nested || target.field?.visibleWhen || target.where || (child && hasLookupBindings(child))
        ? itemScope(group, answers, context)
        : undefined;
    if (child && scope && !scope.fields.some((field) => field.id === child.id)) continue;

    if (nested && scope) {
      const childContext = withParent(context, scope);
      if (!collectAggregate(target, index + 1, answers[nested.id], childContext, result))
        return false;
      continue;
    }

    if (target.where && scope) {
      const included = evaluateCondition(target.where, scope.scalars, scope.decimals, context);
      if (included === undefined) return false;
      if (!included) continue;
    }

    if (target.field) {
      if (target.field.type === "calculated" || target.field.type === "calculated_decimal") {
        // The active projection already computed this row. Never read unprojected input.
        const value = answers[target.field.id];
        if (typeof value !== "number" && typeof value !== "string") return false;
        result.values.push(value);
        continue;
      }
      if (target.field.type === "custom") {
        const value = expressionValue(answers[target.field.id]);
        if (!isScalarAnswer(value)) return false;
        result.values.push(value);
        continue;
      }
      const checked = checkFieldValue(target.field, answers[target.field.id]);
      if ("error" in checked || !isScalarAnswer(checked.value)) {
        return false;
      }
      result.values.push(checked.value);
    } else {
      result.count += 1;
    }
  }
  return true;
}

function evaluateRepeatAggregate(
  aggregate: RepeatAggregate,
  groups: GroupIndex,
  answers: ReadonlyMap<string, AnswerValue>,
  context?: ConditionValues,
): AggregateResult | null {
  const target = aggregateTarget(aggregate, groups);
  const root = target?.groups[0];
  if (!target || !root) return null;

  const result: AggregateResult = { count: 0, values: [] };
  return collectAggregate(target, 0, answers.get(root.id), context, result) ? result : null;
}

function activeItemInput(
  declared: readonly GroupField[],
  active: readonly GroupField[],
  values: Answers,
): Answers {
  const knownIds = new Set(declared.map((field) => field.id));
  const activeIds = new Set(active.map((field) => field.id));
  // Unknown keys still reach validation. Only declared inactive answers are filtered out.
  const entries = Object.entries(values).filter(([id]) => activeIds.has(id) || !knownIds.has(id));
  return Object.fromEntries(entries);
}

interface GroupValidationOptions {
  readonly complete: boolean;
  readonly customFields?: CustomFields | undefined;
  readonly context?: ConditionValues | undefined;
  readonly repeatItems?: RepeatItemProgress[] | undefined;
}

function inspectRepeatItem(
  group: RepeatField,
  scope: ReturnType<typeof itemScope>,
  path: readonly string[],
  options: GroupValidationOptions,
  issues: Issue[],
): void {
  const { repeatItems, context } = options;
  for (const issue of scope.calculationIssues)
    issues.push({ ...issue, path: [...path, ...issue.path] });
  if (!repeatItems && !group.checks?.length) return;

  const fieldIds = scope.fields.map((field) => field.id);
  if (repeatItems) {
    repeatItems.push({
      path,
      fieldIds,
      requiredFieldIds: requiredFieldIds(scope.fields),
      ...(Object.keys(scope.calculations).length && { calculations: scope.calculations }),
      ...(Object.keys(scope.decimalCalculations).length && {
        decimalCalculations: scope.decimalCalculations,
      }),
      ...(Object.keys(scope.availableOptionIds).length > 0 && {
        availableOptionIds: scope.availableOptionIds,
      }),
    });
  }
  if (group.checks?.length) {
    appendCheckIssues(
      group.checks,
      {
        answers: scope.scalars,
        decimals: scope.decimals,
        ...(context && { context }),
        fieldIds,
        fieldPath: path,
        fallbackPath: path,
      },
      issues,
    );
  }
}

function checkRepeatItems(
  field: RepeatField,
  items: readonly RepeatItem[],
  options: GroupValidationOptions,
  path: readonly string[],
): Checked<readonly RepeatItem[]> {
  if (items.length > field.maxItems) {
    return { ok: false, issues: [{ code: "too_many_items", path }] };
  }

  const issues: Issue[] = [];
  const minimum = Math.max(field.minItems ?? 0, field.required ? 1 : 0);
  const { complete, context } = options;
  if (complete && items.length < minimum) {
    issues.push({ code: "too_few_items", path });
  }

  const normalizedItems: RepeatItem[] = [];
  const uniqueRows: RepeatUniqueRow[] = [];
  for (const item of items) {
    const itemPath = [...path, item.id];
    const scope = complete ? itemScope(field, item.values, context) : undefined;
    const fields = scope?.fields ?? field.fields;
    const values = scope ? activeItemInput(field.fields, fields, item.values) : item.values;
    if (scope) {
      if (field.uniqueKeys?.length) {
        uniqueRows.push({ id: item.id, answers: scope.scalars });
      }
      inspectRepeatItem(field, scope, itemPath, options, issues);
    }

    const childOptions = scope ? { ...options, context: withParent(context, scope) } : options;
    const checked = validateGroupAnswers(fields, values, childOptions, itemPath);
    if (checked.ok) {
      normalizedItems.push(Object.freeze({ id: item.id, values: Object.freeze(checked.value) }));
    } else {
      issues.push(...checked.issues);
    }
  }

  if (field.uniqueKeys?.length && uniqueRows.length > 1) {
    appendRepeatUniqueIssues(field.uniqueKeys, uniqueRows, path, issues);
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: Object.freeze(normalizedItems) };
}

export function validateGroupAnswers(
  fields: readonly GroupField[],
  input: Readonly<Record<string, unknown>>,
  options: GroupValidationOptions,
  path: readonly string[] = [],
): Checked<Answers> {
  const { complete, customFields } = options;
  const scalarFields: Field[] = [];
  const groups: RepeatField[] = [];
  const extensions: CustomField[] = [];
  const scalarInput = { ...input };
  const issues: Issue[] = [];

  for (const field of fields) {
    if (field.type === "repeat") {
      groups.push(field);
      delete scalarInput[field.id];
    } else if (field.type === "custom") {
      extensions.push(field);
      delete scalarInput[field.id];
    } else {
      if (field.type === "calculated" || field.type === "calculated_decimal") {
        if (Object.hasOwn(input, field.id)) {
          issues.push({ code: "read_only", path: [...path, field.id] });
          delete scalarInput[field.id];
        }
        continue;
      }
      scalarFields.push(field);
    }
  }

  const checked = validateFieldAnswers(scalarFields, scalarInput, complete);
  const answers: Record<string, AnswerValue> = {};

  if (checked.ok) {
    Object.assign(answers, checked.value);
  } else {
    for (const issue of checked.issues) {
      issues.push({ ...issue, path: [...path, ...issue.path] });
    }
  }

  for (const group of groups) {
    const groupPath = [...path, group.id];
    if (!Object.hasOwn(input, group.id)) {
      if (complete && (group.required || (group.minItems ?? 0) > 0)) {
        issues.push({ code: "required", path: groupPath });
      }
      continue;
    }

    const parsed = parseRepeatItems(input[group.id], groupPath);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }

    const result = checkRepeatItems(group, parsed.value, options, groupPath);
    if (result.ok) answers[group.id] = result.value;
    else issues.push(...result.issues);
  }

  for (const field of extensions) {
    const fieldPath = [...path, field.id];
    if (!Object.hasOwn(input, field.id)) {
      if (complete && field.required) issues.push({ code: "required", path: fieldPath });
      continue;
    }

    const result = normalizeCustomAnswer(field, input[field.id], customFields, fieldPath, complete);
    if (result.ok) answers[field.id] = result.value;
    else issues.push(...result.issues);
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: answers };
}
