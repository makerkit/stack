import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { FlowDefinition, Step } from "./definition.ts";
import { elementAt, updateReference } from "./definition-reference.ts";
import { collectDefinitionDependencies } from "./dependencies.ts";
import { invalidAt, isFieldId, isRecord, MAX_FIELD_ID_LENGTH } from "./fields.ts";
import type { Checked } from "./fields.ts";

export interface CopyDefinitionStepOptions {
  readonly stepId: string;
  readonly newStepId: string;
  /** Optional overrides for the new IDs of top-level fields in the copied step. */
  readonly fieldIds?: Readonly<Record<string, string>>;
}

export interface CopiedDefinitionStep {
  readonly definition: FlowDefinition;
  readonly stepId: string;
  /** Maps each original top-level field ID to its ID in the copy. */
  readonly fieldIds: Readonly<Record<string, string>>;
}

function unusedCopyId(original: string, reserved: ReadonlySet<string>): string {
  let attempt = 1;
  while (true) {
    const suffix = attempt === 1 ? "_copy" : "_copy" + attempt;
    const candidate = original.slice(0, MAX_FIELD_ID_LENGTH - suffix.length) + suffix;
    if (!reserved.has(candidate)) return candidate;

    attempt += 1;
  }
}

function allocateFieldIds(
  definition: FlowDefinition,
  step: Step,
  overrides: Readonly<Record<string, string>>,
): Checked<ReadonlyMap<string, string>> {
  const reserved = new Set<string>();
  for (const existing of definition.steps) {
    for (const field of existing.fields) reserved.add(field.id);
  }
  for (const score of definition.privateScores ?? []) reserved.add(score.id);

  const sourceIds = new Set(step.fields.map((field) => field.id));
  const fieldIds = new Map<string, string>();
  for (const [source, id] of Object.entries(overrides)) {
    if (!sourceIds.has(source) || !isFieldId(id) || reserved.has(id)) {
      return invalidAt(["fieldIds", source]);
    }

    fieldIds.set(source, id);
    reserved.add(id);
  }

  for (const field of step.fields) {
    if (fieldIds.has(field.id)) continue;

    const id = unusedCopyId(field.id, reserved);
    fieldIds.set(field.id, id);
    reserved.add(id);
  }
  return { ok: true, value: fieldIds };
}

function copyStep(
  definition: FlowDefinition,
  step: Step,
  position: number,
  id: string,
  fieldIds: ReadonlyMap<string, string>,
): Step {
  const copy = { ...structuredClone(step), id };
  for (const [index, field] of step.fields.entries()) {
    const target = fieldIds.get(field.id);
    if (target) updateReference(copy, ["fields", String(index), "id"], field.id, target);
  }

  const stepIndex = String(position);
  for (const { source, target } of collectDefinitionDependencies(definition)) {
    if (source[0] !== "steps" || source[1] !== stepIndex) continue;
    if (target[0] !== "steps" || target[1] !== stepIndex) continue;
    if (target.length !== 4 || target[2] !== "fields") continue;

    const field = elementAt(step.fields, target[3]);
    if (!field) continue;
    const fieldId = fieldIds.get(field.id);
    if (fieldId) updateReference(copy, source.slice(2), field.id, fieldId);
  }
  return copy;
}

/** Insert a copy immediately after the source step and rewrite its internal field references. */
export function copyDefinitionStep(
  input: unknown,
  options: CopyDefinitionStepOptions,
  customFields?: CustomFields,
): Checked<CopiedDefinitionStep> {
  const parsed = validateDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  const definition = parsed.value;
  if (definition.formatVersion !== 2) return invalidAt(["formatVersion"]);
  const copied = copyDefinitionStepFrom(definition, options);
  if (!copied.ok) return copied;

  const checked = validateDefinition(copied.value.definition, customFields);
  if (!checked.ok) return checked;
  if (checked.value.formatVersion !== 2) return invalidAt(["formatVersion"]);

  return { ok: true, value: { ...copied.value, definition: checked.value } };
}

/** Copy a step inside an atomic authoring batch. */
export function copyDefinitionStepFrom(
  definition: FlowDefinition,
  options: CopyDefinitionStepOptions,
): Checked<CopiedDefinitionStep> {
  const { stepId, newStepId, fieldIds = {} } = options;
  const position = definition.steps.findIndex((step) => step.id === stepId);
  const step = definition.steps[position];
  if (!step) return invalidAt(["stepId"]);
  if (!isFieldId(newStepId) || definition.steps.some((step) => step.id === newStepId)) {
    return invalidAt(["newStepId"]);
  }
  if (!isRecord(fieldIds)) return invalidAt(["fieldIds"]);

  const allocated = allocateFieldIds(definition, step, fieldIds);
  if (!allocated.ok) return allocated;

  const copied = copyStep(definition, step, position, newStepId, allocated.value);
  const steps = [...definition.steps];
  steps.splice(position + 1, 0, copied);
  return {
    ok: true,
    value: {
      definition: { ...definition, steps },
      stepId: copied.id,
      fieldIds: Object.freeze(Object.fromEntries(allocated.value)),
    },
  };
}
