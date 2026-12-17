import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { FlowDefinition } from "./definition.ts";
import { invalidAt } from "./fields.ts";
import type { Checked } from "./fields.ts";
import type { LayoutNode } from "./layout.ts";

export interface MoveDefinitionStepOptions {
  readonly stepId: string;
  /** Insert before this step, or append when omitted. */
  readonly beforeStepId?: string;
}

export interface MoveDefinitionLayoutNodeOptions {
  readonly stepId: string;
  readonly nodeIndex: number;
  /** Insert before this index in the original layout, or append when omitted. */
  readonly beforeIndex?: number;
}

export function readFlowDefinition(
  input: unknown,
  customFields?: CustomFields,
): Checked<FlowDefinition> {
  const parsed = validateDefinition(input, customFields);
  if (!parsed.ok) return parsed;
  if (parsed.value.formatVersion !== 2) return invalidAt(["formatVersion"]);
  return { ok: true, value: parsed.value };
}

/** Both positions are indexes in the original list. Its length means append. */
export function moveBefore<T>(items: readonly T[], from: number, before: number): readonly T[] {
  if (from === before || from + 1 === before) return items;

  const reordered = [...items];
  const moved = reordered.splice(from, 1);
  const destination = from < before ? before - 1 : before;
  reordered.splice(destination, 0, ...moved);
  return reordered;
}

/** Move a step and validate the resulting route and field dependencies. */
export function moveDefinitionStep(
  input: unknown,
  options: MoveDefinitionStepOptions,
  customFields?: CustomFields,
): Checked<FlowDefinition> {
  const parsed = readFlowDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  const { steps } = parsed.value;
  const from = steps.findIndex((step) => step.id === options.stepId);
  if (from < 0) return invalidAt(["stepId"]);

  const before =
    options.beforeStepId === undefined
      ? steps.length
      : steps.findIndex((step) => step.id === options.beforeStepId);
  if (before < 0) return invalidAt(["beforeStepId"]);

  const reordered = moveBefore(steps, from, before);
  if (reordered === steps) return parsed;
  return readFlowDefinition({ ...parsed.value, steps: reordered }, customFields);
}

function hasIndex(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

/** Change display order without changing field evaluation order. */
export function moveDefinitionLayoutNode(
  input: unknown,
  options: MoveDefinitionLayoutNodeOptions,
  customFields?: CustomFields,
): Checked<FlowDefinition> {
  const parsed = readFlowDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  const { steps } = parsed.value;
  const step = steps.find(({ id }) => id === options.stepId);
  if (!step) return invalidAt(["stepId"]);

  const layout =
    step.layout ?? step.fields.map(({ id }): LayoutNode => ({ type: "field", field: id }));
  if (!hasIndex(options.nodeIndex, layout.length)) return invalidAt(["nodeIndex"]);
  if (options.beforeIndex !== undefined && !hasIndex(options.beforeIndex, layout.length)) {
    return invalidAt(["beforeIndex"]);
  }

  const reordered = moveBefore(layout, options.nodeIndex, options.beforeIndex ?? layout.length);
  if (reordered === layout) return parsed;

  // Reordering preserves every placement and the layout limits already checked above.
  const updated = steps.map((candidate) =>
    candidate === step ? { ...step, layout: reordered } : candidate,
  );
  return { ok: true, value: { ...parsed.value, steps: updated } };
}
