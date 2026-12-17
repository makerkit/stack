import type { Answers } from "@makerkit/forms";
import type {
  FormSession,
  FormSessionResult,
  FormSessionSnapshot,
  SubmitFailure,
} from "./index.ts";

export interface FormAutosaveOptions {
  /** Time to wait after edits settle. Defaults to 800 milliseconds. */
  readonly delayMs?: number;
  /** Observe results from scheduled saves. Explicit flushes return their own result. */
  readonly onResult?: (result: FormSessionResult) => void | Promise<void>;
  /** Reports unexpected errors from automatic attempts. Server refusals appear in session state. */
  readonly onError?: (error: unknown) => void | Promise<void>;
}

export interface FormAutosave {
  /** Save once immediately if eligible. If this helper is already saving, share that attempt. */
  flush(): Promise<FormSessionResult | null>;
  /** Stop scheduling and remove the subscription. An active write can still finish. */
  stop(): void;
}

// Session notifications can coalesce the start of a manual write with a
// subsequent edit. Only pause when the refusal applies to the current answers.
export const supersededRefusals = new WeakSet<SubmitFailure>();

interface SaveAttempt {
  readonly answers: Answers;
  readonly promise: Promise<FormSessionResult>;
}

function canSave(snapshot: FormSessionSnapshot): boolean {
  return (
    snapshot.status === "editing" &&
    snapshot.online &&
    !snapshot.recoveryPending &&
    snapshot.draftState === "unsaved"
  );
}

/** Debounce draft saves for one browser session. */
export function startFormAutosave(
  session: Pick<FormSession, "subscribe" | "getSnapshot" | "save">,
  options: FormAutosaveOptions = {},
): FormAutosave {
  const { delayMs = 800, onResult, onError } = options;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
    throw new RangeError("Expected autosave delayMs to be between 0 and 2147483647.");
  }

  let previous: FormSessionSnapshot | undefined;
  let refusedAnswers: Answers | undefined;
  let active: SaveAttempt | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function cancelTimer(): void {
    clearTimeout(timer);
    timer = undefined;
  }

  function observe(): void {
    if (stopped) return;

    const snapshot = session.getSnapshot();
    const last = previous;
    previous = snapshot;
    if (snapshot.problem !== last?.problem) {
      refusedAnswers =
        snapshot.problem && !supersededRefusals.has(snapshot.problem)
          ? (active?.answers ?? snapshot.answers)
          : undefined;
    }

    if (!canSave(snapshot) || active || snapshot.answers === refusedAnswers) {
      cancelTimer();
      return;
    }
    if (snapshot.answers !== last?.answers) cancelTimer();
    if (timer !== undefined) return;

    timer = setTimeout(() => {
      timer = undefined;
      void saveOnTimer();
    }, delayMs);
  }

  async function saveOnTimer(): Promise<void> {
    try {
      const result = await flush();
      if (result && !stopped) await onResult?.(result);
    } catch (error) {
      if (!stopped) await reportError(error);
    }
  }

  async function reportError(error: unknown): Promise<void> {
    try {
      await onError?.(error);
    } catch {
      // The diagnostics callback must not turn an automatic save into an unhandled rejection.
    }
  }

  function flush(): Promise<FormSessionResult | null> {
    if (stopped) return Promise.resolve(null);
    if (active) return active.promise;

    cancelTimer();
    const snapshot = session.getSnapshot();
    if (!canSave(snapshot)) return Promise.resolve(null);

    let save: Promise<FormSessionResult>;
    try {
      save = session.save();
    } catch (error) {
      refusedAnswers = snapshot.answers;
      return Promise.reject(error);
    }

    const promise = save
      .then((result) => {
        if (result.kind === "blocked" && result.reason === "recovery_unavailable") {
          refusedAnswers = snapshot.answers;
        }
        return result;
      })
      .catch((error: unknown) => {
        refusedAnswers = snapshot.answers;
        throw error;
      })
      .finally(() => {
        active = undefined;
        observe();
      });
    active = { answers: snapshot.answers, promise };
    return promise;
  }

  const unsubscribe = session.subscribe(observe);
  observe();
  return {
    flush,
    stop() {
      stopped = true;
      cancelTimer();
      unsubscribe();
    },
  };
}
