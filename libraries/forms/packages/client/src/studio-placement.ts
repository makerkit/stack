import type {
  FlowDefinition,
  FlowField,
  StudioCommand,
  StudioFieldAddress,
  StudioFieldScope,
} from "@makerkit/forms-core";
import { studioFieldsAt, studioLayoutOf } from "./studio-outline.ts";

export interface StudioPlacement extends StudioFieldScope {
  /** Place before this sibling. Omit to append. */
  readonly before?: string;
}

export type StudioPlacementSource =
  | { readonly kind: "new"; readonly field: FlowField }
  | { readonly kind: "existing"; readonly address: StudioFieldAddress };

export type StudioPlacementResult =
  | {
      readonly kind: "ready";
      readonly commands: readonly StudioCommand[];
      readonly address: StudioFieldAddress;
    }
  | { readonly kind: "unavailable"; readonly reason: "missing_target" | "scope_change" };

function sameScope(source: StudioFieldScope, target: StudioFieldScope): boolean {
  const from = source.groups ?? [];
  const to = target.groups ?? [];
  return (
    source.stepId === target.stepId &&
    from.length === to.length &&
    from.every((id, index) => id === to[index])
  );
}

function scopeExists(definition: FlowDefinition, scope: StudioFieldScope): boolean {
  if (!definition.steps.some(({ id }) => id === scope.stepId)) return false;
  const groups = scope.groups ?? [];
  if (!groups.length) return true;
  const parent = studioFieldsAt(definition, { stepId: scope.stepId, groups: groups.slice(0, -1) });
  return parent.some((field) => field.type === "repeat" && field.id === groups.at(-1));
}

/** Plan a drop or keyboard move. Applying its commands still checks definition validity. */
export function planStudioPlacement(
  definition: FlowDefinition,
  source: StudioPlacementSource,
  placement: StudioPlacement,
): StudioPlacementResult {
  const { before, ...into } = placement;
  const anchor = before === undefined ? {} : { before };
  const missing = { kind: "unavailable", reason: "missing_target" } as const;
  if (!scopeExists(definition, into)) return missing;
  if (before !== undefined && !studioFieldsAt(definition, into).some(({ id }) => id === before))
    return missing;

  if (source.kind === "new") {
    return {
      kind: "ready",
      commands: [{ type: "field.insert", into, field: source.field, ...anchor }],
      address: { ...into, fieldId: source.field.id },
    };
  }

  const address = source.address;
  const field = studioFieldsAt(definition, address).find(({ id }) => id === address.fieldId);
  if (!field) return missing;
  if (!sameScope(address, into)) {
    if (address.groups?.length || into.groups?.length)
      return { kind: "unavailable", reason: "scope_change" };
    return {
      kind: "ready",
      commands: [
        { type: "field.remove", target: address },
        { type: "field.insert", into, field, ...anchor },
      ],
      address: { ...into, fieldId: field.id },
    };
  }

  if (address.groups?.length) {
    return {
      kind: "ready",
      commands: [{ type: "field.move", target: address, ...anchor }],
      address,
    };
  }

  const step = definition.steps.find(({ id }) => id === into.stepId);
  if (!step) return missing;
  const layout = studioLayoutOf(step);
  const from = layout.findIndex((node) => node.type === "field" && node.field === field.id);
  const index =
    before === undefined
      ? layout.length
      : layout.findIndex((node) => node.type === "field" && node.field === before);
  if (from < 0 || index < 0) return missing;
  return {
    kind: "ready",
    commands: [{ type: "layout.move", stepId: step.id, from, before: index }],
    address,
  };
}
