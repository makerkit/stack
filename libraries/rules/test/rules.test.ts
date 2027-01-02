import { expect, test } from "vite-plus/test";
import {
  compileRules,
  isRulesError,
  RulesError,
  type RuleDefinition,
  type RuleOptions,
} from "@makerkit/rules";

interface Ticket {
  plan: string;
  issue: string;
  blocked: boolean;
}

const options = {
  revision: "ticket-routes/3",
  outcomes: ["incident", "billing", "queue"],
  fields: {
    plan: { type: "select", values: ["priority", "standard"], read: (t: Ticket) => t.plan },
    issue: { type: "select", values: ["outage", "payment"], read: (t: Ticket) => t.issue },
    blocked: { type: "boolean", read: (t: Ticket) => t.blocked },
  },
} as const satisfies RuleOptions<Ticket>;

const urgent: RuleDefinition["rules"][number] = {
  id: "urgent",
  name: "Urgent incidents",
  enabled: true,
  outcome: "incident",
  when: {
    match: "any",
    rules: [
      { field: "issue", operator: "eq", values: ["outage"] },
      {
        match: "all",
        rules: [
          { field: "plan", operator: "eq", values: ["priority"] },
          { field: "blocked", operator: "true", values: [] },
        ],
      },
    ],
  },
};

const billing: typeof urgent = {
  id: "payment",
  name: "Payment issues",
  enabled: true,
  outcome: "billing",
  when: { match: "all", rules: [{ field: "issue", operator: "eq", values: ["payment"] }] },
};
const definition: RuleDefinition = { version: 1, rules: [urgent, billing], fallback: "queue" };
const ticket = { issue: "payment", plan: "priority", blocked: true };

test("a blocked priority ticket matches two teams but only the first is selected", () => {
  const decide = compileRules(definition, options);
  const result = decide(ticket, options.revision);
  expect(result).toEqual({
    revision: options.revision,
    outcome: "incident",
    ruleId: "urgent",
    trace: [
      { id: "urgent", status: "selected" },
      { id: "payment", status: "overlap" },
    ],
  });
  const typed: "incident" | "billing" | "queue" = result.outcome;
  expect(typed).toBe("incident");
  expect(decide({ ...ticket, blocked: false }, options.revision).outcome).toBe("billing");
  expect(decide({ ...ticket, plan: "standard" }, options.revision).outcome).toBe("billing");
  const reorder = compileRules({ ...definition, rules: [billing, urgent] }, options);
  expect(reorder(ticket, options.revision).ruleId).toBe("payment");
});

test("a paused rule is explained, a miss does not assign, and zero rules allow fallback", () => {
  const decide = compileRules(
    {
      ...definition,
      rules: [{ ...urgent, enabled: false }, billing],
    },
    options,
  );
  expect(decide({ ...ticket, issue: "outage" }, options.revision)).toEqual({
    revision: options.revision,
    outcome: "queue",
    ruleId: null,
    trace: [
      { id: "urgent", status: "disabled" },
      { id: "payment", status: "miss" },
    ],
  });
  const empty = compileRules({ ...definition, rules: [] }, options);
  expect(empty(ticket, options.revision)).toMatchObject({
    ruleId: null,
    outcome: "queue",
    trace: [],
  });
});

test("the compiled decision and its revision do not follow later draft edits", () => {
  const draft = structuredClone(definition);
  const mutable = { ...options, revision: "reviewed" };
  const decide = compileRules(draft, mutable);
  draft.rules[0]!.enabled = false;
  draft.rules[0]!.outcome = "queue";
  draft.rules.length = 0;
  draft.fallback = "billing";
  mutable.revision = "changed";
  expect(decide(ticket, "reviewed").outcome).toBe("incident");
  expect(() => decide(ticket, "changed")).toThrow(RulesError);
});

test("stale revisions stop before record access, even for a record that would fail", () => {
  const decide = compileRules(definition, options);
  const failing = {
    ...ticket,
    get issue(): string {
      throw new Error("private value");
    },
  };
  try {
    decide(failing, "previous");
    expect.fail("expected refusal");
  } catch (error) {
    expect(isRulesError(error, "REVISION_MISMATCH")).toBe(true);
  }
  try {
    decide(failing, options.revision);
    expect.fail("expected refusal");
  } catch (error) {
    expect(isRulesError(error, "EVALUATION_FAILED")).toBe(true);
    expect(JSON.stringify(error)).not.toContain("private value");
  }
});

test("malformed definitions, removed fields and unavailable outcomes never reach fallback", () => {
  const sparse: unknown[] = [];
  sparse.length = 1;
  const all = (...rules: unknown[]) => ({ match: "all", rules });
  const leaf = { field: "blocked", operator: "true", values: [] };
  const cycle = all();
  cycle.rules.push(cycle);
  const when = (input: unknown) => ({
    rules: [urgent, { ...billing, enabled: false, when: input }],
  });
  for (const patch of [
    { version: 2 },
    { dispatch: "private value" },
    { fallback: "private value" },
    { rules: [urgent, urgent] },
    { rules: sparse },
    { rules: [null] },
    { rules: [{ ...urgent, id: " " }] },
    { rules: [{ ...urgent, name: "no\ncontrols" }] },
    { rules: [{ ...urgent, enabled: 1 }] },
    { rules: [{ ...urgent, outcome: "private value", enabled: false }] },
    { rules: [{ ...urgent, effect: "private value" }] },
    { rules: Array.from({ length: 51 }, (_, n) => ({ ...urgent, id: String(n) })) },
    when(all()),
    when(cycle),
    when(all(all(all(all(all(leaf)))))),
    when(all(...Array<unknown>(31).fill(leaf))),
    when(all({ ...leaf, field: "toString" })),
    when(all({ ...leaf, field: "private value" })),
    when(all({ ...leaf, operator: "contains" })),
    when(all({ field: "plan", operator: "eq", values: ["private value"] })),
  ]) {
    try {
      compileRules({ ...definition, ...patch }, options);
      expect.fail("expected refusal");
    } catch (error) {
      expect(isRulesError(error, "INVALID_INPUT")).toBe(true);
      expect(JSON.stringify(error)).not.toContain("private value");
    }
  }
});

test("catalog access, operators and revision must still be valid when a draft is loaded", () => {
  for (const patch of [
    { revision: "" },
    { outcomes: [...options.outcomes, "billing"] },
    { outcomes: ["incident"] },
    { fields: {} },
    { fields: { ...options.fields, plan: { ...options.fields.plan, disabled: true } } },
    {
      fields: {
        ...options.fields,
        blocked: { ...options.fields.blocked, operators: ["false"] as const },
      },
    },
  ]) {
    expect(() => compileRules(definition, { ...options, ...patch })).toThrow(RulesError);
  }
});
