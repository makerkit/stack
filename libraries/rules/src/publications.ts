import { assertId } from "@makerkit/stack-kit";
import { invalid, RulesError } from "./errors.ts";
import {
  compileDecisionTable,
  type DecisionTable,
  type RuleDefinition,
  type RuleOptions,
  type RulePolicy,
} from "./engine.ts";

export interface RuleScope {
  tenantId: string;
  policyId: string;
}

type Catalog<T, O extends string> = Omit<RuleOptions<T, O>, "revision">;
type Snapshot<O extends string> = RuleScope & {
  revision: string;
  definition: RuleDefinition<O>;
  policy: RulePolicy;
};
export type RuleDraft<O extends string = string> = Snapshot<O> & {
  state: "draft";
  baseRevision: string | null;
};
export type RulePublication<O extends string = string> = Snapshot<O> & {
  state: "published";
  previousRevision: string | null;
  sourceRevision: string;
};

function key(value: string, path: string) {
  assertId(value, path, ({ reason }) => invalid(path, reason));
  if (!value.trim()) invalid(path, "blank");
  return value;
}

function changed(): never {
  throw new RulesError("REVISION_MISMATCH", "The requested revision is unavailable.");
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

// Read editor data only once. The exact object validated below becomes the publication.
function detached<T>(input: T): T {
  try {
    return structuredClone(input);
  } catch {
    return invalid("snapshot", "unreadable");
  }
}

function snapshot<T, O extends string>(input: Snapshot<O>, catalog: Catalog<T, O>): Snapshot<O> {
  if (!input || !catalog || !input.policy) invalid("snapshot", "shape");
  const { tenantId, policyId, definition, policy, revision } = input;
  key(tenantId, "tenantId");
  key(policyId, "policyId");
  compileDecisionTable(definition, {
    fields: catalog.fields,
    outcomes: catalog.outcomes,
    revision,
    policy,
  });
  return freeze({ tenantId, policyId, definition, policy, revision });
}

/** Validate and detach a draft from mutable editor data. The host allocates unique revision IDs. */
export function draftRules<T, O extends string>(
  input: Snapshot<O> & { baseRevision: string | null },
  catalog: Catalog<T, O>,
): RuleDraft<O> {
  const draft = detached(input);
  const copy = snapshot(draft, catalog);
  const { baseRevision } = draft;
  if (baseRevision !== null) key(baseRevision, "baseRevision");
  if (baseRevision === copy.revision) invalid("revision", "reused");
  return freeze({ ...copy, state: "draft", baseRevision });
}

export interface RulePublicationRequest extends RuleScope {
  /** A fresh immutable ID, also for rollbacks. */
  revision: string;
  /** Independently read and locked by the host for this tenant and policy. */
  currentRevision: string | null;
  expectedSourceRevision: string;
}

/** Call under the host's policy lock. Revalidate against the current authorized catalog. */
export function publishRules<T, O extends string>(
  request: RulePublicationRequest & { draft: RuleDraft<O> },
  catalog: Catalog<T, O>,
): RulePublication<O> {
  const data = detached(request);
  if (data?.draft?.state !== "draft" || data.draft.baseRevision !== data.currentRevision) changed();
  return promote(data, data.draft, catalog);
}

/** Rollback publishes a fresh revision so outstanding reviews cannot regain validity. */
export function rollbackRules<T, O extends string>(
  request: RulePublicationRequest & { previous: RulePublication<O>; expectedRevision: string },
  catalog: Catalog<T, O>,
): RulePublication<O> {
  const data = detached(request);
  if (
    data?.previous?.state !== "published" ||
    data.currentRevision === null ||
    data.expectedRevision !== data.currentRevision ||
    data.previous.revision === data.currentRevision
  )
    changed();
  return promote(data, data.previous, catalog);
}

function promote<T, O extends string>(
  request: RulePublicationRequest,
  source: Snapshot<O>,
  catalog: Catalog<T, O>,
): RulePublication<O> {
  const { tenantId, policyId, currentRevision, expectedSourceRevision, revision } = request;
  if (currentRevision !== null) key(currentRevision, "currentRevision");
  key(revision, "revision");
  if (
    source.tenantId !== tenantId ||
    source.policyId !== policyId ||
    expectedSourceRevision !== source.revision
  )
    changed();
  if (revision === currentRevision || revision === source.revision) invalid("revision", "reused");
  const copy = snapshot(source, catalog);
  return freeze({
    ...copy,
    state: "published",
    revision,
    previousRevision: currentRevision,
    sourceRevision: copy.revision,
  });
}

export interface SimulationSample<T> {
  id: string;
  record: T;
}

export interface RuleImpact {
  total: number;
  changed: number;
  conflicts: number;
  rows: {
    id: string;
    before: string[];
    after: string[];
    changed: boolean;
    conflict: boolean;
    matchedRuleIds: string[];
  }[];
}

type SimulationVersion<T> = { table: DecisionTable<T>; revision: string };

/** Compare strict decisions on the same authorized historical snapshots, without executing actions. */
export function simulateRules<T>(
  samples: readonly SimulationSample<T>[],
  before: SimulationVersion<T>,
  after: SimulationVersion<T>,
): RuleImpact {
  if (!Array.isArray(samples) || samples.length > 500) invalid("samples", "limit");
  const seen = new Set<string>();
  const records: T[] = Array.from(samples, (sample) => {
    const id = key(sample?.id, "sample.id");
    if (seen.has(id)) invalid("sample.id", "duplicate");
    seen.add(id);
    return sample.record;
  });
  const baseline = before.table.batch(records, before.revision);
  const proposed = after.table.batch(records, after.revision);
  const rows = proposed.map((next, index) => {
    const previous = baseline[index]!;
    if (!previous.complete || !next.complete) invalid("simulation", "strict_required");
    return {
      id: samples[index]!.id,
      before: previous.outcomes,
      after: next.outcomes,
      changed:
        previous.outcomes.length !== next.outcomes.length ||
        previous.outcomes.some((value, i) => value !== next.outcomes[i]),
      conflict: next.conflict,
      matchedRuleIds: next.matches.map(({ id }) => id),
    };
  });
  return {
    rows,
    total: rows.length,
    changed: rows.filter((row) => row.changed).length,
    conflicts: rows.filter((row) => row.conflict).length,
  };
}
