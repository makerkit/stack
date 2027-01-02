import { expect, test } from "vite-plus/test";
import {
  compileDecisionTable,
  compileRules,
  draftRules,
  publishRules,
  rollbackRules,
  simulateRules,
  type RuleDefinition,
} from "@makerkit/rules";

interface RecordFacts {
  labels: string[];
  since: Date;
  points: number;
}
const fields = {
  labels: { type: "tags", read: (row: RecordFacts) => row.labels },
  since: {
    type: "dateTime",
    now: new Date("2026-11-01T19:00Z"),
    zone: "America/New_York",
    read: (row: RecordFacts) => row.since,
  },
  quality: { type: "number", read: (row: RecordFacts) => row.points * 2 },
} as const;
const options = { revision: "a", fields, outcomes: ["team", "specialist", "queue"] } as const;
const sample = { labels: ["trial", "upgrade"], since: new Date("2026-11-01T06:30Z"), points: 4 };
const definition: RuleDefinition = {
  version: 1,
  fallback: "queue",
  rules: [
    {
      id: "trial",
      name: "Trial",
      enabled: true,
      outcome: "team",
      when: {
        match: "all",
        rules: [
          { field: "labels", operator: "all", values: ["trial", "upgrade"] },
          { field: "quality", operator: "gt", values: ["4"] },
        ],
      },
    },
    {
      id: "new",
      name: "New",
      enabled: true,
      outcome: "specialist",
      when: { match: "all", rules: [{ field: "since", operator: "during", values: ["today"] }] },
    },
    {
      id: "score",
      name: "Score",
      enabled: true,
      outcome: "specialist",
      when: { match: "all", rules: [{ field: "quality", operator: "gte", values: ["8"] }] },
    },
  ],
};

test("all, priority and scoring use document order for ties and restrict explanations", () => {
  const all = compileDecisionTable(definition, {
    ...options,
    policy: { mode: "all" },
    explainFields: ["labels"],
  });
  const decision = all.decide(sample, "a");
  expect(decision.outcomes).toEqual(["team", "specialist"]);
  expect(decision.conflict).toBe(true);
  expect(decision.matches.map((m) => m.id)).toEqual(["trial", "new", "score"]);
  expect(decision.conditions).toEqual([
    { ruleId: "trial", field: "labels", operator: "all", matched: true },
  ]);
  expect(JSON.stringify(decision)).not.toContain("upgrade");
  const priority = compileDecisionTable(definition, {
    ...options,
    policy: { mode: "priority", priorities: { trial: 1, new: 2, score: 2 } },
  });
  expect(priority.decide(sample, "a").ruleId).toBe("new");
  const score = compileDecisionTable(definition, {
    ...options,
    policy: { mode: "score", weights: { trial: 5, new: 3, score: 3 } },
  });
  expect(score.decide(sample, "a")).toMatchObject({
    outcome: "specialist",
    scores: [
      { outcome: "team", score: 5 },
      { outcome: "specialist", score: 6 },
    ],
  });
  expect(() =>
    compileDecisionTable(definition, {
      ...options,
      policy: { mode: "score", weights: { score: 2 } },
    }),
  ).toThrow();
  expect(() =>
    compileDecisionTable(definition, { ...options, explainFields: ["hidden"] }),
  ).toThrow();
});

test("strict refuses malformed later readers, fast first match explicitly omits overlap", () => {
  const row = { ...sample, since: new Date(NaN) };
  expect(() => compileRules(definition, options)(row, "a")).toThrow();
  expect(() => compileDecisionTable(definition, options).decide(row, "a")).toThrow();
  const fast = compileDecisionTable(definition, { ...options, evaluation: "fast" });
  expect(fast.decide(row, "a")).toMatchObject({
    outcome: "team",
    complete: false,
    trace: [{ id: "trial", status: "selected" }],
  });
  expect(() =>
    compileDecisionTable(definition, { ...options, evaluation: "fast", policy: { mode: "all" } }),
  ).toThrow();
  expect(() => fast.batch([], "missing")).toThrow();
  expect(() =>
    fast.batch(
      Array.from({ length: 501 }, () => sample),
      "a",
    ),
  ).toThrow();
  expect(() =>
    fast.decide({ ...sample, labels: Array.from({ length: 1001 }, () => "x") }, "a"),
  ).toThrow();
});

