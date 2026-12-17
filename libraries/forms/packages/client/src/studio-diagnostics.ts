import type { CustomFields, FlowDefinition, StudioFieldAddress } from "@makerkit/forms-core";
import { inspectStudioDefinition } from "./studio-outline.ts";
import type { StudioOutlineField, StudioOutlineStep } from "./studio-outline.ts";

export interface StudioDiagnosticTarget {
  readonly stepId: string;
  readonly field?: StudioFieldAddress;
  readonly property: readonly string[];
}

export interface StudioReference {
  readonly source: readonly string[];
  readonly target: readonly string[];
  readonly location: StudioDiagnosticTarget | undefined;
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.every((part, index) => path[index] === part);
}

function fieldAtPath(
  fields: readonly StudioOutlineField[],
  path: readonly string[],
): StudioOutlineField | undefined {
  const field = fields.find((entry) => startsWith(path, entry.path));
  return field ? (fieldAtPath(field.children, path) ?? field) : undefined;
}

function locate(
  steps: readonly StudioOutlineStep[],
  path: readonly string[],
): StudioDiagnosticTarget | undefined {
  const step = steps.find((entry) => startsWith(path, entry.path));
  if (!step) return undefined;
  const field = fieldAtPath(step.fields, path);
  return {
    stepId: step.step.id,
    ...(field && { field: field.address }),
    property: path.slice(field?.path.length ?? step.path.length),
  };
}

/** Resolve an indexed diagnostic path from the exact definition that produced it. */
export function locateStudioDiagnostic(
  definition: FlowDefinition,
  path: readonly string[],
): StudioDiagnosticTarget | undefined {
  return locate(inspectStudioDefinition(definition).steps, path);
}

function sameAddress(a: StudioFieldAddress, b: StudioFieldAddress): boolean {
  const groups = a.groups ?? [];
  return (
    a.stepId === b.stepId &&
    a.fieldId === b.fieldId &&
    groups.length === (b.groups?.length ?? 0) &&
    startsWith(b.groups ?? [], groups)
  );
}

function findAddress(
  fields: readonly StudioOutlineField[],
  address: StudioFieldAddress,
): StudioOutlineField | undefined {
  for (const field of fields) {
    if (sameAddress(field.address, address)) return field;
    const nested = findAddress(field.children, address);
    if (nested) return nested;
  }
  return undefined;
}

/** Find surviving references for the removal of a field and its descendants. */
export function inspectStudioFieldRemoval(
  definition: FlowDefinition,
  address: StudioFieldAddress,
  extensions?: CustomFields,
): readonly StudioReference[] {
  const { steps, dependencies } = inspectStudioDefinition(definition, extensions);
  const step = steps.find((entry) => entry.step.id === address.stepId);
  const field = step && findAddress(step.fields, address);
  if (!step || !field || !dependencies.ok) return [];

  return dependencies.value.flatMap(({ source, target }) => {
    if (!startsWith(target, field.path) || startsWith(source, field.path)) return [];
    // A top-level removal also removes its display placement.
    if (!address.groups?.length && startsWith(source, [...step.path, "layout"])) return [];
    return [{ source, target, location: locate(steps, source) }];
  });
}
