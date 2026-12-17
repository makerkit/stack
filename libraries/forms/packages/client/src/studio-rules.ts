import type {
  Condition,
  ConditionReference,
  ContextField,
  FlowDefinition,
  FlowField,
  ScalarAnswer,
  StudioFieldScope,
} from "@makerkit/forms-core";

export type StudioRuleOperator = "equals" | "present" | "includes" | "lt" | "lte" | "gt" | "gte";

export interface StudioRuleOperand {
  readonly reference: ConditionReference;
  readonly label: string;
  readonly input: "boolean" | "options" | "number" | "date" | "time" | "text";
  readonly operators: readonly StudioRuleOperator[];
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

type StudioLocation = StudioFieldScope & { readonly fieldId?: string };

function preceding(fields: readonly FlowField[], stop?: string): readonly FlowField[] {
  if (stop === undefined) return fields;
  const index = fields.findIndex(({ id }) => id === stop);
  return index < 0 ? [] : fields.slice(0, index);
}

function operandOf(
  field: FlowField | ContextField,
  source?: ConditionReference["source"],
): StudioRuleOperand | undefined {
  if (field.type === "custom" || field.type === "repeat") return undefined;
  const reference = { field: field.id, ...(source && { source }) };
  const base = { reference, label: field.label };
  if (field.type === "choice" || field.type === "multi_choice") {
    const options = field.options.map(({ id, label }) => ({ value: id, label }));
    const operators =
      field.type === "choice"
        ? (["present", "equals"] as const)
        : (["present", "includes"] as const);
    return { ...base, input: "options", operators, options };
  }
  if (field.type === "attachment") return { ...base, input: "text", operators: ["present"] };
  if (field.type === "multi_lookup")
    return { ...base, input: "text", operators: ["present", "includes"] };
  if (field.type === "boolean")
    return { ...base, input: "boolean", operators: ["present", "equals"] };

  const numeric = field.type === "number" || field.type === "rating" || field.type === "calculated";
  const ordered =
    numeric ||
    field.type === "decimal" ||
    field.type === "calculated_decimal" ||
    field.type === "date" ||
    field.type === "time";
  const operators: readonly StudioRuleOperator[] = ordered
    ? ["present", "equals", "lt", "lte", "gt", "gte"]
    : ["present", "equals"];
  if (field.type === "date" || field.type === "time") {
    return { ...base, input: field.type, operators };
  }

  const input = numeric ? "number" : "text";
  return { ...base, input, operators };
}

function appendOperands(
  into: StudioRuleOperand[],
  fields: readonly (FlowField | ContextField)[],
  source?: ConditionReference["source"],
): void {
  for (const field of fields) {
    const operand = operandOf(field, source);
    if (operand) into.push(operand);
  }
}

/** List scoped operands for common guided conditions. The core validator checks authored values. */
export function listStudioRuleOperands(
  definition: FlowDefinition,
  location: StudioLocation,
): readonly StudioRuleOperand[] {
  const pageIndex = definition.steps.findIndex(({ id }) => id === location.stepId);
  const step = definition.steps[pageIndex];
  if (!step) return [];

  const groups = location.groups ?? [];
  const earlierPages = definition.steps.slice(0, pageIndex).flatMap(({ fields }) => fields);
  const operands: StudioRuleOperand[] = [];
  if (!groups.length) {
    appendOperands(operands, [...earlierPages, ...preceding(step.fields, location.fieldId)]);
  } else {
    appendOperands(operands, [...earlierPages, ...preceding(step.fields, groups[0])], "form");
    let fields = step.fields;
    let parent: readonly FlowField[] = [];
    for (const groupId of groups) {
      const group = fields.find(({ id }) => id === groupId);
      if (group?.type !== "repeat") return [];
      parent = preceding(fields, groupId);
      fields = group.fields;
    }
    appendOperands(operands, preceding(fields, location.fieldId));
    if (groups.length > 1) appendOperands(operands, parent, "parent");
  }
  appendOperands(operands, definition.context ?? [], "context");
  return operands;
}

/** Convert an inspector input into a typed condition while retaining the operand's scope. */
export function createStudioRuleClause(
  operand: StudioRuleOperand,
  operator: StudioRuleOperator,
  raw: string,
): Condition | undefined {
  if (!operand.operators.includes(operator)) return undefined;
  const { reference } = operand;
  if (operator === "present") return { ...reference, op: operator };

  let value: ScalarAnswer = raw;
  if (operand.input === "boolean") {
    if (raw !== "true" && raw !== "false") return undefined;
    value = raw === "true";
  } else if (operand.input === "number") {
    if (!raw.trim() || !Number.isFinite(Number(raw))) return undefined;
    value = Number(raw);
  } else if (
    operand.input === "options" &&
    !operand.options?.some((option) => option.value === raw)
  ) {
    return undefined;
  }

  if (operator === "equals") return { ...reference, equals: value };
  if (operator === "includes") return { ...reference, op: operator, value: raw };
  if (typeof value === "boolean") return undefined;
  return { ...reference, op: operator, value };
}
