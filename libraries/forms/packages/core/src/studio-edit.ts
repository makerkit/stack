import { moveBefore as moveLayout } from "./author-order.ts";
import { copyDefinitionStepFrom } from "./copy-step.ts";
import { renameDefinitionAt } from "./rename-definition.ts";
import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Branch, FlowDefinition, FlowField, Step } from "./definition.ts";
import { invalidAt } from "./fields.ts";
import type { Checked } from "./fields.ts";
import type { LayoutNode } from "./layout.ts";

export interface StudioFieldScope {
  readonly stepId: string;
  readonly groups?: readonly string[];
}

export interface StudioFieldAddress extends StudioFieldScope {
  readonly fieldId: string;
}

export type StudioCommand =
  | { readonly type: "step.insert"; readonly step: Step; readonly before?: string }
  | { readonly type: "step.move"; readonly stepId: string; readonly before?: string }
  | { readonly type: "step.copy"; readonly stepId: string; readonly newStepId: string }
  | { readonly type: "field.rename"; readonly target: StudioFieldAddress; readonly id: string }
  | {
      readonly type: "option.rename";
      readonly target: StudioFieldAddress;
      readonly optionId: string;
      readonly id: string;
    }
  | { readonly type: "step.remove"; readonly stepId: string }
  | {
      readonly type: "step.branches";
      readonly stepId: string;
      readonly branches: readonly Branch[];
    }
  | {
      readonly type: "layout.replace";
      readonly stepId: string;
      readonly layout: readonly LayoutNode[];
    }
  | {
      readonly type: "layout.move";
      readonly stepId: string;
      readonly from: number;
      /** Insertion index in the original layout. Its length means append. */
      readonly before: number;
    }
  | {
      readonly type: "field.insert";
      readonly into: StudioFieldScope;
      readonly field: FlowField;
      readonly before?: string;
    }
  | {
      readonly type: "field.replace";
      readonly target: StudioFieldAddress;
      readonly field: FlowField;
    }
  | { readonly type: "field.remove"; readonly target: StudioFieldAddress }
  | { readonly type: "field.move"; readonly target: StudioFieldAddress; readonly before?: string };

function insertBefore<T extends { readonly id: string }>(
  list: readonly T[],
  entry: T,
  before?: string,
): readonly T[] | undefined {
  if (before === undefined) return [...list, entry];

  const index = list.findIndex(({ id }) => id === before);
  if (index < 0) return undefined;
  return [...list.slice(0, index), entry, ...list.slice(index)];
}

function moveBefore<T extends { readonly id: string }>(
  list: readonly T[],
  id: string,
  before?: string,
) {
  const selected = list.find((entry) => entry.id === id);
  if (!selected) return undefined;
  if (id === before) return list;
  return insertBefore(
    list.filter((entry) => entry.id !== id),
    selected,
    before,
  );
}

type ChangeFields = (fields: readonly FlowField[]) => readonly FlowField[] | undefined;

function changeGroup(
  fields: readonly FlowField[],
  groups: readonly string[],
  edit: ChangeFields,
): readonly FlowField[] | undefined {
  const [head, ...tail] = groups;
  if (head === undefined) return edit(fields);

  const group = fields.find((field) => field.id === head);
  if (group?.type !== "repeat") return undefined;

  const children = changeGroup(group.fields, tail, edit);
  if (!children) return undefined;
  return fields.map((field) => (field === group ? { ...group, fields: children } : field));
}

type IdentityCommand = Extract<
  StudioCommand,
  { type: "field.rename" | "option.rename" | "step.copy" }
>;
type StructuralCommand = Exclude<StudioCommand, IdentityCommand>;
type FieldCommand = Extract<StructuralCommand, { type: `field.${string}` }>;

function changeFields(
  fields: readonly FlowField[],
  command: FieldCommand,
): readonly FlowField[] | undefined {
  if (command.type === "field.insert") {
    if (fields.some(({ id }) => id === command.field.id)) return undefined;
    return insertBefore(fields, command.field, command.before);
  }
  const id = command.target.fieldId;
  const selected = fields.find((entry) => entry.id === id);
  if (!selected) return undefined;
  if (command.type === "field.move") return moveBefore(fields, id, command.before);
  if (command.type === "field.remove") return fields.filter((field) => field !== selected);
  if (command.field.id !== id || command.field.type !== selected.type) return undefined;

  return fields.map((field) => (field === selected ? command.field : field));
}

function placeField(layout: readonly LayoutNode[], command: FieldCommand): readonly LayoutNode[] {
  if (command.type === "field.remove") {
    return layout.filter((node) => node.type !== "field" || node.field !== command.target.fieldId);
  }
  if (command.type !== "field.insert") return layout;

  const placement = { type: "field", field: command.field.id } as const;
  const index = layout.findIndex((node) => node.type === "field" && node.field === command.before);
  if (index < 0) return [...layout, placement];
  return [...layout.slice(0, index), placement, ...layout.slice(index)];
}

function editStep(step: Step, command: StructuralCommand): Step | undefined {
  if (command.type === "step.branches") return { ...step, branches: command.branches };
  if (command.type === "layout.replace") return { ...step, layout: command.layout };
  if (command.type === "layout.move") {
    const layout =
      step.layout ?? step.fields.map(({ id }) => ({ type: "field" as const, field: id }));
    if (
      !Number.isInteger(command.from) ||
      command.from < 0 ||
      command.from >= layout.length ||
      !Number.isInteger(command.before) ||
      command.before < 0 ||
      command.before > layout.length
    ) {
      return undefined;
    }
    return { ...step, layout: moveLayout(layout, command.from, command.before) };
  }
  if (!("target" in command) && command.type !== "field.insert") return undefined;

  const scope = command.type === "field.insert" ? command.into : command.target;
  const groups = scope.groups ?? [];
  const fields = changeGroup(step.fields, groups, (entries) => changeFields(entries, command));
  if (!fields) return undefined;

  let layout = step.layout;
  if (groups.length === 0) {
    // A change to evaluation order must not implicitly change display order.
    if (!layout && command.type === "field.move") {
      layout = step.fields.map(({ id }) => ({ type: "field", field: id }));
    }
    if (layout) layout = placeField(layout, command);
  }
  return { ...step, fields, ...(layout && { layout }) };
}

