import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { ImportsError } from "./errors.ts";
import { invariant } from "./invariant.internal-assert.ts";
import type { PlannedRow, RunKey, RunStore, StoredRow } from "./run-store.ts";
import type {
  Diagnostic,
  Identity,
  ImportHost,
  Link,
  Phase,
  PreviewVerdict,
  RecordVersion,
  RowContext,
  RowResult,
  Verdict,
} from "./types.ts";

/** Maps a host's match observation to the verdict action. */
export function classifyMatch(input: { matched: boolean; unchanged: boolean }) {
  if (!input.matched) return "create";
  if (input.unchanged) return "unchanged";
  return "update";
}

function stagedIdentity(row: StoredRow): Identity {
  return { entity: row.entity, key: row.key };
}

function sameRecord(first: RecordVersion | null, second: RecordVersion | null) {
  if (first === null || second === null) return first === second;
  return first.id === second.id && first.revision === second.revision;
}

type EngineCode = Exclude<Diagnostic["code"], "HOST_REJECTED">;

/** Omits `field` rather than setting it to undefined, which exact optional types forbid. */
function refusal(code: EngineCode, field?: string): Diagnostic {
  if (field === undefined) return { code };
  return { code, field };
}

function hostContractViolation(reason: string) {
  return new ImportsError(
    "HOST_CONTRACT_VIOLATION",
    `The import host broke its contract: ${reason}.`,
    { details: { reason } },
  );
}

type RowWork = {
  tx: SqlExecutor;
  run: RunKey;
  store: RunStore;
  row: StoredRow;
  host: ImportHost;
};

function lookup(work: RowWork, identity: Identity, phase: Phase) {
  return work.host.lookup({ tx: work.tx, tenantId: work.run.tenantId, identity, phase });
}

function rowContext(
  work: RowWork,
  observation: {
    current: RecordVersion | null;
    links: Readonly<Record<string, Link>>;
    phase: Phase;
  },
): RowContext {
  const { row } = work;
  invariant(row.input, "a planned row has no staged input");
  return {
    tx: work.tx,
    tenantId: work.run.tenantId,
    entity: row.entity,
    source: { file: row.file, row: row.row },
    identity: stagedIdentity(row),
    values: row.input.values,
    ...observation,
  };
}

const actions = new Set<unknown>(["create", "update", "unchanged"]);

/** Checks the host's verdict against the target and records a rejection as a diagnostic. */
function previewVerdict(verdict: Verdict, current: RecordVersion | null): PreviewVerdict {
  if (verdict?.action === "rejected") {
    const { reason, field } = verdict;
    if (typeof reason !== "string" || !reason) throw hostContractViolation("rejection_reason");
    if (field !== undefined && typeof field !== "string") {
      throw hostContractViolation("rejection_field");
    }
    const diagnostic: Diagnostic =
      field === undefined
        ? { code: "HOST_REJECTED", reason }
        : { code: "HOST_REJECTED", reason, field };
    return { action: "rejected", diagnostic };
  }
  if (!actions.has(verdict?.action)) throw hostContractViolation("unknown_action");
  if (current === null ? verdict.action !== "create" : verdict.action === "create") {
    throw hostContractViolation("action_incompatible_with_target");
  }
  return { action: verdict.action };
}

export async function planRow(work: RowWork): Promise<PlannedRow> {
  const { row, store } = work;
  const reject = (diagnostic: Diagnostic): PlannedRow => ({
    verdict: { action: "rejected", diagnostic },
    current: null,
    links: {},
  });
  invariant(row.input, "a staged row has no input");
  if (row.input.problem) return reject(row.input.problem);

  const identity = stagedIdentity(row);
  if ((await store.byIdentity(identity)).length > 1) {
    return reject(refusal("DUPLICATE_EXTERNAL_KEY"));
  }

  const links: Record<string, Link> = Object.create(null);
  for (const [field, parent] of Object.entries(row.input.links)) {
    if (!parent.key) return reject(refusal("MISSING_LINK_KEY", field));
    // A parent staged in this run takes precedence over an existing record.
    const candidates = await store.byIdentity(parent);
    const [staged] = candidates;
    if (staged) {
      if (candidates.length !== 1 || !staged.plan || staged.plan.verdict.action === "rejected") {
        return reject(refusal("PARENT_REJECTED", field));
      }
      links[field] = { kind: "planned", identity: parent, current: staged.plan.current };
      continue;
    }

    const existing = await lookup(work, parent, "preview");
    if (!existing) return reject(refusal("UNRESOLVED_LINK", field));
    links[field] = { kind: "record", record: existing };
  }

  const current = await lookup(work, identity, "preview");
  const verdict = await work.host.inspect(rowContext(work, { current, links, phase: "preview" }));
  return { verdict: previewVerdict(verdict, current), current, links };
}

export async function commitRow(work: RowWork): Promise<RowResult> {
  const { row, store } = work;
  const { input, plan } = row;
  invariant(input && plan, "an approved row has no input or plan");
  const reject = (diagnostic: Diagnostic): RowResult => ({ outcome: "rejected", diagnostic });
  if (plan.verdict.action === "rejected") return reject(plan.verdict.diagnostic);

  const identity = stagedIdentity(row);
  const current = await lookup(work, identity, "commit");
  if (!sameRecord(current, plan.current)) return reject(refusal("TARGET_CHANGED"));

  const links: Record<string, Link> = Object.create(null);
  for (const [field, expected] of Object.entries(plan.links)) {
    const parent = input.links[field];
    invariant(parent, "a planned link has no staged parent");
    let approved: RecordVersion | undefined;
    if (expected.kind === "planned") {
      const [staged] = await store.byIdentity(parent);
      approved = staged?.result?.outcome === "rejected" ? undefined : staged?.result?.target;
      if (!approved) return reject(refusal("PARENT_REJECTED", field));
    } else {
      approved = expected.record;
    }

    const actual = await lookup(work, parent, "commit");
    if (!actual || !sameRecord(approved, actual)) return reject(refusal("PARENT_CHANGED", field));
    links[field] = { kind: "record", record: actual };
  }

  const context = rowContext(work, { current, links, phase: "commit" });
  const verdict = previewVerdict(await work.host.inspect(context), current);
  if (verdict.action === "rejected") return reject(verdict.diagnostic);
  if (verdict.action !== plan.verdict.action) return reject(refusal("ACTION_CHANGED"));
  // previewVerdict only accepts "unchanged" for an existing target.
  if (verdict.action === "unchanged") return { outcome: "unchanged", target: current! };

  const target = await work.host.write({ ...context, action: verdict.action });
  if (
    typeof target?.id !== "string" ||
    typeof target.revision !== "string" ||
    !target.id ||
    !target.revision ||
    (current && target.id !== current.id)
  ) {
    throw hostContractViolation("incompatible_target");
  }
  const committed = { id: target.id, revision: target.revision };
  if (verdict.action === "create") return { outcome: "created", target: committed };
  return { outcome: "updated", target: committed };
}
