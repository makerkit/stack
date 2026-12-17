import { evaluateProgress, requiresServerContext } from "@makerkit/forms-core";
import type {
  CustomFields,
  Definition,
  FormText,
  FormTextValues,
  Issue,
  Progress,
} from "@makerkit/forms-core";
import type { PublishedRef } from "@makerkit/forms";
import { FormsError } from "@makerkit/forms/errors";
import type { FormSession, FormSessionPreviewResult, FormSessionSnapshot } from "./index.ts";
import { journeyEvents } from "./journey-events.ts";
import type { FormJourneyEvent } from "./journey-events.ts";
import { planScreens, projectScreens } from "./journey-screens.ts";
import type { FormScreen, FormScreenOptions } from "./journey-screens.ts";

export interface FormJourneyOptions extends FormScreenOptions {
  readonly session: Pick<FormSession, "getSnapshot" | "preview">;
  readonly publication: { readonly ref: PublishedRef; readonly definition: Definition };
  /** Server previews are the default. Local evaluation is for context-free forms only. */
  readonly evaluation?: "server" | "local";
  readonly customFields?: CustomFields;
  readonly startAt?: "first" | "first-incomplete";
}

export interface FormJourneySnapshot {
  readonly current: FormScreen | null;
  readonly history: readonly string[];
  readonly route: readonly string[];
  /** One-based position in the currently reachable route, or zero for an empty route. */
  readonly position: number;
  readonly total: number;
  /** Whether the current answers pass the preview. Submission remains explicit. */
  readonly complete: boolean;
  /** Only outcomes made available to respondents by the evaluator. */
  readonly outcomeId?: string;
}

export type FormJourneyResult =
  | Exclude<FormSessionPreviewResult, { kind: "ready" }>
  | { readonly kind: "ready" | "end"; readonly snapshot: FormJourneySnapshot }
  | {
      readonly kind: "blocked";
      readonly reason: "invalid" | "unreachable" | "first";
      readonly issues: readonly Issue[];
      readonly snapshot: FormJourneySnapshot;
    };

export interface FormJourney {
  /** Null until refreshed, after an edit or when the session has closed. */
  getSnapshot(): FormJourneySnapshot | null;
  current(): FormScreen | null;
  refresh(): Promise<FormJourneyResult>;
  next(): Promise<FormJourneyResult>;
  previous(): Promise<FormJourneyResult>;
  goTo(screenId: string): Promise<FormJourneyResult>;
  /** Render only previously reachable questions and outputs from the current evaluation. */
  recall(text: FormText, format?: FormTextValues["format"]): string | null;
  subscribeEvents(listener: (event: FormJourneyEvent) => void | Promise<void>): () => void;
  /** Start timers only when the host actually displays the current screen. */
  recordView(): void;
  /** End the current visit and invalidate pending navigation. Does not write or erase a draft. */
  leave(): void;
}

type Navigation = "refresh" | "next" | "previous" | { target: string };

function unavailable(
  state: FormSessionSnapshot,
): Extract<FormJourneyResult, { kind: "unavailable" }> | undefined {
  if (state.status === "finalized" || state.status === "erased" || state.status === "conflict")
    return { kind: "unavailable", reason: state.status };
  if (state.recoveryPending || state.status !== "editing")
    return { kind: "unavailable", reason: "busy" };
  return undefined;
}

