import { assertId } from "@makerkit/stack-kit";
import { validateGroup, type Group, type Operator } from "@makerkit/views";
import { evaluationFailed, invalid, RulesError } from "./errors.ts";
import { compileGroup, type Evaluation, type RuleField } from "./fields.ts";

/** The wire version describes the format. The host supplies a separate publication revision. */
export interface RuleDefinition<Outcome extends string = string> {
  version: 1;
  fallback: Outcome;
  rules: {
    id: string;
    name: string;
    enabled: boolean;
    when: Group;
    outcome: Outcome;
  }[];
}

export interface RuleOptions<T, Outcome extends string = string> {
  /** An immutable publication ID, independently loaded from the host's trusted store. */
  revision: string;
  outcomes: readonly Outcome[];
  fields: Readonly<Record<string, RuleField<T>>>;
}

export type RuleStatus = "selected" | "overlap" | "miss" | "disabled";

export interface Decision<Outcome extends string = string> {
  revision: string;
  outcome: Outcome;
  ruleId: string | null;
  trace: { id: string; status: RuleStatus }[];
}

function object(
  input: unknown,
  keys: string[],
  path: string,
): asserts input is Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(input, key))
  )
    invalid(path, "shape");
}

function text(input: unknown, path: string, max = 128): string {
  assertId(input, path, ({ reason }) => invalid(path, reason));
  if (input.length > max || !input.trim()) invalid(path, "invalid_text");
  return input;
}

function allowedOutcomes<Outcome extends string>(outcomes: readonly Outcome[]) {
  if (!Array.isArray(outcomes)) invalid("outcomes", "shape");
  const allowed = new Map<string, Outcome>();
  for (const value of outcomes) {
    const key = text(value, "outcomes");
    if (allowed.has(key)) invalid("outcomes", "duplicate");
    allowed.set(key, value);
  }
  return (input: unknown, path: string): Outcome => {
    const value = allowed.get(text(input, path));
    if (!value) invalid(path, "unavailable");
    return value;
  };
}

/**
 * Check the full definition, including paused rules, against the current field and outcome catalog.
 * Each call to the returned function requires the revision expected by the caller.
 */
export function compileRules<T, const Outcome extends string = string>(
  input: unknown,
  options: RuleOptions<T, Outcome>,
): (record: T, expectedRevision: string) => Decision<Outcome> {
  const { revision, outcomes, fields } = options ?? {};
  const table = compile(input, { revision, outcomes, fields }, false);
  return (record, expectedRevision) => {
    const { outcome, ruleId, trace } = table.decide(record, expectedRevision);
    return { revision, outcome, ruleId, trace };
  };
}

export type RulePolicy =
  | { mode: "first" | "all" }
  | { mode: "priority"; priorities: Readonly<Record<string, number>> }
  | { mode: "score"; weights: Readonly<Record<string, number>> };

export interface TableOptions<T, Outcome extends string = string> extends RuleOptions<T, Outcome> {
  policy?: RulePolicy;
  evaluation?: "strict" | "fast";
  /** Only these authorized field IDs may appear in condition explanations. */
  explainFields?: readonly string[];
}

export interface TableDecision<Outcome extends string = string> extends Decision<Outcome> {
  /** False when fast evaluation omitted any part of the trace. */
  complete: boolean;
  matches: { id: string; outcome: Outcome }[];
  outcomes: Outcome[];
  scores: { outcome: Outcome; score: number }[];
  /** At least two different destinations matched, before applying the selection policy. */
  conflict: boolean;
  conditions: { ruleId: string; field: string; operator: Operator; matched: boolean }[];
}

export interface DecisionTable<T, Outcome extends string = string> {
  decide(record: T, expectedRevision: string): TableDecision<Outcome>;
  batch(records: readonly T[], expectedRevision: string): TableDecision<Outcome>[];
}

function ranking(policy: RulePolicy, ids: Set<string>) {
  const ranking = new Map<string, number>();
  if (policy?.mode === "first" || policy?.mode === "all") {
    object(policy, ["mode"], "policy");
    return ranking;
  }
  if (policy?.mode !== "priority" && policy?.mode !== "score") invalid("policy", "mode");
  object(policy, ["mode", policy.mode === "priority" ? "priorities" : "weights"], "policy");
  const values = policy.mode === "priority" ? policy.priorities : policy.weights;
  object(values, [...ids], "ranking");
  for (const id of ids) {
    const value = values[id]!;
    if (!Number.isInteger(value) || Math.abs(value) > 1_000_000) invalid("ranking", "range");
    ranking.set(id, value);
  }
  return ranking;
}