test("calendar facts are pinned across a fold and computed once per input", () => {
  const now = new Date("2026-11-01T19:00Z");
  let count = 0;
  const table = compileDecisionTable(definition, {
    ...options,
    fields: {
      ...fields,
      since: { ...fields.since, now },
      quality: {
        type: "number",
        read: (row: RecordFacts) => {
          count++;
          return row.points * 2;
        },
      },
    },
  });
  now.setUTCDate(3);
  const rows = table.batch([sample, { ...sample, since: new Date("2026-11-01T05:30Z") }], "a");
  expect(rows.map((d) => d.matches.length)).toEqual([3, 3]);
  expect(count).toBe(2);
});

test("draft, promotion and rollback guard scope and publication revisions, preserving historic impact", () => {
  const scope = { tenantId: "north", policyId: "routing" };
  const source = structuredClone(definition);
  const draft = draftRules(
    {
      ...scope,
      definition: source,
      policy: { mode: "first" },
      revision: "draft",
      baseRevision: null,
    },
    options,
  );
  source.rules[0]!.enabled = false;
  expect(draft.definition.rules[0]!.enabled).toBe(true);
  const request = {
    ...scope,
    currentRevision: null,
    expectedSourceRevision: "draft",
    revision: "one",
    draft,
  };
  const one = publishRules(request, options);
  expect(() => publishRules({ ...request, currentRevision: "changed" }, options)).toThrow();
  expect(() => publishRules({ ...request, tenantId: "south" }, options)).toThrow();
  expect(() => publishRules(request, { ...options, outcomes: ["queue"] })).toThrow();
  const next = draftRules(
    {
      ...scope,
      definition: source,
      policy: { mode: "first" },
      revision: "draft-2",
      baseRevision: "one",
    },
    options,
  );
  const two = publishRules(
    {
      ...request,
      revision: "two",
      currentRevision: "one",
      expectedSourceRevision: "draft-2",
      draft: next,
    },
    options,
  );
  const previous = {
    table: compileDecisionTable(one.definition, { ...options, revision: "one" }),
    revision: "one",
  };
  const proposed = {
    table: compileDecisionTable(two.definition, { ...options, revision: "two" }),
    revision: "two",
  };
  expect(simulateRules([{ id: "historical", record: sample }], previous, proposed)).toMatchObject({
    changed: 1,
    conflicts: 0,
  });
  expect(simulateRules([{ id: "historical", record: sample }], proposed, previous)).toMatchObject({
    changed: 1,
    conflicts: 1,
  });
  const rollback = {
    ...scope,
    previous: one,
    revision: "three",
    expectedSourceRevision: "one",
    currentRevision: "two",
    expectedRevision: "two",
  };
  expect(rollbackRules(rollback, options)).toMatchObject({
    revision: "three",
    definition: one.definition,
    previousRevision: "two",
  });
  expect(() => rollbackRules({ ...rollback, revision: "one" }, options)).toThrow();
});

test("only the detached draft and scope that passed validation can be published", () => {
  const scope = { tenantId: "north", policyId: "route" };
  const mutable = structuredClone(definition);
  let reads = 0;
  Object.defineProperty(mutable.rules[0]!, "outcome", {
    enumerable: true,
    get() {
      return ++reads === 1 ? "team" : "removed";
    },
  });
  const draft = draftRules(
    {
      ...scope,
      revision: "draft",
      definition: mutable,
      baseRevision: null,
      policy: { mode: "first" },
    },
    options,
  );
  expect(draft.definition.rules[0]!.outcome).toBe("team");
  let scopes = 0;
  const current = {
    ...draft,
    get tenantId() {
      return ++scopes === 1 ? "north" : "south";
    },
  };
  const result = publishRules(
    {
      ...scope,
      currentRevision: null,
      revision: "published",
      expectedSourceRevision: "draft",
      draft: current,
    },
    options,
  );
  expect(result.tenantId).toBe("north");
  const broken = {
    ...mutable,
    get fallback(): string {
      throw new Error("sensitive");
    },
  };
  expect(() =>
    draftRules(
      {
        ...scope,
        revision: "bad",
        definition: broken,
        baseRevision: null,
        policy: { mode: "first" },
      },
      options,
    ),
  ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});
