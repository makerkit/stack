import type { Branch, FlowDefinition, Step } from "@makerkit/forms-core";

export interface StudioRoutePage {
  readonly step: Step;
  readonly routes: readonly {
    readonly index: number;
    readonly branch: Branch;
  }[];
  /** Null means that reaching the end of this page finishes the form. */
  readonly fallback: string | null;
}

/** Describe authored destinations and implicit fallthrough without choosing a respondent route. */
export function inspectStudioRoutes(definition: FlowDefinition): readonly StudioRoutePage[] {
  return definition.steps.map((step, index) => ({
    step,
    routes: (step.branches ?? []).map((branch, index) => ({ index, branch })),
    fallback: definition.steps[index + 1]?.id ?? null,
  }));
}

export interface StudioFallthroughChange {
  readonly stepId: string;
  readonly before: string | null;
  readonly after: string | null;
}

/** Compare default destinations of pages shared by both revisions. */
export function inspectStudioFallthroughChanges(
  before: FlowDefinition,
  after: FlowDefinition,
): readonly StudioFallthroughChange[] {
  const previous = new Map(
    inspectStudioRoutes(before).map(({ step, fallback }) => [step.id, fallback]),
  );
  const changes: StudioFallthroughChange[] = [];
  for (const { step, fallback } of inspectStudioRoutes(after)) {
    const previousFallback = previous.get(step.id);
    if (previousFallback !== undefined && previousFallback !== fallback) {
      changes.push({ stepId: step.id, before: previousFallback, after: fallback });
    }
  }
  return changes;
}
