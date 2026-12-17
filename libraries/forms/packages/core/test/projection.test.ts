import { expect, it, expectTypeOf } from "vite-plus/test";
import {
  createCustomFields,
  domainFields,
  defineForm,
  exportAnswerSchema,
  validateAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { AnswersFor } from "../src/index.ts";
const registry = createCustomFields(domainFields);
const rate = {
  id: "rate",
  label: "Rate",
  type: "custom",
  extension: "percentage",
  version: 1,
  projection: "number",
  config: null,
} as const;
const formula = {
  id: "copy",
  label: "Copy",
  type: "calculated",
  formula: { op: "field", field: "rate" },
} as const;
const definition = defineForm(
  {
    formatVersion: 2,
    steps: [
      {
        id: "step",
        fields: [
          rate,
          formula,
          {
            type: "text",
            id: "note",
            label: "Note",
            visibleWhen: { op: "gt", field: "rate", value: 50 },
          },
          { type: "repeat", id: "lines", label: "Lines", maxItems: 2, fields: [rate, formula] },
          {
            id: "sum",
            label: "Total",
            type: "calculated",
            formula: { op: "sum", group: "lines", field: "rate" },
          },
        ],
      },
    ],
  },
  registry,
);

it("uses scalar projections for conditions and formulas without changing custom envelopes", () => {
  expectTypeOf<
    NonNullable<AnswersFor<typeof definition>["rate"]>["value"]
  >().toEqualTypeOf<number>();
  const answer = { type: "custom", value: 25 } as const;
  const input = {
    rate: answer,
    note: "inactive",
    lines: [{ id: "one", values: { rate: answer } }],
  };
  expect(validateAnswers(definition, input, true, registry)).toEqual({
    ok: true,
    value: {
      rate: answer,
      copy: 25,
      lines: [{ id: "one", values: { rate: answer, copy: 25 } }],
      sum: 25,
    },
  });
  expect(
    validateAnswers(definition, { rate: { type: "custom", value: 101 } }, false, registry),
  ).toMatchObject({ ok: false, issues: [{ code: "invalid_custom_value" }] });
});
it("keeps opaque extensions out of expressions and refuses a mismatched normalized type", () => {
  const opaque = { ...rate, projection: undefined };
  expect(
    validateDefinition({ formatVersion: 2, steps: [{ id: "step", fields: [opaque, formula] }] }).ok,
  ).toBe(false);
  const mismatch = createCustomFields([
    {
      id: "percentage",
      version: 1,
      validateConfig: () => true,
      normalize: () => ({ ok: true, value: "private" }),
    },
  ]);
  expect(
    validateAnswers(definition, { rate: { type: "custom", value: 2 } }, false, mismatch),
  ).toEqual({ ok: false, issues: [{ code: "extension_failed", path: ["rate"] }] });
});
it("exports only writable draft shapes including nested schemas", () => {
  const result = exportAnswerSchema(definition, registry);
  expect(result).toMatchObject({
    ok: true,
    value: {
      additionalProperties: false,
      properties: {
        rate: { properties: { value: { type: "number" } } },
        lines: { items: { properties: { values: { properties: { rate: { type: "object" } } } } } },
      },
    },
  });
  expect(JSON.stringify(result)).not.toMatch(/"copy"|"sum"|"config"|"visibleWhen"/);
});