/** A version-one rule is a row. Columns are the authorized fields and outcome. */
export function compileDecisionTable<T, const Outcome extends string = string>(
  input: unknown,
  options: TableOptions<T, Outcome>,
): DecisionTable<T, Outcome> {
  return compile(input, options, true);
}

function compile<T, Outcome extends string>(
  input: unknown,
  options: TableOptions<T, Outcome>,
  exhaustive: boolean,
): DecisionTable<T, Outcome> {
  object(input, ["version", "fallback", "rules"], "definition");
  if (input.version !== 1) invalid("version", "unsupported");
  if (!Array.isArray(input.rules) || input.rules.length > 50) invalid("rules", "shape_or_limit");

  const revision = text(options?.revision, "revision", 255);
  const { fields, policy = { mode: "first" }, evaluation = "strict", explainFields = [] } = options;
  const fast = evaluation === "fast";
  if (evaluation !== "strict" && !fast) invalid("evaluation", "unknown");
  if (fast && policy?.mode !== "first") invalid("evaluation", "first_only");
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) invalid("fields", "shape");
  if (!Array.isArray(explainFields) || explainFields.length > 100)
    invalid("explainFields", "limit");
  const visible = new Set<string>();
  for (const key of explainFields) {
    if (typeof key !== "string" || !Object.hasOwn(fields, key) || fields[key]?.disabled)
      invalid("explainFields", "unavailable");
    visible.add(key);
  }
  const outcome = allowedOutcomes(options.outcomes);
  const fallback = outcome(input.fallback, "fallback");
  const ids = new Set<string>();
  const rules = Array.from(input.rules, (raw: unknown, index) => {
    const path = `rules.${index}`;
    object(raw, ["id", "name", "enabled", "when", "outcome"], path);
    const id = text(raw.id, path + ".id");
    if (ids.has(id)) invalid(path + ".id", "duplicate");
    ids.add(id);
    text(raw.name, path + ".name");
    if (typeof raw.enabled !== "boolean") invalid(path + ".enabled", "boolean");
    const destination = outcome(raw.outcome, path + ".outcome");
    try {
      const group = validateGroup(raw.when, { fields });
      const test = compileGroup(group, fields, path + ".when", exhaustive && !fast);
      return { id, destination, test: raw.enabled ? test : null };
    } catch {
      // Host decoders can throw with customer values. Discard the error and its cause.
      return invalid(path + ".when", "invalid_condition");
    }
  });

  const rank = ranking(policy, ids);
  const mode = policy.mode;
  function check(expectedRevision: string) {
    if (expectedRevision !== revision) {
      throw new RulesError("REVISION_MISMATCH", "The requested revision is unavailable.");
    }
  }

  function decide(record: T, expectedRevision: string): TableDecision<Outcome> {
    check(expectedRevision);
    const matches: TableDecision<Outcome>["matches"] = [];
    const trace: Decision["trace"] = [];
    const conditions: TableDecision["conditions"] = [];
    const context: Evaluation = { facts: new Map() };
    const totals = new Map<Outcome, number>();
    for (const { id, destination, test } of rules) {
      if (visible.size) {
        context.explain = (field, operator, matched) => {
          if (visible.has(field)) conditions.push({ ruleId: id, field, operator, matched });
        };
      }
      try {
        if (!test || !test(record, context)) {
          trace.push({ id, status: test ? "miss" : "disabled" });
          continue;
        }
      } catch {
        return evaluationFailed();
      }
      matches.push({ id, outcome: destination });
      trace.push({ id, status: "overlap" });
      totals.set(destination, (totals.get(destination) ?? 0) + (rank.get(id) ?? 0));
      if (fast) break;
    }

    const score = ({ id, outcome }: { id: string; outcome: Outcome }) =>
      mode === "score" ? totals.get(outcome)! : (rank.get(id) ?? 0);
    let winner = matches[0];
    for (const match of matches) {
      if (!winner || score(match) > score(winner)) winner = match;
    }
    for (const entry of trace) {
      if (entry.status === "overlap" && (mode === "all" || entry.id === winner?.id))
        entry.status = "selected";
    }
    const selected = winner?.outcome ?? fallback;
    return {
      revision,
      outcome: selected,
      ruleId: winner?.id ?? null,
      trace,
      matches,
      conditions,
      complete: !fast,
      conflict: totals.size > 1,
      outcomes: mode === "all" && matches.length ? [...totals.keys()] : [selected],
      scores:
        mode === "score" ? Array.from(totals, ([outcome, score]) => ({ outcome, score })) : [],
    };
  }
  return {
    decide,
    batch(records, expectedRevision) {
      check(expectedRevision);
      if (!Array.isArray(records) || records.length > 500) invalid("records", "limit");
      return Array.from(records, (record) => decide(record, expectedRevision));
    },
  };
}
