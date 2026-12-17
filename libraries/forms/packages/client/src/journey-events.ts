import type { PublishedRef } from "@makerkit/forms";
import type { FormScreen } from "./journey-screens.ts";
import { createEventStream } from "./session-events.ts";
import type { FormActivity } from "./session-events.ts";

type JourneyActivity =
  | {
      readonly type: "journey_started" | "journey_exited";
      readonly stepId: string;
      readonly screenId: string;
    }
  | { readonly type: "question_viewed"; readonly stepId: string; readonly fieldId: string }
  | {
      readonly type: "question_answered" | "question_skipped" | "question_left";
      readonly stepId: string;
      readonly fieldId: string;
      readonly durationMs: number;
    };

export type FormJourneyEvent = FormActivity<JourneyActivity>;

function questions(screen: FormScreen) {
  const result = new Map<string, boolean>();
  for (const node of screen.nodes) {
    if (
      node.type !== "field" ||
      node.field.type === "calculated" ||
      node.field.type === "calculated_decimal"
    )
      continue;
    const value = node.rows ?? node.value;
    let answered = value !== undefined;
    if (typeof value === "string") answered = !!value.trim();
    if (Array.isArray(value)) answered = value.length > 0;
    result.set(node.field.id, answered);
  }
  return result;
}

export function journeyEvents(form: PublishedRef) {
  const { emit, subscribe } = createEventStream<JourneyActivity>(form);
  let started = false;
  let view: { id: string; stepId: string; since: Map<string, number> } | undefined;

  function finish(next?: FormScreen, forward = false) {
    if (!view) return;
    const { stepId, since } = view;
    const current = next && view.id === next.id ? questions(next) : new Map<string, boolean>();
    for (const [fieldId, time] of since) {
      const durationMs = Math.max(0, Date.now() - time);
      let type: "question_left" | "question_answered" | "question_skipped" = "question_left";
      if (forward && current.has(fieldId))
        type = current.get(fieldId) ? "question_answered" : "question_skipped";
      emit({ type, fieldId, stepId, durationMs });
    }
    view = undefined;
  }

  function recordView(screen: FormScreen) {
    const { stepId, id } = screen;
    if (view && view.id !== id) finish();
    if (!started) {
      emit({ type: "journey_started", screenId: id, stepId });
      started = true;
    }
    view ??= { id, stepId, since: new Map() };
    const visible = questions(screen);
    for (const [fieldId, time] of view.since) {
      if (visible.has(fieldId)) continue;
      emit({ type: "question_left", fieldId, stepId, durationMs: Math.max(0, Date.now() - time) });
      view.since.delete(fieldId);
    }
    for (const fieldId of visible.keys()) {
      if (view.since.has(fieldId)) continue;
      view.since.set(fieldId, Date.now());
      emit({ type: "question_viewed", fieldId, stepId });
    }
  }
  return {
    subscribe,
    recordView,
    finish,
    leave() {
      started = false;
      if (!view) return;
      const { stepId, id } = view;
      finish();
      emit({ type: "journey_exited", stepId, screenId: id });
    },
  };
}
