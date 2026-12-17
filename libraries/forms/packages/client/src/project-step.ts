import type {
  Answers,
  AnswerValue,
  ChoiceOption,
  Definition,
  FlowField,
  LayoutNode,
  Progress,
  ProgressStep,
  RepeatField,
  RepeatItem,
  RepeatItemProgress,
} from "@makerkit/forms";

type FieldPath = readonly [string, ...string[]];
type FieldScope = Pick<ProgressStep, "fieldIds" | "requiredFieldIds" | "availableOptionIds">;

export interface ProjectFormStepOptions {
  readonly definition: Definition;
  readonly step: ProgressStep;
  readonly answers: Answers;
  readonly calculations?: Progress["calculations"];
  readonly decimalCalculations?: Progress["decimalCalculations"];
}

export interface FormRenderRow {
  readonly id: string;
  readonly fields: readonly FormRenderField[];
}

export interface FormRenderField {
  readonly type: "field";
  readonly path: FieldPath;
  readonly field: FlowField;
  readonly required: boolean;
  /** For repeat groups, read projected rows instead. */
  readonly value?: AnswerValue;
  /** Resolved choices in authored order, including an empty list when none are available. */
  readonly options?: readonly ChoiceOption[];
  readonly rows?: readonly FormRenderRow[];
}

export type FormRenderNode = FormRenderField | Exclude<LayoutNode, { type: "field" }>;

interface Projection {
  readonly repeatItems: ReadonlyMap<string, RepeatItemProgress>;
  readonly calculations: Progress["calculations"];
  readonly decimalCalculations: Progress["decimalCalculations"];
}

function ownValue<T>(values: Readonly<Record<string, T>> | undefined, id: string): T | undefined {
  if (values && Object.hasOwn(values, id)) return values[id];
  return undefined;
}

function readRows(value: AnswerValue | undefined): readonly RepeatItem[] {
  if (!Array.isArray(value)) return [];
  const rows = value as readonly (string | RepeatItem)[];
  return rows.every((row) => typeof row === "object" && row !== null) ? rows : [];
}

function visibleInRow(field: FlowField, scope: FieldScope | undefined): boolean {
  if (scope) return scope.fieldIds.includes(field.id);

  // A recently added or locally invalid row might not have a preview yet.
  return field.visibleWhen === undefined;
}

function requiredInScope(field: FlowField, scope: FieldScope | undefined): boolean {
  if (scope) return scope.requiredFieldIds.includes(field.id);
  if ("required" in field && field.required === true) return true;
  if (field.type === "repeat") return (field.minItems ?? 0) > 0;
  if (field.type === "multi_lookup") return (field.minSelections ?? 0) > 0;
  if (field.type === "boolean") return field.constraints?.mustBeTrue === true;
  return field.type === "attachment" && (field.minFiles ?? 0) > 0;
}

function projectOptions(
  field: Extract<FlowField, { type: "choice" | "multi_choice" }>,
  scope: FieldScope | undefined,
): readonly ChoiceOption[] {
  const available = ownValue(scope?.availableOptionIds, field.id);
  if (available) {
    const ids = new Set(available);
    return field.options.filter((option) => ids.has(option.id));
  }

  // Avoid showing guarded choices until their scoped availability has been evaluated.
  return field.options.filter((option) => option.visibleWhen === undefined);
}

function projectRows(
  field: RepeatField,
  path: FieldPath,
  value: AnswerValue | undefined,
  projection: Projection,
): readonly FormRenderRow[] {
  return readRows(value).map((row) => {
    const rowPath = [...path, row.id] as const;
    const scope = projection.repeatItems.get(JSON.stringify(rowPath));
    const fields: FormRenderField[] = [];
    const rowProjection = {
      repeatItems: projection.repeatItems,
      calculations: scope?.calculations,
      decimalCalculations: scope?.decimalCalculations,
    };
    for (const child of field.fields) {
      if (!visibleInRow(child, scope)) continue;

      fields.push(projectField(child, [...rowPath, child.id], row.values, scope, rowProjection));
    }
    return { id: row.id, fields };
  });
}

function projectField(
  field: FlowField,
  path: FieldPath,
  answers: Answers,
  scope: FieldScope | undefined,
  projection: Projection,
): FormRenderField {
  const view = { type: "field" as const, path, field, required: requiredInScope(field, scope) };
  const { id } = field;
  if (field.type === "calculated" || field.type === "calculated_decimal") {
    const value =
      field.type === "calculated"
        ? ownValue(projection.calculations, id)
        : ownValue(projection.decimalCalculations, id);
    return value === undefined ? view : { ...view, value };
  }

  const answer = ownValue(answers, id);
  if (field.type === "repeat") {
    return { ...view, rows: projectRows(field, path, answer, projection) };
  }

  if (field.type === "choice" || field.type === "multi_choice") {
    const options = projectOptions(field, scope);
    return answer === undefined ? { ...view, options } : { ...view, value: answer, options };
  }
  return answer === undefined ? view : { ...view, value: answer };
}

/** Project active controls in display order without re-evaluating rules or trusted context. */
export function projectFormStep(options: ProjectFormStepOptions): readonly FormRenderNode[] {
  const { definition, step, answers, calculations, decimalCalculations } = options;
  const authored =
    definition.formatVersion === 1
      ? { id: "form", fields: definition.fields, layout: undefined }
      : definition.steps.find(({ id }) => id === step.id);
  if (!authored || authored.id !== step.id) return [];

  const layout =
    authored.layout ?? authored.fields.map(({ id }): LayoutNode => ({ type: "field", field: id }));
  const fields = new Map<string, FlowField>(authored.fields.map((field) => [field.id, field]));
  const visible = new Set(step.fieldIds);
  const repeatItems = new Map<string, RepeatItemProgress>();
  for (const item of step.repeatItems ?? []) {
    repeatItems.set(JSON.stringify(item.path), item);
  }
  const projection: Projection = { repeatItems, calculations, decimalCalculations };

  const nodes: FormRenderNode[] = [];
  for (const node of layout) {
    if (node.type !== "field") {
      nodes.push(node);
      continue;
    }
    const field = fields.get(node.field);
    if (field && visible.has(field.id)) {
      nodes.push(projectField(field, [field.id], answers, step, projection));
    }
  }
  return nodes;
}
