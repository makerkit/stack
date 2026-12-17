import { ImportsError, invalidInput } from "./errors.ts";
import { requireCount } from "./progress.ts";

export type MigrationRunStatus = "draft" | "running" | "stopped" | "failed" | "done";
export type MigrationBatchStatus = "pending" | "staged" | "applied";

/** A ledger run as the host stores it. */
export type MigrationRunState = {
  id: string;
  status: MigrationRunStatus;
  step: number;
  updatedAt: Date | string;
};

/** A ledger batch as the host stores it: pending until staged into an import run. */
export type MigrationBatch = {
  id: string;
  step: string;
  attempts: number;
  unresolved: number;
} & ({ status: "pending"; importRunId: null } | { status: "staged"; importRunId: string });

/** Row outcomes of an applied batch or attempt. */
export type MigrationCounts = {
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
};

function notFound() {
  return new ImportsError("MIGRATION_RUN_NOT_FOUND", "Migration run not found.");
}

/** Reads a `Date | string` input as epoch milliseconds. */
function timeOf(value: Date | string, path: string) {
  const time = new Date(value).getTime();
  if ((typeof value !== "string" && !(value instanceof Date)) || Number.isNaN(time)) {
    throw invalidInput(path, "invalid_date");
  }
  return time;
}

function isoOf(value: Date | string, path: string) {
  return new Date(timeOf(value, path)).toISOString();
}

/** The ledger records unresolved rows apart from the rows that failed outright. */
function appliedCounts(
  { created, updated, unchanged, failed }: MigrationCounts,
  unresolved: number,
): MigrationCounts {
  requireCount(unresolved, "unresolved");
  requireCount(failed, "failed");
  if (unresolved > failed) throw invalidInput("unresolved", "exceeds_failed");
  return {
    created: requireCount(created, "created"),
    updated: requireCount(updated, "updated"),
    unchanged: requireCount(unchanged, "unchanged"),
    failed: failed - unresolved,
  };
}

/** A completed attempt includes unresolved rows in its failed count. */
export type MigrationAttempt<Code, Failure> = MigrationCounts & {
  status: "queued" | "done" | "failed";
  error: Code | null;
  failures: Failure[];
};

/** A run update for the host to store. Times are ISO 8601 UTC strings. */
export type MigrationRunChange<Code, Failure> =
  | { status: "running"; step: number; actingBy: string; updatedAt: string }
  | { status: "stopped"; updatedAt: string }
  | { status: "done"; finishedAt: string; updatedAt: string }
  | {
      status: "failed";
      error: Code;
      blocker: { step: string; failures: Failure[] };
      updatedAt: string;
    };

export type MigrationBatchChange =
  | { status: "staged"; importRunId: string; attempts: number; unresolved: number }
  | { status: "applied"; counts: MigrationCounts; attempts: number; unresolved: number };

/** Bind these operations to the transaction holding the run's row lock. */
export type MigrationLedger<Run extends MigrationRunState, Code, Failure> = {
  lockRun(): Promise<Run | null>;
  updateRun(change: MigrationRunChange<Code, Failure>): Promise<unknown>;
  nextBatch(): Promise<MigrationBatch | null>;
  readAttempt(id: string): Promise<MigrationAttempt<Code, Failure> | null>;
  updateBatch(id: string, change: MigrationBatchChange): Promise<unknown>;
  /** Receives an ISO 8601 UTC string. */
  touch(now: string): Promise<unknown>;
  /** The revision must change on every edit to the draft source, mapping, or order. */
  measure(): Promise<{ total: number; rows: number; revision: string }>;
  resetUnsuccessfulAttempts(): Promise<unknown>;
};

export type MigrationPreparation<Code, Failure, Staged> =
  | { kind: "refused"; error: Code; failures: Failure[] }
  | { kind: "empty"; failed: number; unresolved: number }
  | { kind: "staged"; importRunId: string; unresolved: number; staged: Staged };

/**
 * Creates a draft when `runId` is `null`, otherwise reopens the existing draft.
 *
 * @throws `ImportsError` `MIGRATION_RUN_NOT_FOUND` when `lockDraft` finds no run.
 */
