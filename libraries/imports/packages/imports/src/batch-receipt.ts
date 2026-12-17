import { invalidInput } from "./errors.ts";
import { reconciles, requireCount } from "./progress.ts";
import type { MigrationBatchStatus } from "./batch-migration.ts";

export type MigrationReceiptGroup = {
  step: string;
  status: MigrationBatchStatus;
  attempts: number;
  chunks: number;
  source: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  unresolved: number;
};

const countNames = [
  "source",
  "created",
  "updated",
  "unchanged",
  "failed",
  "unresolved",
  "pending",
  "replayed",
] as const;

function emptyCounts() {
  return {
    source: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    failed: 0,
    unresolved: 0,
    pending: 0,
    replayed: 0,
  };
}

function emptyStep() {
  return { chunks: 0, appliedChunks: 0, ...emptyCounts(), reconciles: true };
}

type StepTally = ReturnType<typeof emptyStep>;

/** Outcome counts that only an applied group has settled. */
const appliedCountNames = ["created", "updated", "unchanged", "failed", "unresolved"] as const;

const groupCountNames = [
  "chunks",
  "source",
  "created",
  "updated",
  "unchanged",
  "failed",
  "unresolved",
  "attempts",
] as const;

/**
 * Adds one receipt group to its step. `appliedChunks` and `pending` need no count check of their
 * own: they never exceed `chunks` and `source`, which are checked.
 */
function addGroup(tally: StepTally, group: MigrationReceiptGroup, path: string) {
  for (const name of groupCountNames) requireCount(group[name], `${path}.${name}`);
  tally.chunks = requireCount(tally.chunks + group.chunks, `${path}.chunks`);
  tally.source = requireCount(tally.source + group.source, `${path}.source`);
  // Every attempt after the first replays the group's source rows.
  const replays = Math.max(group.attempts - 1, 0);
  tally.replayed = requireCount(tally.replayed + group.source * replays, `${path}.attempts`);

  if (group.status === "applied") {
    tally.reconciles &&= reconciles({ ...group, pending: 0 });
    tally.appliedChunks += group.chunks;
    for (const name of appliedCountNames) {
      tally[name] = requireCount(tally[name] + group[name], `${path}.${name}`);
    }
  } else if (group.status === "pending" || group.status === "staged") {
    tally.pending += group.source;
  } else {
    throw invalidInput(`${path}.status`, "unknown_status");
  }
}

/**
 * Sums receipt groups per declared step and checks that each applied group reconciles.
 *
 * @throws `ImportsError` `INVALID_INPUT` for a duplicate or unknown step, an unknown status or
 *   a count that is not a nonnegative safe integer.
 */
export function reconcileMigration<Step extends { step: string }>(input: {
  steps: readonly Step[];
  groups: readonly MigrationReceiptGroup[];
}) {
  const tallies = new Map<string, StepTally>();
  for (const [index, { step }] of input.steps.entries()) {
    if (tallies.has(step)) throw invalidInput(`steps[${index}].step`, "duplicate");
    tallies.set(step, emptyStep());
  }
  for (const [index, group] of input.groups.entries()) {
    const tally = tallies.get(group.step);
    if (!tally) throw invalidInput(`groups[${index}].step`, "unknown_step");
    addGroup(tally, group, `groups[${index}]`);
  }

  const totals = emptyCounts();
  const steps = input.steps.map((step) => {
    const tally = tallies.get(step.step)!;
    for (const name of countNames) {
      totals[name] = requireCount(totals[name] + tally[name], `totals.${name}`);
    }
    return { ...step, ...tally };
  });
  return { steps, totals, reconciles: steps.every((step) => step.reconciles) };
}
