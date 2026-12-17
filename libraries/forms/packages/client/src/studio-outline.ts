import { inspectDefinitionDependencies } from "@makerkit/forms-core";
import type {
  CustomFields,
  FlowDefinition,
  FlowField,
  LayoutNode,
  Step,
  StudioFieldAddress,
  StudioFieldScope,
} from "@makerkit/forms-core";

export interface StudioOutlineField {
  readonly address: StudioFieldAddress;
  readonly path: readonly string[];
  readonly field: FlowField;
  readonly children: readonly StudioOutlineField[];
}

export interface StudioOutlineStep {
  readonly step: Step;
  readonly path: readonly string[];
  readonly fields: readonly StudioOutlineField[];
  readonly layout: readonly LayoutNode[];
}

function outlineFields(
  fields: readonly FlowField[],
  scope: StudioFieldScope,
  path: readonly string[],
): readonly StudioOutlineField[] {
  return fields.map((field, index) => {
    const fieldPath = [...path, String(index)];
    const children =
      field.type === "repeat"
        ? outlineFields(
            field.fields,
            { stepId: scope.stepId, groups: [...(scope.groups ?? []), field.id] },
            [...fieldPath, "fields"],
          )
        : [];
    return { address: { ...scope, fieldId: field.id }, path: fieldPath, field, children };
  });
}

/** Describe the editable tree in authored order and expose display order separately. */
export function inspectStudioDefinition(definition: FlowDefinition, extensions?: CustomFields) {
  const dependencies = inspectDefinitionDependencies(definition, extensions);
  const steps: readonly StudioOutlineStep[] = definition.steps.map((step, index) => {
    const path = ["steps", String(index)];
    return {
      step,
      path,
      fields: outlineFields(step.fields, { stepId: step.id }, [...path, "fields"]),
      layout: step.layout ?? step.fields.map(({ id }) => ({ type: "field", field: id })),
    };
  });
  return { steps, dependencies };
}

export function studioFieldsAt(
  definition: FlowDefinition,
  scope: StudioFieldScope,
): readonly FlowField[] {
  let fields = definition.steps.find(({ id }) => id === scope.stepId)?.fields ?? [];
  for (const id of scope.groups ?? []) {
    const group = fields.find((field) => field.id === id);
    if (group?.type !== "repeat") return [];
    fields = group.fields;
  }
  return fields;
}

export function studioLayoutOf(step: Step): readonly LayoutNode[] {
  return step.layout ?? step.fields.map(({ id }) => ({ type: "field", field: id }));
}
