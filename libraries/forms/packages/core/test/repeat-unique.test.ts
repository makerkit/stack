import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  validateAnswers,
  validateCheckpointAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { FlowDefinition, RepeatField, RepeatItem } from "../src/index.ts";

const allocations: RepeatField = {
  id: "allocations",
  label: "Allocations",
  type: "repeat",
  maxItems: 5,
  fields: [
    { id: "enabled", label: "Enabled", type: "boolean" },
    {
      id: "instrument",
      label: "Instrument",
      type: "text",
      visibleWhen: { field: "enabled", equals: true },
    },
    { id: "notional", label: "Notional", type: "decimal", precision: 8, scale: 2 },
    { id: "reference", label: "Reference", type: "text" },
  ],
  uniqueKeys: [
    { id: "one_allocation", fields: ["instrument", "notional"] },
    { id: "one_reference", fields: ["reference"] },
  ],
};

function definition(group: RepeatField): FlowDefinition {
  return {
    formatVersion: 2,
    steps: [
      {
        id: "terms",
        checkpoint: true,
        fields: [{ id: "legs", label: "Legs", type: "repeat", maxItems: 2, fields: [group] }],
      },
    ],
  };
}

function leg(id: string, values: readonly RepeatItem[]): RepeatItem {
  return { id, values: { allocations: values } };
}

it("reports every duplicate key per nested list using active normalized answers", () => {
  const parsed = validateDefinition(definition(allocations));
  if (!parsed.ok) throw new Error("Expected valid unique keys.");

  const base = { enabled: true, instrument: "bond", notional: "1", reference: "A" };
  const first = { id: "first", values: base };
  const second = { id: "second", values: { ...base, notional: "1.00" } };
  const inactive = { id: "hidden", values: { ...base, enabled: false, reference: "" } };
  const incomplete = { id: "blank", values: { instrument: "  ", reference: " " } };
  const answers = {
    legs: [leg("left", [first, second, inactive, incomplete]), leg("right", [first])],
  };
  const issues = [
    {
      code: "check_failed",
      path: ["legs", "left", "allocations", "first"],
      checkId: "one_allocation",
    },
    {
      code: "check_failed",
      path: ["legs", "left", "allocations", "second"],
      checkId: "one_allocation",
    },
    {
      code: "check_failed",
      path: ["legs", "left", "allocations", "first", "reference"],
      checkId: "one_reference",
    },
    {
      code: "check_failed",
      path: ["legs", "left", "allocations", "second", "reference"],
      checkId: "one_reference",
    },
  ];

  expect(validateAnswers(parsed.value, answers, false).ok).toBe(true);
  expect(evaluateProgress(parsed.value, answers)).toMatchObject({ complete: false, issues });
  expect(validateCheckpointAnswers(parsed.value, "terms", answers)).toEqual({ ok: false, issues });
  expect(validateFinalAnswers(parsed.value, answers)).toEqual({ ok: false, issues });
  expect(
    validateFinalAnswers(parsed.value, {
      legs: [leg("left", [first, inactive, incomplete]), leg("right", [first])],
    }).ok,
  ).toBe(true);
});

it("rejects unsupported fields and check ID collisions when publishing a unique key", () => {
  const path = ["steps", "0", "fields", "0", "fields", "0", "uniqueKeys", "0"];
  const unknown = { ...allocations, uniqueKeys: [{ id: "missing", fields: ["parentMargin"] }] };
  expect(validateDefinition(definition(unknown))).toEqual({
    ok: false,
    issues: [{ code: "unknown_field", path: [...path, "fields", "0"] }],
  });

  const nonScalar = {
    ...allocations,
    fields: [
      ...allocations.fields,
      { id: "files", label: "Files", type: "attachment", maxFiles: 1 },
    ],
    uniqueKeys: [{ id: "unique_files", fields: ["files"] }],
  } satisfies RepeatField;
  expect(validateDefinition(definition(nonScalar))).toEqual({
    ok: false,
    issues: [{ code: "invalid", path: [...path, "fields", "0"] }],
  });

  const collision = {
    ...allocations,
    checks: [{ id: "one_allocation", assert: { op: "present", field: "instrument" } }],
  } satisfies RepeatField;
  expect(validateDefinition(definition(collision))).toEqual({
    ok: false,
    issues: [{ code: "duplicate", path: [...path, "id"] }],
  });
});
