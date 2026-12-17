import { describe, expect, it } from "vite-plus/test";
import type { FlowDefinition } from "@makerkit/forms-core";
import {
  applyStudioCommands,
  createAuthoringDraft,
  createStudioScenarios,
  prepareStudioPublication,
  createStudioRuleClause,
  inspectStudioFieldDecisions,
  inspectStudioRoutes,
  inspectStudioFallthroughChanges,
  listStudioRuleOperands,
  inspectStudioFieldRemoval,
  planStudioPlacement,
  previewStudioDefinition,
  previewStudioFinalization,
} from "../src/authoring.ts";

const definition = {
  formatVersion: 2,
  steps: [
    {
      id: "intake",
      layout: [
        { type: "field", field: "name" },
        { type: "field", field: "sites" },
      ],
      fields: [
        { id: "name", type: "text", label: "Company" },
        {
          id: "sites",
          type: "repeat",
          label: "Sites",
          maxItems: 2,
          fields: [{ id: "onSite", type: "boolean", label: "Needs on-site access" }],
        },
      ],
    },
  ],
} satisfies FlowDefinition;

describe("Studio authoring", () => {
  it("validates the final atomic edit and leaves the previous definition intact", () => {
    const empty = {
      formatVersion: 2,
      steps: [{ id: "start", fields: [], layout: [{ type: "heading", text: "Start" }] }],
    } satisfies FlowDefinition;
    expect(
      applyStudioCommands(empty, [{ type: "layout.replace", stepId: "start", layout: [] }]).ok,
    ).toBe(false);
    const result = applyStudioCommands(empty, [
      { type: "layout.replace", stepId: "start", layout: [] },
      {
        type: "field.insert",
        into: { stepId: "start" },
        field: { id: "email", type: "email", label: "Work email" },
      },
    ]);
    expect(result.ok).toBe(true);
    expect(empty.steps[0]?.layout).toEqual([{ type: "heading", text: "Start" }]);
  });

  it("preserves later edits after a captured save, with guarded undo and redo", () => {
    const draft = createAuthoringDraft({
      definition,
      editable: { id: "form", version: 2 },
      published: null,
    });
    const original = draft.getSnapshot();
    const candidate = draft.capture();

    expect(
      draft.apply([{ type: "field.remove", target: { stepId: "intake", fieldId: "name" } }], 0)
        .kind,
    ).toBe("applied");
    const edited = draft.getSnapshot().definition;
    expect(
      draft.apply([{ type: "layout.move", stepId: "intake", from: 0, before: 2 }], 0).kind,
    ).toBe("stale");
    expect(draft.getSnapshot().definition).toBe(edited);
    expect(draft.acknowledge(candidate, { id: "form", version: 3 })).toBe(true);
    expect(draft.getSnapshot()).toMatchObject({ definition: edited, dirty: true, canUndo: true });
    expect(draft.undo()).toBe(true);
    expect(draft.getSnapshot().definition).toBe(original.definition);
    expect(draft.getSnapshot().dirty).toBe(false);
    expect(draft.redo()).toBe(true);
    expect(draft.getSnapshot().definition).toBe(edited);
    expect(draft.acknowledge(candidate, { id: "form", version: 4 })).toBe(false);
  });

  it("simulates a new conditional nested question in the actual evaluator", () => {
    const edit = applyStudioCommands(definition, [
      {
        type: "field.insert",
        into: { stepId: "intake", groups: ["sites"] },
        field: {
          id: "access",
          type: "text",
          label: "Access instructions",
          visibleWhen: { field: "onSite", equals: true },
          requiredWhen: { field: "onSite", equals: true },
        },
      },
    ]);
    if (!edit.ok) throw new Error("Expected a valid addition.");

    const result = previewStudioDefinition(edit.value, {
      answers: {
        sites: [
          { id: "north", values: { onSite: true } },
          { id: "south", values: { onSite: false } },
        ],
      },
    });
    if (!result.ok) throw new Error("Expected preview progress.");

    expect(result.value.progress.steps[0]?.repeatItems).toEqual([
      { path: ["sites", "north"], fieldIds: ["onSite", "access"], requiredFieldIds: ["access"] },
      { path: ["sites", "south"], fieldIds: ["onSite"], requiredFieldIds: [] },
    ]);
    const step = result.value.progress.steps[0];
    if (!step) throw new Error("Expected a step.");
    expect(
      inspectStudioFieldDecisions(edit.value, step).map(({ answerPath, visible, required }) => ({
        answerPath,
        visible,
        required,
      })),
    ).toEqual([
      { answerPath: ["sites", "north", "access"], visible: true, required: true },
      { answerPath: ["sites", "south", "access"], visible: false, required: false },
    ]);
  });
});

