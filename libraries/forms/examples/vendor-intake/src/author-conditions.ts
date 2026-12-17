import type { Condition, FlowDefinition, FlowField } from "@makerkit/forms";

interface MatchOption {
  readonly value: string | boolean;
  readonly label: string;
}

export interface MatchSource {
  readonly id: string;
  readonly label: string;
  readonly options: readonly MatchOption[];
}

export function earlierMatchSources(
  definition: FlowDefinition,
  stepId: string,
  beforeFieldId?: string,
): MatchSource[] {
  const sources: MatchSource[] = [];
  for (const step of definition.steps) {
    for (const field of step.fields) {
      if (step.id === stepId && field.id === beforeFieldId) break;

      if (field.type === "choice") {
        sources.push({
          id: field.id,
          label: field.label,
          options: field.options.map((option) => ({ value: option.id, label: option.label })),
        });
      } else if (field.type === "boolean") {
        sources.push({
          id: field.id,
          label: field.label,
          options: [
            { value: true, label: "Yes" },
            { value: false, label: "No" },
          ],
        });
      }
    }
    if (step.id === stepId) break;
  }
  return sources;
}

export function readMatch(condition: Condition, sources: readonly MatchSource[]) {
  if (!("equals" in condition) || condition.source !== undefined) return null;
  const source = sources.find((entry) => entry.id === condition.field);
  const option = source?.options.find((entry) => entry.value === condition.equals);
  return source && option ? { source, option } : null;
}

export function editableText(field: FlowField, sources: readonly MatchSource[]) {
  return (
    field.type === "text" && (!field.visibleWhen || readMatch(field.visibleWhen, sources) !== null)
  );
}