function editSteps(
  steps: readonly Step[],
  command: StructuralCommand,
): readonly Step[] | undefined {
  if (command.type === "step.insert") {
    if (steps.some(({ id }) => id === command.step.id)) return undefined;
    return insertBefore(steps, command.step, command.before);
  }
  if (
    command.type === "field.insert" &&
    !command.into.groups?.length &&
    steps.some((step) => step.fields.some(({ id }) => id === command.field.id))
  ) {
    return undefined;
  }
  let stepId: string;
  if ("target" in command) {
    stepId = command.target.stepId;
  } else if (command.type === "field.insert") {
    stepId = command.into.stepId;
  } else {
    stepId = command.stepId;
  }

  const target = steps.find(({ id }) => id === stepId);
  if (!target) return undefined;
  if (command.type === "step.move") return moveBefore(steps, stepId, command.before);
  if (command.type === "step.remove") return steps.filter((step) => step !== target);

  const step = editStep(target, command);
  if (!step) return undefined;
  return steps.map((entry) => (entry === target ? step : entry));
}

// A batch can temporarily contain unresolved references, but a dependency
// rewrite needs one unambiguous identity for each field and choice.
function ambiguousFields(fields: readonly FlowField[], reserved: readonly string[] = []): boolean {
  const ids = new Set(reserved);
  for (const field of fields) {
    if (ids.has(field.id)) return true;
    ids.add(field.id);
    if (field.type === "repeat" && ambiguousFields(field.fields)) return true;
    if (field.type === "choice" || field.type === "multi_choice") {
      const options = new Set(field.options.map((option) => option.id));
      if (options.size !== field.options.length) return true;
    }
  }
  return false;
}

function documentField(steps: readonly Step[], address: StudioFieldAddress) {
  const index = steps.findIndex(({ id }) => id === address.stepId);
  const step = steps[index];
  if (!step) return undefined;

  const path = ["steps", String(index), "fields"];
  let fields = step.fields;
  for (const groupId of address.groups ?? []) {
    const position = fields.findIndex(({ id }) => id === groupId);
    const group = fields[position];
    if (group?.type !== "repeat") return undefined;
    path.push(String(position), "fields");
    fields = group.fields;
  }
  const position = fields.findIndex(({ id }) => id === address.fieldId);
  const field = fields[position];
  if (!field) return undefined;
  const scope = address.groups?.length ? fields : steps.flatMap((step) => step.fields);
  return { field, scope, path: [...path, String(position)] };
}

function applyCommand(definition: FlowDefinition, command: StudioCommand): Checked<FlowDefinition> {
  if (
    command.type === "step.copy" ||
    command.type === "field.rename" ||
    command.type === "option.rename"
  ) {
    const fields = definition.steps.flatMap((step) => step.fields);
    if (
      ambiguousFields(
        fields,
        definition.privateScores?.map((score) => score.id),
      )
    )
      return invalidAt(["target"]);
  }
  if (command.type === "step.copy") {
    const copied = copyDefinitionStepFrom(definition, command);
    return copied.ok ? { ok: true, value: copied.value.definition } : copied;
  }
  if (command.type === "field.rename" || command.type === "option.rename") {
    const target = documentField(definition.steps, command.target);
    if (!target) return invalidAt(["target"]);

    if (
      command.type === "field.rename" &&
      command.id !== target.field.id &&
      (target.scope.some((entry) => entry.id === command.id) ||
        (!command.target.groups?.length &&
          definition.privateScores?.some((score) => score.id === command.id)))
    ) {
      return invalidAt(["id"]);
    }
    let path = target.path;
    if (command.type === "option.rename") {
      const { field } = target;
      if (field.type !== "choice" && field.type !== "multi_choice") return invalidAt(["target"]);
      const position = field.options.findIndex(({ id }) => id === command.optionId);
      if (position < 0) return invalidAt(["optionId"]);
      if (command.id !== command.optionId && field.options.some(({ id }) => id === command.id)) {
        return invalidAt(["id"]);
      }
      path = [...path, "options", String(position)];
    }
    const renamed = renameDefinitionAt(definition, path, command.id);
    if (!renamed.ok) return renamed;
    if (renamed.value.definition.formatVersion !== 2) return invalidAt(["formatVersion"]);
    return { ok: true, value: renamed.value.definition };
  }

  const steps = editSteps(definition.steps, command);
  return steps ? { ok: true, value: { ...definition, steps } } : invalidAt([]);
}

/** Apply a batch as one authoring action. Only the final candidate needs to be valid. */
export function applyStudioCommands(
  definition: FlowDefinition,
  commands: readonly StudioCommand[],
  extensions?: CustomFields,
): Checked<FlowDefinition> {
  let candidate = definition;
  for (const [index, command] of commands.entries()) {
    const edited = applyCommand(candidate, command);
    if (!edited.ok) {
      return {
        ok: false,
        issues: edited.issues.map((issue) => ({
          ...issue,
          path: ["commands", String(index), ...issue.path],
        })),
      };
    }
    candidate = edited.value;
  }
  const result = validateDefinition(candidate, extensions);
  if (!result.ok) return result;
  if (result.value.formatVersion !== 2) return invalidAt(["formatVersion"]);

  return { ok: true, value: result.value };
}