it("keeps a placement-only move separate from rule evaluation order", () => {
  const planned = planStudioPlacement(
    definition,
    {
      kind: "existing",
      address: { stepId: "intake", fieldId: "sites" },
    },
    { stepId: "intake", before: "name" },
  );
  if (planned.kind !== "ready") throw new Error("Expected a placement.");
  const moved = applyStudioCommands(definition, planned.commands);
  if (!moved.ok) throw new Error("Expected a valid move.");
  expect(moved.value.steps[0]?.fields.map(({ id }) => id)).toEqual(["name", "sites"]);
  expect(moved.value.steps[0]?.layout).toEqual([
    { type: "field", field: "sites" },
    { type: "field", field: "name" },
  ]);
});

it("links a nested dependency to the referring field and property", () => {
  const edited = applyStudioCommands(definition, [
    {
      type: "field.insert",
      into: { stepId: "intake", groups: ["sites"] },
      field: {
        id: "access",
        type: "text",
        label: "Access instructions",
        visibleWhen: { field: "onSite", equals: true },
      },
    },
  ]);
  if (!edited.ok) throw new Error("Expected a valid definition.");
  const references = inspectStudioFieldRemoval(edited.value, {
    stepId: "intake",
    groups: ["sites"],
    fieldId: "onSite",
  });
  expect(references).toHaveLength(1);
  expect(references[0]?.location).toMatchObject({
    stepId: "intake",
    field: { stepId: "intake", groups: ["sites"], fieldId: "access" },
    property: ["visibleWhen", "field"],
  });
});

it("recovers an exact lost save and adopts a newer baseline without discarding local work", () => {
  const draft = createAuthoringDraft({
    definition,
    editable: { id: "form", version: 1 },
    published: null,
  });
  const captured = draft.capture();
  const edit = draft.apply(
    [{ type: "field.remove", target: { stepId: "intake", fieldId: "name" } }],
    0,
  );
  expect(edit.kind).toBe("applied");
  const local = draft.getSnapshot().definition;

  expect(
    draft.recoverSave(captured, {
      definition: local,
      editable: { id: "form", version: 2 },
      published: null,
    }),
  ).toBe(false);
  expect(
    draft.recoverSave(captured, {
      definition,
      editable: { id: "form", version: 2 },
      published: null,
    }),
  ).toBe(true);
  expect(draft.getSnapshot()).toMatchObject({ definition: local, dirty: true });

  expect(
    draft.reconcile(
      {
        definition: local,
        editable: { id: "form", version: 2 },
        published: null,
      },
      "use-remote",
      1,
    ),
  ).toEqual({ kind: "stale" });
  expect(
    draft.reconcile(
      {
        definition,
        editable: { id: "form", version: 3 },
        published: { id: "form", revisionId: "live" },
      },
      "keep-local",
      1,
    ),
  ).toEqual({ kind: "reconciled" });
  expect(draft.getSnapshot()).toMatchObject({
    definition: local,
    editable: { version: 3 },
    dirty: true,
    canUndo: false,
    published: { revisionId: "live" },
  });
});

it("reports a missing custom runtime separately from structural editing", () => {
  const edit = applyStudioCommands(definition, [
    {
      type: "field.insert",
      into: { stepId: "intake" },
      field: {
        id: "priority",
        type: "custom",
        label: "Priority",
        extension: "priority",
        version: 1,
        config: {},
      },
    },
  ]);
  if (!edit.ok) throw new Error("Expected a structurally valid custom field.");
  expect(previewStudioDefinition(edit.value, { answers: {} })).toMatchObject({
    ok: false,
    issues: [{ code: "unsupported_extension" }],
  });
});

