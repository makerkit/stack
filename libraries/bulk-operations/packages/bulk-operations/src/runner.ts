import { BulkOperationsError, invalidInput, isRefuseItem } from "./errors.ts";

/** How one item settled. */
export type ItemOutcome = "changed" | "unchanged" | "refused" | "stale";

/** Why a run stopped before finishing. */
export type StopCode = "action_unavailable" | "permission_revoked";

/** One record of a frozen selection. */
export interface Candidate {
  readonly recordId: string;
  readonly expectedVersion: string | null;
}

/** The run state a batch needs. */
export interface Run {
  readonly action: string;
  readonly version: string;
  readonly actorId: string;
  readonly status: "preview" | "running" | "done" | "stopped";
  readonly done: number;
  readonly total: number;
}

/** One settled item. */
export interface SettledItem<Code extends string = string> {
  readonly recordId: string;
  readonly outcome: ItemOutcome;
  /** The refusal code; only for `refused` items, and `null` when the action returned `refused`. */
  readonly code: Code | null;
}

/** What a batch writes back in one statement pair. */
export type Settlement<Code extends string = string> =
  | {
      readonly items: readonly SettledItem<Code>[];
      readonly status: "running" | "done";
      readonly code: null;
    }
  | { readonly items: readonly []; readonly status: "stopped"; readonly code: StopCode };

/**
 * Storage of one run inside one open transaction, for {@link executeBatch}. `claim` must lock
 * the run until the transaction ends; `savepoint` must roll back the callback's writes when it
 * throws.
 */
export interface BatchStore<Tx> {
  claim(): Promise<Run | null>;
  pending(limit: number): Promise<readonly Candidate[]>;
  savepoint<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  settle(settlement: Settlement): Promise<void>;
}

/** The action's verdict on a claimed run. */
export type Decision<Tx> =
  | { readonly status: "stopped"; readonly code: StopCode }
  | {
      readonly status: "ready";
      /** Optional bulk preload of the batch's records, before any item runs. */
      readonly prepareItems?: (items: readonly Candidate[]) => Promise<void>;
      mutate(tx: Tx, item: Candidate): Promise<ItemOutcome>;
    };

/** Options for {@link executeBatch}. */
export interface BatchOptions<Tx> {
  readonly store: BatchStore<Tx>;
  /** Items per batch, at least 1. */
  readonly batchSize: number;
  /** The checkpoint this delivery carries: the run's `done` count when it was enqueued. */
  readonly expectedDone: number;
  /** Return `false` to stop starting items, for example when a deadline is near. */
  readonly canWork?: () => boolean;
  prepare(run: Run): Promise<Decision<Tx>>;
  /** Enqueues the next delivery in the same transaction. */
  enqueue(done: number): Promise<unknown>;
}

/**
 * The outcome of one batch.
 *
 * - `more`: items settled and the next delivery was enqueued at checkpoint `done`.
 * - `done`: the last items settled.
 * - `idle`: the run is not running at this checkpoint, for example a duplicate delivery.
 * - `retry`: no time to make progress; nothing changed. Redeliver the same checkpoint.
 * - `failed`: the action is unavailable or the starter lost permission; the run stopped.
 */
export type BatchResult<Code extends string = string> =
  | {
      readonly status: "more" | "done";
      readonly done: number;
      readonly items: readonly SettledItem<Code>[];
    }
  | { readonly status: "idle" | "retry" }
  | { readonly status: "failed"; readonly done: number; readonly code: StopCode };

// Throw through the savepoint so a reported non-change cannot commit writes.
class UnchangedItem extends Error {
  readonly outcome: Exclude<ItemOutcome, "changed">;

  constructor(outcome: Exclude<ItemOutcome, "changed">) {
    super(outcome);
    this.outcome = outcome;
  }
}

// Batch sizes become PostgreSQL integer parameters, so they must stay below int4's maximum.
const int4Max = 2_147_483_647;

/** Internal: validates a positive int4 count such as a batch size or limit. */
export function assertCount(value: unknown, path: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value >= int4Max) {
    throw invalidInput(path, "out_of_range");
  }
}

function assertCheckpoint(expectedDone: unknown): asserts expectedDone is number {
  if (typeof expectedDone !== "number" || !Number.isSafeInteger(expectedDone) || expectedDone < 0) {
    throw invalidInput("expectedDone", "out_of_range");
  }
}

function requireChange(outcome: ItemOutcome): void {
  switch (outcome) {
    case "changed":
      return;
    case "unchanged":
    case "refused":
    case "stale":
      throw new UnchangedItem(outcome);
    default:
      throw new BulkOperationsError("STATE_MISMATCH", "The action returned an unknown outcome.", {
        details: { reason: "unknown_outcome" },
      });
  }
}

/** Mutates one item in its own savepoint. Only expected refusals settle; anything else propagates. */
async function processItem<Tx>(
  store: BatchStore<Tx>,
  mutate: (tx: Tx, item: Candidate) => Promise<ItemOutcome>,
  item: Candidate,
): Promise<SettledItem> {
  try {
    await store.savepoint(async (tx) => requireChange(await mutate(tx, item)));
    return { recordId: item.recordId, outcome: "changed", code: null };
  } catch (error) {
    if (isRefuseItem(error)) {
      return { recordId: item.recordId, outcome: "refused", code: error.code };
    }
    if (error instanceof UnchangedItem) {
      return { recordId: item.recordId, outcome: error.outcome, code: null };
    }
    throw error;
  }
}

/**
 * Runs one batch of a run inside the host's transaction, for hosts that adapt their own
 * tables. Any thrown error means the outer transaction must roll back.
 */
export async function executeBatch<Tx>(options: BatchOptions<Tx>): Promise<BatchResult> {
  const { store, batchSize, expectedDone, canWork = () => true } = options;
  assertCount(batchSize, "batchSize");
  assertCheckpoint(expectedDone);
  if (!canWork()) return { status: "retry" };

  const run = await store.claim();
  if (run?.status !== "running" || run.done !== expectedDone) return { status: "idle" };
  if (!canWork()) return { status: "retry" };

  const decision = await options.prepare(run);
  if (decision.status === "stopped") {
    await store.settle({ items: [], status: "stopped", code: decision.code });
    return { status: "failed", done: run.done, code: decision.code };
  }

  const candidates = await store.pending(batchSize);
  if (candidates.length !== Math.min(batchSize, run.total - run.done)) {
    throw new BulkOperationsError(
      "STATE_MISMATCH",
      "The run's pending items disagree with its checkpoint.",
      { details: { reason: "pending_count" } },
    );
  }
  await decision.prepareItems?.(candidates);

  const items: SettledItem[] = [];
  for (const item of candidates) {
    if (!canWork()) break;
    items.push(await processItem(store, (tx, next) => decision.mutate(tx, next), item));
  }

  // The deadline arrived before any item ran: leave the checkpoint untouched and enqueue nothing.
  if (candidates.length > 0 && items.length === 0) return { status: "retry" };

  const done = run.done + items.length;
  const finished = done === run.total;
  await store.settle({ items, status: finished ? "done" : "running", code: null });
  if (!finished) await options.enqueue(done);
  return { status: finished ? "done" : "more", done, items };
}
