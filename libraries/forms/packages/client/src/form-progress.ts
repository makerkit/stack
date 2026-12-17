import type { Progress, ProgressStep } from "@makerkit/forms";
import type { FormSession, FormSessionPreviewResult } from "./index.ts";

type RouteProgress = Pick<Progress, "steps" | "calculations" | "decimalCalculations">;

export interface FormProgressOptions {
  readonly initial?: RouteProgress;
  /** Defaults to the first incomplete step, or the last step if all are complete. */
  readonly startAt?: "first" | "first-incomplete";
  /** Delay before scheduled previews. Defaults to 180 milliseconds. */
  readonly debounceMs?: number;
}

export interface FormProgressSnapshot extends RouteProgress {
  readonly active: ProgressStep | undefined;
  readonly previous: ProgressStep | undefined;
  readonly next: ProgressStep | undefined;
}

export type FormProgressResult =
  | Exclude<FormSessionPreviewResult, { kind: "ready" }>
  | (Extract<FormSessionPreviewResult, { kind: "ready" }> & {
      /** "step" takes precedence over "view" when the active step changes. */
      readonly change: "step" | "view" | "none";
    });

export interface FormProgress {
  getSnapshot(): FormProgressSnapshot;
  /** Select a reachable step and invalidate earlier scheduled or running previews. */
  selectStep(stepId: string): boolean;
  /** Replace route progress from an external snapshot such as a resumed draft. */
  replace(next: RouteProgress): void;
  /** Preview immediately and update the route if the result is current. */
  refresh(): Promise<FormProgressResult>;
  /** Coalesce rapid edits into a preview. Superseded calls resolve as obsolete. */
  schedule(): Promise<FormProgressResult>;
  /** Discard scheduled or running previews without changing the current route. */
  cancel(): void;
}

function viewKey(snapshot: FormProgressSnapshot): string {
  const { active, steps, calculations, decimalCalculations } = snapshot;
  return JSON.stringify([
    steps.map(({ id, complete }) => [id, complete]),
    active?.fieldIds,
    active?.requiredFieldIds,
    active?.availableOptionIds,
    active?.repeatItems,
    calculations,
    decimalCalculations,
  ]);
}

/** Track an active respondent step using server-evaluated progress. */
export function createFormProgress(
  session: Pick<FormSession, "preview">,
  options: FormProgressOptions = {},
): FormProgress {
  const { initial = { steps: [] }, startAt = "first-incomplete", debounceMs = 180 } = options;
  if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 2_147_483_647) {
    throw new RangeError("Expected a debounce delay in whole milliseconds.");
  }

  const obsolete = { kind: "obsolete" } as const;
  let generation = 0;
  let scheduled: { timer: ReturnType<typeof setTimeout>; cancel: () => void } | undefined;
  let snapshot = readRoute(initial);

  function readRoute(next: RouteProgress, currentId?: string): FormProgressSnapshot {
    const { steps, calculations, decimalCalculations } = next;
    let index = steps.findIndex(({ id }) => id === currentId);
    if (index < 0 && steps.length > 0) {
      index =
        currentId === undefined && startAt === "first"
          ? 0
          : steps.findIndex(({ complete }) => !complete);
      if (index < 0) index = steps.length - 1;
    }

    return Object.freeze({
      steps,
      ...(calculations && { calculations }),
      ...(decimalCalculations && { decimalCalculations }),
      active: steps[index],
      previous: steps[index - 1],
      next: index >= 0 ? steps[index + 1] : undefined,
    });
  }

  function cancel(): void {
    generation += 1;
    if (!scheduled) return;
    clearTimeout(scheduled.timer);
    scheduled.cancel();
    scheduled = undefined;
  }

  async function run(): Promise<FormProgressResult> {
    const current = generation;
    const result = await session.preview();
    if (current !== generation) return obsolete;
    if (result.kind !== "ready") return result;

    const previous = snapshot;
    snapshot = readRoute(result.progress, previous.active?.id);

    let change: "step" | "view" | "none" = "none";
    if (previous.active?.id !== snapshot.active?.id) change = "step";
    else if (viewKey(previous) !== viewKey(snapshot)) change = "view";
    return { ...result, change };
  }

  return {
    getSnapshot: () => snapshot,
    selectStep(stepId) {
      if (!snapshot.steps.some(({ id }) => id === stepId)) return false;
      if (stepId === snapshot.active?.id) return true;

      cancel();
      snapshot = readRoute(snapshot, stepId);
      return true;
    },
    replace(next) {
      cancel();
      snapshot = readRoute(next, snapshot.active?.id);
    },
    refresh() {
      cancel();
      return run();
    },
    schedule() {
      cancel();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          scheduled = undefined;
          void run().then(resolve, reject);
        }, debounceMs);
        scheduled = { timer, cancel: () => resolve(obsolete) };
      });
    },
    cancel,
  };
}
