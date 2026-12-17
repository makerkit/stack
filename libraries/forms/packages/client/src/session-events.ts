import type { PublishedRef, SubmitRequest } from "@makerkit/forms";
import type { RepeatEdit } from "./repeat-edit.ts";
import type {
  FormSessionPreviewResult,
  FormSessionRebaseResult,
  FormSessionResult,
} from "./index.ts";

type Intent = SubmitRequest["intent"];
type WriteAction = Intent | "retry" | "checkpoint";
type BlockReason = Extract<FormSessionResult, { kind: "blocked" }>["reason"];

type WriteEventDetail = (
  | { readonly type: "write_requested"; readonly action: WriteAction }
  | { readonly type: "write_blocked"; readonly action: WriteAction; readonly reason: BlockReason }
  | { readonly type: "write_started"; readonly intent: Intent; readonly retry: boolean }
  | {
      readonly type: "write_finished";
      readonly intent: Intent;
      readonly outcome: "committed";
      readonly replayed: boolean;
    }
  | {
      readonly type: "write_finished";
      readonly intent: Intent;
      readonly outcome: "rejected" | "uncertain";
    }
) & { readonly checkpointStepId?: string };

type RepeatEventDetail = (
  | { readonly type: "repeat_edited" }
  | {
      readonly type: "repeat_edit_blocked";
      readonly reason: "finalization" | "erased" | "invalid_edit";
    }
) & {
  readonly action: RepeatEdit["op"];
  /** Authored group IDs, without the respondent's row IDs. */
  readonly groupIds: readonly string[];
};

type FormSessionEventDetail =
  | { readonly type: "impression" }
  | { readonly type: "step_viewed"; readonly stepId: string }
  | {
      readonly type: "answer_edited" | "answer_edit_blocked";
      readonly fieldId: string;
      readonly action: "set" | "clear";
    }
  | { readonly type: "preview_requested" }
  | { readonly type: "preview_finished"; readonly outcome: FormSessionPreviewResult["kind"] }
  | WriteEventDetail
  | RepeatEventDetail
  | { readonly type: "rebase_finished"; readonly outcome: FormSessionRebaseResult["kind"] };

export type FormActivity<Detail> = Detail & {
  readonly form: PublishedRef;
  /** Event time in Unix milliseconds. */
  readonly occurredAt: number;
};

export type FormSessionEvent = FormActivity<FormSessionEventDetail>;
export type FormSessionEventListener = (event: FormSessionEvent) => void | Promise<void>;

export function createSessionEvents(form: PublishedRef) {
  return createEventStream<FormSessionEventDetail>(form);
}

export function createEventStream<Detail extends object>(form: PublishedRef) {
  type Listener = (event: FormActivity<Detail>) => void | Promise<void>;
  const publication = Object.freeze({ id: form.id, revisionId: form.revisionId });
  const listeners = new Set<Listener>();

  function emit(detail: Detail): void {
    if (listeners.size === 0) return;

    const event = Object.freeze({ ...detail, form: publication, occurredAt: Date.now() });
    const subscribed = [...listeners];
    queueMicrotask(() => {
      for (const listener of subscribed) {
        if (!listeners.has(listener)) continue;

        // Analytics failures must not interrupt editing or a submission.
        try {
          const delivery = listener(event);
          if (delivery) void Promise.resolve(delivery).catch(() => {});
        } catch {
          continue;
        }
      }
    });
  }

  return {
    emit,
    subscribe(this: void, listener: Listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