export async function openMigrationDraft(input: {
  runId: string | null;
  lockDraft: (id: string) => Promise<{ id: string; status: MigrationRunStatus } | null>;
  createDraft: (status: "draft") => Promise<string>;
  touch: (id: string) => Promise<unknown>;
}): Promise<{ status: "created" | "opened"; id: string } | { status: "not_draft" }> {
  if (input.runId === null) return { status: "created", id: await input.createDraft("draft") };
  const run = await input.lockDraft(input.runId);
  if (!run) throw notFound();
  if (run.status !== "draft") return { status: "not_draft" };
  await input.touch(run.id);
  return { status: "opened", id: run.id };
}

/** Whether a running run has not been touched for longer than `stallMs`. */
export function isMigrationStalled(input: {
  run: { status: MigrationRunStatus; updatedAt: Date | string };
  now: Date | string;
  stallMs: number;
}) {
  return (
    input.run.status === "running" &&
    timeOf(input.now, "now") - timeOf(input.run.updatedAt, "run.updatedAt") > input.stallMs
  );
}

function matchesPreview(
  previewed: { total: number; revision: string } | null,
  measured: { total: number; revision: string },
) {
  if (!previewed) return false;
  if (typeof measured.revision !== "string" || !measured.revision.trim()) return false;
  return previewed.revision === measured.revision && previewed.total === measured.total;
}

export type MigrationResumeResult =
  | { status: "started"; step: number; from: MigrationRunStatus; rows: number }
  | { status: "done" | "running" | "empty" | "changed" };

/**
 * Starts a draft, or restarts a stopped, failed or stalled run, at the next step.
 *
 * @throws `ImportsError` `MIGRATION_RUN_NOT_FOUND` when the ledger has no run.
 */
export async function resumeBatchMigration<Run extends MigrationRunState, Code, Failure>(input: {
  ledger: MigrationLedger<Run, Code, Failure>;
  actingBy: string;
  now: Date | string;
  previewed: { total: number; revision: string } | null;
  stallMs: number;
}): Promise<MigrationResumeResult> {
  const { ledger, previewed, actingBy, stallMs } = input;
  const now = isoOf(input.now, "now");
  const run = await ledger.lockRun();
  if (!run) throw notFound();
  if (run.status === "done") return { status: "done" };
  if (run.status === "running" && !isMigrationStalled({ run, now, stallMs })) {
    return { status: "running" };
  }

  const chunks = await ledger.measure();
  requireCount(chunks.rows, "measure.rows");
  if (!requireCount(chunks.total, "measure.total")) return { status: "empty" };
  // A draft starts only from the exact source the caller previewed.
  if (run.status === "draft" && !matchesPreview(previewed, chunks)) {
    return { status: "changed" };
  }

  await ledger.resetUnsuccessfulAttempts();
  const step = run.step + 1;
  await ledger.updateRun({ status: "running", step, actingBy, updatedAt: now });
  return { status: "started", step, from: run.status, rows: chunks.rows };
}

/**
 * Stops a running run; its workers go idle at their next step.
 *
 * @throws `ImportsError` `MIGRATION_RUN_NOT_FOUND` when the ledger has no run.
 */
export async function stopBatchMigration<Run extends MigrationRunState, Code, Failure>(input: {
  ledger: MigrationLedger<Run, Code, Failure>;
  now: Date | string;
}): Promise<{ status: "stopped" | "not_running" }> {
  const now = isoOf(input.now, "now");
  const run = await input.ledger.lockRun();
  if (!run) throw notFound();
  if (run.status !== "running") return { status: "not_running" };
  await input.ledger.updateRun({ status: "stopped", updatedAt: now });
  return { status: "stopped" };
}

/** An empty preparation has nothing to import, so its batch is applied at once. */
function preparedBatchChange<Code, Failure, Staged>(
  prepared: Exclude<MigrationPreparation<Code, Failure, Staged>, { kind: "refused" }>,
  attempts: number,
): MigrationBatchChange {
  if (prepared.kind === "empty") {
    return {
      status: "applied",
      attempts,
      unresolved: prepared.unresolved,
      counts: appliedCounts(
        { created: 0, updated: 0, unchanged: 0, failed: prepared.failed },
        prepared.unresolved,
      ),
    };
  }
  return {
    status: "staged",
    importRunId: prepared.importRunId,
    attempts,
    unresolved: prepared.unresolved,
  };
}

