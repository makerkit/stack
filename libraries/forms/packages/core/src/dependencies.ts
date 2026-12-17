import type { Formula } from "./calculation.ts";
import type { AnswerCheck } from "./checks.ts";
import type { Condition, ConditionReference } from "./condition.ts";
import type { CustomFields } from "./custom.ts";
import type { DecimalFormula } from "./decimal-calculation.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition, FlowField } from "./definition.ts";
import type { Checked, ScalarAnswer } from "./fields.ts";

type Path = readonly string[];

export interface DefinitionDependency {
  /** Path to the property that contains the reference. */
  readonly source: Path;
  /** Path to the referenced definition node. */
  readonly target: Path;
}

interface Node {
  readonly path: Path;
  readonly fields?: Nodes;
  readonly options?: Nodes;
}

type Nodes = ReadonlyMap<string, Node>;

interface Scope {
  readonly local: Nodes;
  readonly form?: Nodes;
  readonly parent?: Nodes;
  readonly context?: Nodes;
}

function indexNodes(entries: readonly { readonly id: string }[] | undefined, path: Path): Nodes {
  return new Map(entries?.map(({ id }, index) => [id, { path: [...path, String(index)] }]));
}

function indexFields(fields: readonly FlowField[], path: Path): Nodes {
  return new Map(
    fields.map((field, index) => {
      const fieldPath = [...path, String(index)];
      const node: Node = { path: fieldPath };
      if (field.type === "repeat") {
        return [field.id, { ...node, fields: indexFields(field.fields, [...fieldPath, "fields"]) }];
      }
      if (field.type === "choice" || field.type === "multi_choice") {
        return [
          field.id,
          { ...node, options: indexNodes(field.options, [...fieldPath, "options"]) },
        ];
      }
      return [field.id, node];
    }),
  );
}

function conditionField(reference: ConditionReference, scope: Scope): Node | undefined {
  const fields = reference.source === undefined ? scope.local : scope[reference.source];
  return fields?.get(reference.field);
}

/** Inspect direct references in a valid definition, using paths into the supplied document. */
export function inspectDefinitionDependencies(
  input: unknown,
  customFields?: CustomFields,
): Checked<readonly DefinitionDependency[]> {
  const parsed = validateDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  return { ok: true, value: collectDefinitionDependencies(parsed.value) };
}

