import { moveBefore, readFlowDefinition } from "./author-order.ts";
import type { CustomFields } from "./custom.ts";
import type { FlowDefinition, FlowField, Step } from "./definition.ts";
import { withoutStepField } from "./definition-reference.ts";
import { invalidAt } from "./fields.ts";
import type { Checked } from "./fields.ts";
import type { LayoutNode } from "./layout.ts";
import type { RepeatField } from "./repeat.ts";

export interface MoveDefinitionFieldOptions {
  readonly fieldId: string;
  readonly toStepId: string;
  /** Scope the edit to a repeat in this step. Use authored group IDs from outermost to innermost. */
  readonly repeatPath?: readonly [string, ...string[]];
  /** Place the field before this field in the destination, or append it when omitted. */
  readonly beforeFieldId?: string;
}

function insertField(step: Step, field: FlowField, beforeFieldId: string | undefined): Step {
  const fields = [...step.fields];
  const position =
    beforeFieldId === undefined
      ? fields.length
      : fields.findIndex(({ id }) => id === beforeFieldId);
  fields.splice(position, 0, field);
  if (!step.layout) return { ...step, fields };

  const layout: LayoutNode[] = [...step.layout];
  const placement =
    beforeFieldId === undefined
      ? layout.length
      : layout.findIndex((node) => node.type === "field" && node.field === beforeFieldId);
  layout.splice(placement, 0, { type: "field", field: field.id });
  return { ...step, fields, layout };
}

function moveTopLevelField(
  definition: FlowDefinition,
  options: MoveDefinitionFieldOptions,
): Checked<readonly Step[]> {
  const { fieldId, toStepId, beforeFieldId } = options;
  const source = definition.steps.find((step) => step.fields.some((field) => field.id === fieldId));
  const field = source?.fields.find((field) => field.id === fieldId);
  if (!source || !field) return invalidAt(["fieldId"]);

  const destination = definition.steps.find((step) => step.id === toStepId);
  if (!destination) return invalidAt(["toStepId"]);
  if (beforeFieldId !== undefined && !destination.fields.some(({ id }) => id === beforeFieldId)) {
    return invalidAt(["beforeFieldId"]);
  }
  if (beforeFieldId === fieldId) return { ok: true, value: definition.steps };

  const steps = definition.steps.map((step) => {
    let updated = step;
    if (step === source) updated = withoutStepField(updated, fieldId);
    if (step === destination) updated = insertField(updated, field, beforeFieldId);
    return updated;
  });
  return { ok: true, value: steps };
}

function reorderRepeatChildren(
  fields: RepeatField["fields"],
  options: MoveDefinitionFieldOptions,
): Checked<RepeatField["fields"]> {
  const from = fields.findIndex(({ id }) => id === options.fieldId);
  if (from < 0) return invalidAt(["fieldId"]);

  const before =
    options.beforeFieldId === undefined
      ? fields.length
      : fields.findIndex(({ id }) => id === options.beforeFieldId);
  if (before < 0) return invalidAt(["beforeFieldId"]);

  return { ok: true, value: moveBefore(fields, from, before) };
}

function moveInRepeat(
  fields: RepeatField["fields"],
  path: readonly string[],
  options: MoveDefinitionFieldOptions,
): Checked<RepeatField["fields"]> {
  const [groupId, ...rest] = path;
  if (path.length === 0) return reorderRepeatChildren(fields, options);

  const index = fields.findIndex(({ id }) => id === groupId);
  const child = fields[index];
  if (child?.type !== "repeat") return invalidAt(["repeatPath"]);

  const moved = moveInRepeat(child.fields, rest, options);
  if (!moved.ok) return moved;
  if (moved.value === child.fields) return { ok: true, value: fields };

  const updated = [...fields];
  updated[index] = { ...child, fields: moved.value };
  return { ok: true, value: updated };
}

function moveRepeatField(
  definition: FlowDefinition,
  options: MoveDefinitionFieldOptions,
  [outerId, ...nested]: readonly [string, ...string[]],
): Checked<readonly Step[]> {
  const step = definition.steps.find(({ id }) => id === options.toStepId);
  if (!step) return invalidAt(["toStepId"]);

  const group = step.fields.find(({ id }) => id === outerId);
  if (group?.type !== "repeat") return invalidAt(["repeatPath"]);

  const moved = moveInRepeat(group.fields, nested, options);
  if (!moved.ok) return moved;
  if (moved.value === group.fields) return { ok: true, value: definition.steps };

  const fields = step.fields.map((field) =>
    field === group ? { ...group, fields: moved.value } : field,
  );
  const steps = definition.steps.map((candidate) =>
    candidate === step ? { ...step, fields } : candidate,
  );
  return { ok: true, value: steps };
}

/** Move a top-level field or reorder siblings inside one repeat group. */
export function moveDefinitionField(
  input: unknown,
  options: MoveDefinitionFieldOptions,
  customFields?: CustomFields,
): Checked<FlowDefinition> {
  const parsed = readFlowDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  const { repeatPath } = options;
  const steps = repeatPath
    ? moveRepeatField(parsed.value, options, repeatPath)
    : moveTopLevelField(parsed.value, options);
  if (!steps.ok) return steps;
  if (steps.value === parsed.value.steps) return parsed;

  return readFlowDefinition({ ...parsed.value, steps: steps.value }, customFields);
}