/** What a migration worker does next. */
export type MigrationAdvance<Run, Code, Definition, Staged> =
  /** Nothing to do: the step moved on, or the run is stopped or finished. */
  | { status: "idle" }
  /** A batch was prepared; hand `staged` to the import that applies it. */
  | { status: "handover"; staged?: Staged }
  /** The run finished in this call. */
  | { status: "ended"; run: Run; outcome: "done" | "failed"; error: Code | null }
  /** An import attempt is queued: run it, then advance again. */
  | { status: "work"; importRunId: string; migration: Definition };

export async function advanceBatchMigration<
  Run extends MigrationRunState,
  Code,
  Failure,
  Definition,
  Staged,
>(input: {
  ledger: MigrationLedger<Run, Code, Failure>;
  expected: number;
  now: Date | string;
  unavailable: Code;
  missingAttempt: Code;
  definition: (run: Run) => Definition | null;
  prepare: (input: {
    run: Run;
    migration: Definition;
    batch: MigrationBatch;
  }) => Promise<MigrationPreparation<Code, Failure, Staged>>;
}): Promise<MigrationAdvance<Run, Code, Definition, Staged>> {
  const { ledger } = input;
  const now = isoOf(input.now, "now");
  const run = await ledger.lockRun();
  if (!run || run.step !== input.expected) return { status: "idle" };
  if (run.status !== "running" && run.status !== "stopped") return { status: "idle" };

  const fail = async (error: Code, step: string, failures: Failure[]) => {
    await ledger.updateRun({
      status: "failed",
      error,
      blocker: { step, failures },
      updatedAt: now,
    });
    return { status: "ended", run, outcome: "failed", error } as const;
  };

  const migration = input.definition(run);
  if (!migration) return fail(input.unavailable, "", []);

  for (;;) {
    const batch = await ledger.nextBatch();
    if (!batch) {
      if (run.status === "stopped") return { status: "idle" };
      await ledger.updateRun({ status: "done", finishedAt: now, updatedAt: now });
      return { status: "ended", run, outcome: "done", error: null };
    }

    if (batch.status === "pending") {
      if (run.status === "stopped") return { status: "idle" };
      const prepared = await input.prepare({ run, migration, batch });
      if (prepared.kind === "refused") return fail(prepared.error, batch.step, prepared.failures);

      const attempts = requireCount(
        requireCount(batch.attempts, "batch.attempts") + 1,
        "batch.attempts",
      );
      requireCount(prepared.unresolved, "prepared.unresolved");
      await ledger.updateBatch(batch.id, preparedBatchChange(prepared, attempts));
      await ledger.touch(now);
      if (prepared.kind === "empty") return { status: "handover" };
      return { status: "handover", staged: prepared.staged };
    }

    const attempt = await ledger.readAttempt(batch.importRunId);
    if (attempt?.status === "queued") {
      return { status: "work", importRunId: batch.importRunId, migration };
    }
    if (attempt?.status === "done") {
      await ledger.updateBatch(batch.id, {
        status: "applied",
        attempts: requireCount(batch.attempts, "batch.attempts"),
        unresolved: batch.unresolved,
        counts: appliedCounts(attempt, batch.unresolved),
      });
      await ledger.touch(now);
      continue;
    }

    if (run.status === "stopped") return { status: "idle" };
    return fail(attempt?.error ?? input.missingAttempt, batch.step, attempt?.failures ?? []);
  }
}

/** Compare and move in one storage operation; publish the returned step in the same transaction. */
export async function advanceMigrationCheckpoint(input: {
  expected: number;
  move: (request: {
    expected: number;
    next: number;
    active: ["running", "stopped"];
  }) => Promise<boolean>;
}): Promise<{ status: "advanced"; step: number } | { status: "stale" }> {
  const next = input.expected + 1;
  const moved = await input.move({
    expected: input.expected,
    next,
    active: ["running", "stopped"],
  });
  return moved ? { status: "advanced", step: next } : { status: "stale" };
}
