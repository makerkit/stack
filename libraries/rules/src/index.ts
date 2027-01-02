import { assertId } from "@makerkit/stack-kit";
import { validateGroup, type Group } from "@makerkit/views";
import { evaluationFailed, invalid, RulesError } from "./errors.ts";
import { compileGroup, type RuleField } from "./fields.ts";

export { isRulesError, RulesError, type RulesErrorCode } from "./errors.ts";
export type { RuleField } from "./fields.ts";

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
  object(input, ["version", "fallback", "rules"], "definition");
  if (input.version !== 1) invalid("version", "unsupported");
  if (!Array.isArray(input.rules) || input.rules.length > 50) invalid("rules", "shape_or_limit");

  const revision = text(options?.revision, "revision", 255);
  const { fields } = options;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) invalid("fields", "shape");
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
      const test = compileGroup(group, fields, path + ".when");
      return { id, destination, test: raw.enabled ? test : null };
    } catch {
      // Host decoders can throw with customer values. Discard the error and its cause.
      return invalid(path + ".when", "invalid_condition");
    }
  });

  return (record, expectedRevision) => {
    if (expectedRevision !== revision) {
      throw new RulesError("REVISION_MISMATCH", "The requested revision is unavailable.");
    }
    const decision: Decision<Outcome> = { revision, outcome: fallback, ruleId: null, trace: [] };
    for (const { id, destination, test } of rules) {
      let status: RuleStatus = "disabled";
      if (test) {
        let match: boolean;
        try {
          match = test(record);
        } catch {
          return evaluationFailed();
        }
        if (!match) status = "miss";
        else if (decision.ruleId !== null) status = "overlap";
        else {
          status = "selected";
          decision.outcome = destination;
          decision.ruleId = id;
        }
      }
      decision.trace.push({ id, status });
    }
    return decision;
  };
}
