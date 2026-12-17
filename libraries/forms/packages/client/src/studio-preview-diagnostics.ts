import type {
  Condition,
  FlowDefinition,
  FlowField,
  ProgressStep,
  StudioFieldAddress,
  StudioFieldScope,
} from "@makerkit/forms-core";
import type { FormAnswerPath } from "./answer-path.ts";

export interface StudioFieldDecision {
  readonly address: StudioFieldAddress;
  readonly answerPath: FormAnswerPath;
  readonly label: string;
  readonly visible: boolean;
  readonly required: boolean;
  readonly visibleWhen?: Condition;
  readonly requiredWhen?: Condition;
}

type ScopeProgress = Pick<ProgressStep, "fieldIds" | "requiredFieldIds">;

function inspectScope(
  fields: readonly FlowField[],
  address: StudioFieldScope,
  progress: ScopeProgress,
  step: ProgressStep,
  answerBase: readonly string[],
  decisions: StudioFieldDecision[],
): void {
  for (const field of fields) {
    const answerPath: FormAnswerPath = answerBase.length
      ? [answerBase[0]!, ...answerBase.slice(1), field.id]
      : [field.id];
    const visible = progress.fieldIds.includes(field.id);
    const requiredWhen = "requiredWhen" in field ? field.requiredWhen : undefined;
    if (field.visibleWhen || requiredWhen) {
      decisions.push({
        address: { ...address, fieldId: field.id },
        answerPath,
        label: field.label,
        visible,
        required: visible && progress.requiredFieldIds.includes(field.id),
        ...(field.visibleWhen && { visibleWhen: field.visibleWhen }),
        ...(requiredWhen && { requiredWhen }),
      });
    }
    if (field.type !== "repeat" || !visible) continue;

    for (const row of step.repeatItems ?? []) {
      if (row.path.length !== answerPath.length + 1) continue;
      if (!answerPath.every((part, index) => row.path[index] === part)) continue;
      const childAddress = { stepId: step.id, groups: [...(address.groups ?? []), field.id] };
      inspectScope(field.fields, childAddress, row, step, row.path, decisions);
    }
  }
}

/** Explain the evaluator's field decisions for scopes that were reached in an author preview. */
export function inspectStudioFieldDecisions(
  definition: FlowDefinition,
  progress: ProgressStep,
): readonly StudioFieldDecision[] {
  const step = definition.steps.find(({ id }) => id === progress.id);
  if (!step) return [];

  const decisions: StudioFieldDecision[] = [];
  inspectScope(step.fields, { stepId: step.id }, progress, progress, [], decisions);
  return decisions;
}