it("renames nested references and copies a page inside the same atomic batch", () => {
  const edit = applyStudioCommands(definition, [
    {
      type: "field.insert",
      into: { stepId: "intake", groups: ["sites"] },
      field: {
        id: "requiresAccess",
        type: "text",
        label: "Access instructions",
        visibleWhen: { field: "onSite", equals: true },
      },
    },
    {
      type: "field.rename",
      target: { stepId: "intake", groups: ["sites"], fieldId: "onSite" },
      id: "showAccess",
    },
    { type: "step.copy", stepId: "intake", newStepId: "backup" },
  ]);
  if (!edit.ok) throw new Error("Expected a valid rename and copy.");
  for (const step of edit.value.steps) {
    const repeat = step.fields[1];
    if (repeat?.type !== "repeat") throw new Error("Expected a repeat field.");
    expect(repeat.fields[0]?.id).toBe("showAccess");
    expect(repeat.fields[1]?.visibleWhen).toEqual({ field: "showAccess", equals: true });
  }
  expect(edit.value.steps[1]?.fields[1]?.id).not.toBe("sites");
});

it("provides scoped guided operands and explicit fallback routes", () => {
  const location = { stepId: "intake", groups: ["sites"] };
  const operands = listStudioRuleOperands(definition, location);
  const field = operands.find(({ reference }) => reference.field === "name");
  const row = operands.find(({ reference }) => reference.field === "onSite");
  if (!field || !row) throw new Error("Expected operands from both scopes.");
  expect(createStudioRuleClause(field, "equals", "Supplier")).toEqual({
    field: "name",
    source: "form",
    equals: "Supplier",
  });
  expect(createStudioRuleClause(row, "equals", "true")).toEqual({ field: "onSite", equals: true });
  expect(createStudioRuleClause(row, "gt", "true")).toBeUndefined();
  expect(inspectStudioRoutes(definition)).toMatchObject([
    { step: { id: "intake" }, fallback: null, routes: [] },
  ]);
  const next = applyStudioCommands(definition, [
    {
      type: "step.insert",
      step: { id: "followup", fields: [], layout: [{ type: "heading", text: "Follow up" }] },
    },
  ]);
  if (!next.ok) throw new Error("Expected a valid definition.");
  expect(inspectStudioFallthroughChanges(definition, next.value)).toEqual([
    { stepId: "intake", before: null, after: "followup" },
  ]);
});

it("retains independent samples as fields are renamed, removed, restored and cleared", () => {
  const draft = createAuthoringDraft({
    definition,
    editable: { id: "form", version: 1 },
    published: null,
  });
  const scenarios = createStudioScenarios({
    definition,
    createAnswers: () => ({
      name: "Default supplier",
      sites: [{ id: "north", values: { onSite: true } }],
    }),
  });
  function sync() {
    const snapshot = draft.getSnapshot();
    scenarios.updateDefinition(snapshot.definition, snapshot.identityChanges);
  }

  expect(scenarios.add(true)).toBe(true);
  scenarios.setAnswer(["sites", "north", "onSite"], false);
  expect(
    draft.apply(
      [
        {
          type: "field.rename",
          target: { stepId: "intake", groups: ["sites"], fieldId: "onSite" },
          id: "access",
        },
      ],
      0,
    ).kind,
  ).toBe("applied");
  sync();
  expect(scenarios.getSnapshot().scenarios.map(({ answers }) => answers.sites)).toEqual([
    [{ id: "north", values: { access: true } }],
    [{ id: "north", values: { access: false } }],
  ]);

  expect(draft.undo()).toBe(true);
  sync();
  expect(scenarios.getSnapshot().scenarios[1]?.answers.sites).toEqual([
    { id: "north", values: { onSite: false } },
  ]);
  expect(draft.redo()).toBe(true);
  sync();

  expect(
    draft.apply(
      [
        {
          type: "field.remove",
          target: { stepId: "intake", fieldId: "name" },
        },
      ],
      draft.getSnapshot().workingVersion,
    ).kind,
  ).toBe("applied");
  sync();
  expect(scenarios.getSnapshot().scenarios[0]?.answers).not.toHaveProperty("name");
  expect(draft.undo()).toBe(true);
  sync();
  expect(scenarios.getSnapshot().scenarios[0]?.answers.name).toBe("Default supplier");

  scenarios.setAnswer(["name"], undefined);
  expect(scenarios.getSnapshot().scenarios[1]?.answers).not.toHaveProperty("name");
  scenarios.editRepeat(["sites"], { op: "remove", itemId: "north" });
  expect(scenarios.getSnapshot().scenarios[1]?.answers.sites).toEqual([]);
  scenarios.reset();
  expect(scenarios.getSnapshot().scenarios[1]?.answers.name).toBe("Default supplier");
});