export function collectDefinitionDependencies(
  definition: Definition,
): readonly DefinitionDependency[] {
  const dependencies: DefinitionDependency[] = [];
  if (definition.formatVersion === 1) return dependencies;

  const steps = indexNodes(definition.steps, ["steps"]);
  const outcomes = indexNodes(definition.outcomes, ["outcomes"]);
  const context = indexFields(definition.context ?? [], ["context"]);
  const collections = definition.steps.map((step, index) =>
    indexFields(step.fields, ["steps", String(index), "fields"]),
  );
  const form = new Map<string, Node>();
  for (const collection of collections) {
    for (const [id, node] of collection) form.set(id, node);
  }
  const formScope = { local: form, context };
  const scores = indexNodes(definition.privateScores, ["privateScores"]);

  function add(source: Path, target: Node | undefined): void {
    if (target) dependencies.push({ source, target: target.path });
  }

  function addOption(path: Path, node: Node | undefined, value: ScalarAnswer): void {
    if (typeof value === "string") add(path, node?.options?.get(value));
  }

  function condition(rule: Condition | undefined, path: Path, scope: Scope): void {
    if (!rule) return;

    if ("field" in rule) {
      const target = conditionField(rule, scope);
      add([...path, "field"], target);
      if ("condition" in rule && target?.fields) {
        condition(rule.condition, [...path, "condition"], {
          local: target.fields,
          form: scope.local,
          context,
        });
      }
      if ("equals" in rule) addOption([...path, "equals"], target, rule.equals);
      if ("op" in rule && rule.op === "includes") addOption([...path, "value"], target, rule.value);
      if (
        "op" in rule &&
        (rule.op === "in" || rule.op === "includes_all" || rule.op === "includes_any")
      ) {
        for (const [index, value] of rule.values.entries()) {
          addOption([...path, "values", String(index)], target, value);
        }
      }
      return;
    }

    switch (rule.op) {
      case "compare_fields":
        add([...path, "left", "field"], conditionField(rule.left, scope));
        add([...path, "right", "field"], conditionField(rule.right, scope));
        break;
      case "not":
        condition(rule.condition, [...path, "condition"], scope);
        break;
      case "all":
      case "any":
        for (const [index, child] of rule.conditions.entries()) {
          condition(child, [...path, "conditions", String(index)], scope);
        }
        break;
    }
  }

  function aggregate(value: Extract<Formula, { group: unknown }>, path: Path): void {
    const groupIds = typeof value.group === "string" ? [value.group] : value.group;
    let local: Nodes = form;
    let parent: Nodes | undefined;
    for (const [index, id] of groupIds.entries()) {
      const group = local.get(id);
      const segment = typeof value.group === "string" ? [] : [String(index)];
      add([...path, "group", ...segment], group);
      if (!group?.fields) return;

      parent = index === 0 ? undefined : local;
      local = group.fields;
    }

    if (value.op !== "count") add([...path, "field"], local.get(value.field));
    condition(value.where, [...path, "where"], { local, form, context, ...(parent && { parent }) });
  }

  function formula(value: Formula | DecimalFormula, path: Path, scope: Scope): void {
    switch (value.op) {
      case "value":
        break;
      case "days_between":
        add([...path, "start"], scope.local.get(value.start));
        add([...path, "end"], scope.local.get(value.end));
        break;
      case "coalesce":
        for (const [index, operand] of value.values.entries())
          formula(operand, [...path, "values", String(index)], scope);
        break;
      case "switch":
        for (const [index, branch] of value.cases.entries()) {
          const location = [...path, "cases", String(index)];
          condition(branch.when, [...location, "when"], scope);
          formula(branch.value, [...location, "value"], scope);
        }
        formula(value.otherwise, [...path, "otherwise"], scope);
        break;
      case "text_length":
      case "field":
        add([...path, "field"], scope.local.get(value.field));
        break;
      case "match": {
        const node = form.get(value.field);
        add([...path, "field"], node);
        addOption([...path, "equals"], node, value.equals);
        break;
      }
      case "min":
      case "max":
      case "average":
      case "distinct_count":
      case "sum":
      case "count":
        aggregate(value, path);
        break;
      case "if":
        condition(value.when, [...path, "when"], scope);
        formula(value.value, [...path, "value"], scope);
        formula(value.otherwise, [...path, "otherwise"], scope);
        break;
      case "fallback":
        formula(value.value, [...path, "value"], scope);
        formula(value.otherwise, [...path, "otherwise"], scope);
        break;
      case "abs":
      case "floor":
      case "ceiling":
      case "round":
        formula(value.value, [...path, "value"], scope);
        break;
      case "add":
      case "subtract":
      case "multiply":
      case "modulo":
      case "divide":
        formula(value.left, [...path, "left"], scope);
        formula(value.right, [...path, "right"], scope);
    }
  }

  function checks(
    rules: readonly AnswerCheck[] | undefined,
    path: Path,
    scope: Scope,
    errorFields: Nodes,
  ): void {
    for (const [index, check] of (rules ?? []).entries()) {
      const checkPath = [...path, String(index)];
      condition(check.assert, [...checkPath, "assert"], scope);
      condition(check.when, [...checkPath, "when"], scope);
      if (check.fieldId) add([...checkPath, "fieldId"], errorFields.get(check.fieldId));
    }
  }

  function fieldRules(field: FlowField, node: Node, scope: Scope): void {
    const { path } = node;
    if (field.type === "lookup" || field.type === "multi_lookup") {
      for (const [index, binding] of (field.bindings ?? []).entries())
        add([...path, "bindings", String(index), "field"], scope.local.get(binding.field));
    }
    condition(field.visibleWhen, [...path, "visibleWhen"], scope);
    if ("requiredWhen" in field) condition(field.requiredWhen, [...path, "requiredWhen"], scope);

    if (field.type === "choice" || field.type === "multi_choice") {
      for (const [index, option] of field.options.entries()) {
        condition(option.visibleWhen, [...path, "options", String(index), "visibleWhen"], scope);
      }
    }
    if (field.type === "calculated" || field.type === "calculated_decimal") {
      formula(field.formula, [...path, "formula"], scope);
    }
    if (field.type !== "repeat" || !node.fields) return;

    const local = node.fields;
    const childScope = { local, form, context, ...(scope.form && { parent: scope.local }) };
    for (const child of field.fields) {
      const childNode = local.get(child.id);
      if (childNode) fieldRules(child, childNode, childScope);
    }
    checks(field.checks, [...path, "checks"], childScope, local);
    for (const [index, key] of (field.uniqueKeys ?? []).entries()) {
      for (const [part, id] of key.fields.entries()) {
        add([...path, "uniqueKeys", String(index), "fields", String(part)], local.get(id));
      }
    }
  }

  for (const field of definition.context ?? []) {
    const node = context.get(field.id);
    if (!node?.options || field.defaultValue === undefined) continue;

    // Multi-choice defaults are sorted by validation. Point to the containing property.
    const path = [...node.path, "defaultValue"];
    const values =
      typeof field.defaultValue === "string" ? [field.defaultValue] : field.defaultValue;
    if (Array.isArray(values)) {
      for (const value of values as readonly unknown[]) {
        if (typeof value === "string") add(path, node.options.get(value));
      }
    }
  }

  for (const [index, step] of definition.steps.entries()) {
    const path = ["steps", String(index)];
    const collection = collections[index];
    if (!collection) continue;
    for (const field of step.fields) {
      const node = collection.get(field.id);
      if (node) fieldRules(field, node, formScope);
    }
    checks(step.checks, [...path, "checks"], formScope, collection);
    for (const [part, node] of (step.layout ?? []).entries()) {
      if (node.type === "field")
        add([...path, "layout", String(part), "field"], collection.get(node.field));
    }
    for (const [part, branch] of (step.branches ?? []).entries()) {
      const branchPath = [...path, "branches", String(part)];
      condition(branch.when, [...branchPath, "when"], formScope);
      if (typeof branch.to === "string") add([...branchPath, "to"], steps.get(branch.to));
      if (branch.to && typeof branch.to === "object") {
        add([...branchPath, "to", "outcome"], outcomes.get(branch.to.outcome));
      }
    }
  }

  const scoreFields = new Map([...form, ...scores]);
  for (const [index, score] of (definition.privateScores ?? []).entries()) {
    formula(score.formula, ["privateScores", String(index), "formula"], {
      local: scoreFields,
      context,
    });
  }
  for (const [index, rule] of (definition.privateOutcomeRules ?? []).entries()) {
    const path = ["privateOutcomeRules", String(index)];
    condition(rule.when, [...path, "when"], { local: scores });
    add([...path, "outcomeId"], outcomes.get(rule.outcomeId));
  }
  if (definition.defaultOutcome) add(["defaultOutcome"], outcomes.get(definition.defaultOutcome));

  return dependencies;
}