/** Navigation projects the authored route without mutating its order, answers or checkpoint policy. */
export function createFormJourney(options: FormJourneyOptions): FormJourney {
  const {
    session,
    publication: { definition, ref },
  } = options;
  const { form } = session.getSnapshot();
  if (ref.id !== form.id || ref.revisionId !== form.revisionId)
    throw new FormsError("INVALID_REQUEST", "Journey publication must match the session.");
  if (
    options.evaluation === "local" &&
    (requiresServerContext(definition) ||
      (definition.formatVersion === 2 && definition.context?.length))
  ) {
    throw new FormsError("INVALID_REQUEST", "Use server previews when a form has context.");
  }
  const plan = planScreens(definition, options);
  const events = journeyEvents(form);
  let generation = 0;
  let active: string | undefined;
  let visited: string[] = [];
  let evaluated:
    | {
        snapshot: FormJourneySnapshot;
        progress: Progress;
        screens: FormScreen[];
        state: FormSessionSnapshot;
      }
    | undefined;

  function getSnapshot() {
    const state = session.getSnapshot();
    if (
      !evaluated ||
      unavailable(state) ||
      state.answers !== evaluated.state.answers ||
      state.submission !== evaluated.state.submission
    ) {
      evaluated = undefined;
      return null;
    }
    return evaluated.snapshot;
  }

  function select(
    state: FormSessionSnapshot,
    progress: Progress,
    screens: FormScreen[],
    index: number,
  ) {
    const current = screens[index] ?? null;
    active = current?.id;
    const snapshot = Object.freeze({
      current,
      history: Object.freeze([...visited]),
      route: Object.freeze(screens.map((screen) => screen.id)),
      position: current ? index + 1 : 0,
      total: screens.length,
      complete: progress.complete,
      ...(progress.outcomeId && { outcomeId: progress.outcomeId }),
    });
    evaluated = { snapshot, progress, screens, state };
    return snapshot;
  }

  function move(
    state: FormSessionSnapshot,
    progress: Progress,
    action: Navigation,
  ): FormJourneyResult {
    const screens = projectScreens(definition, plan, state.answers, progress);
    const indices = new Map(screens.map((screen, index) => [screen.id, index]));
    visited = visited.filter((id) => indices.has(id));
    const firstInvalid = screens.findIndex((screen) => screen.issues.length > 0);
    if (!screens.length) {
      events.finish();
      const snapshot = select(state, progress, screens, 0);
      if (action === "refresh") return { kind: "ready", snapshot };
      if (action !== "next") {
        const reason = action === "previous" ? "first" : "unreachable";
        return { kind: "blocked", reason, issues: [], snapshot };
      }
      if (!progress.complete)
        return { kind: "blocked", reason: "invalid", issues: progress.issues ?? [], snapshot };
      return { kind: "end", snapshot };
    }

    let previous = active === undefined ? undefined : indices.get(active);
    if (previous === undefined) {
      // If an edit removed this question, stop at the first replacement after
      // the last surviving visit, even when the replacement is optional.
      if (active !== undefined) {
        events.finish();
        const last = visited.at(-1);
        let start = last === undefined ? 0 : Math.min(indices.get(last)! + 1, screens.length - 1);
        if (firstInvalid >= 0) start = Math.min(start, firstInvalid);
        visited = visited.filter((id) => indices.get(id)! < start);
        return { kind: "ready", snapshot: select(state, progress, screens, start) };
      }
      previous = 0;
      if (options.startAt === "first-incomplete") {
        previous = firstInvalid >= 0 ? firstInvalid : screens.length - 1;
      }
      if (action === "next")
        return { kind: "ready", snapshot: select(state, progress, screens, previous) };
    }

    const screen = screens[previous]!;
    const stay = () => select(state, progress, screens, previous);
    if (action === "refresh") return { kind: "ready", snapshot: stay() };
    let target: number | undefined;
    if (action === "previous") {
      const last = visited.at(-1);
      target = last === undefined ? previous - 1 : indices.get(last);
      if (target === undefined || target < 0)
        return { kind: "blocked", reason: "first", issues: [], snapshot: stay() };
    } else if (action === "next") target = previous + 1;
    else target = indices.get(action.target);
    if (target === undefined)
      return { kind: "blocked", reason: "unreachable", issues: [], snapshot: stay() };
    if (target === previous) return { kind: "ready", snapshot: stay() };

    if (target > previous && firstInvalid >= 0 && firstInvalid < target) {
      if (previous !== firstInvalid) events.finish();
      visited = visited.filter((id) => indices.get(id)! < firstInvalid);
      const snapshot = select(state, progress, screens, firstInvalid);
      return {
        kind: "blocked",
        reason: "invalid",
        issues: screens[firstInvalid]!.issues,
        snapshot,
      };
    }
    if (target === screens.length) {
      const snapshot = stay();
      if (!progress.complete)
        return { kind: "blocked", reason: "invalid", issues: progress.issues ?? [], snapshot };
      events.finish(screen, true);
      return { kind: "end", snapshot };
    }

    events.finish(screen, target > previous);
    if (target > previous) visited.push(screen.id);
    else visited = visited.filter((id) => indices.get(id)! < target);
    return { kind: "ready", snapshot: select(state, progress, screens, target) };
  }

  async function navigate(action: Navigation): Promise<FormJourneyResult> {
    const request = ++generation;
    const state = session.getSnapshot();
    const blocked = unavailable(state);
    if (blocked) {
      evaluated = undefined;
      return blocked;
    }
    let progress: Progress;
    if (options.evaluation === "local") {
      progress = evaluateProgress(definition, state.answers, options.customFields, {
        includeStepIssues: true,
        includeDraftIssues: true,
      });
    } else {
      const result = await session.preview();
      if (generation !== request) return { kind: "obsolete" };
      if (result.kind !== "ready") {
        evaluated = undefined;
        return result;
      }
      progress = result.progress;
    }
    const latest = session.getSnapshot();
    if (
      request !== generation ||
      latest.answers !== state.answers ||
      latest.submission !== state.submission
    )
      return { kind: "obsolete" };
    return unavailable(latest) ?? move(latest, progress, action);
  }
  return {
    getSnapshot,
    current: () => getSnapshot()?.current ?? null,
    refresh: () => navigate("refresh"),
    next: () => navigate("next"),
    previous: () => navigate("previous"),
    goTo: (target) => navigate({ target }),
    recall(text, format) {
      const snapshot = getSnapshot();
      if (!snapshot || !evaluated) return null;
      const allowedFields = evaluated.screens
        .slice(0, Math.max(0, snapshot.position - 1))
        .flatMap((screen) => screen.fieldIds);
      return text.render({
        answers: evaluated.state.answers,
        progress: evaluated.progress,
        allowedFields,
        ...(format && { format }),
      });
    },
    subscribeEvents: events.subscribe,
    recordView() {
      const current = getSnapshot()?.current;
      if (current) events.recordView(current);
    },
    leave() {
      generation++;
      events.leave();
      evaluated = undefined;
    },
  };
}