it("keeps the reviewed cutover and publication identity in the replayable command", () => {
  const draft = createAuthoringDraft({
    definition,
    editable: { id: "form", version: 2 },
    published: { id: "form", revisionId: "live" },
  });
  const candidate = draft.capture();
  expect(prepareStudioPublication(candidate, "next")).toMatchObject({
    previousAcceptance: "closing",
    closeEarlierRevisions: false,
  });
  const command = prepareStudioPublication(candidate, "next", "close-all-earlier");
  expect(command).toMatchObject({
    form: { id: "form", version: 2 },
    expectedPublishedRevisionId: "live",
    publicationId: "next",
    previousAcceptance: "closed",
    closeEarlierRevisions: true,
  });
  expect(command.definition).toBe(candidate.definition);
  expect(Object.isFrozen(command)).toBe(true);
});

it("simulates private scoring while keeping the respondent projection private", () => {
  const quiz = {
    formatVersion: 2,
    context: [{ id: "region", type: "text", label: "Region", required: true }],
    steps: [
      {
        id: "quiz",
        fields: [{ id: "points", type: "number", label: "Points", required: true }],
      },
    ],
    privateScores: [{ id: "risk", formula: { op: "field", field: "points" } }],
    outcomes: [
      { id: "accepted", label: "Accepted" },
      { id: "review", label: "Review" },
    ],
    defaultOutcome: "accepted",
    privateOutcomeRules: [{ when: { field: "risk", op: "gte", value: 10 }, outcomeId: "review" }],
  } satisfies FlowDefinition;

  const scenarios = createStudioScenarios({ definition: quiz });
  scenarios.setAnswer(["points"], 12);
  expect(scenarios.setContext("unknown", "NA")).toBe(false);
  expect(scenarios.setContext("region", "NA")).toBe(true);
  const sample = scenarios.getSnapshot().scenarios[0];
  if (!sample) throw new Error("Expected a scenario.");

  const progress = previewStudioDefinition(quiz, sample);
  if (!progress.ok) throw new Error("Expected valid simulation progress.");
  expect(progress.value.definition).not.toHaveProperty("privateScores");
  expect(progress.value.progress).not.toHaveProperty("outcomeId");
  expect(previewStudioFinalization(quiz, sample)).toMatchObject({
    ok: true,
    value: { privateScores: { risk: 12 }, outcomeId: "review" },
  });
});

it("rewrites references and scenario selections for a renamed option", () => {
  const form = {
    formatVersion: 2,
    steps: [
      {
        id: "start",
        fields: [
          {
            id: "service",
            type: "choice",
            label: "Service",
            options: [
              { id: "repair", label: "Repair" },
              { id: "install", label: "Install" },
            ],
          },
          {
            id: "location",
            type: "text",
            label: "Location",
            visibleWhen: { field: "service", equals: "repair" },
          },
        ],
      },
    ],
  } satisfies FlowDefinition;
  const draft = createAuthoringDraft({
    definition: form,
    editable: { id: "form", version: 1 },
    published: null,
  });
  const scenarios = createStudioScenarios({ definition: form });
  scenarios.setAnswer(["service"], "repair");
  expect(
    draft.apply(
      [
        {
          type: "option.rename",
          target: { stepId: "start", fieldId: "service" },
          optionId: "repair",
          id: "maintenance",
        },
      ],
      0,
    ).kind,
  ).toBe("applied");
  const changed = draft.getSnapshot();
  scenarios.updateDefinition(changed.definition, changed.identityChanges);
  expect(changed.definition.steps[0]?.fields[1]?.visibleWhen).toEqual({
    field: "service",
    equals: "maintenance",
  });
  expect(scenarios.getSnapshot().scenarios[0]?.answers.service).toBe("maintenance");

  expect(draft.undo()).toBe(true);
  const original = draft.getSnapshot();
  scenarios.updateDefinition(original.definition, original.identityChanges);
  expect(scenarios.getSnapshot().scenarios[0]?.answers.service).toBe("repair");
});
