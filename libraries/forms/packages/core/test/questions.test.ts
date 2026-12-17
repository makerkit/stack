import { expect, expectTypeOf, it } from "vite-plus/test";
import {
  createCustomFields,
  exportAnswerSchema,
  localizeForm,
  questions,
  surveyFields,
  validateAnswers,
  defineForm,
  validateDefinition,
  parseFormPrefill,
  evaluateProgress,
} from "../src/index.ts";
import type { AnswerFor } from "../src/index.ts";

const choices = [
  { id: "a", label: "First" },
  { id: "b", label: "Second" },
] as const;
const registry = createCustomFields(surveyFields);
const survey = defineForm(
  {
    formatVersion: 2,
    steps: [
      {
        id: "survey",
        fields: [
          questions.ranking({ id: "order", label: "Rank" }, { options: choices }),
          questions.matrix(
            { id: "grid", label: "Opinions" },
            {
              rows: [
                { id: "speed", label: "Speed" },
                { id: "cost", label: "Cost" },
              ],
              columns: choices,
            },
          ),
          questions.nps({ id: "score", label: "Recommend?" }),
          questions.opinionScale({ id: "scale", label: "Agree?" }, -2, 2),
          questions.consent({ id: "terms", label: "Agree" }),
          questions.signature({ id: "signed", label: "Signature" }),
          {
            type: "choice",
            id: "image",
            label: "Favorite",
            options: [{ ...choices[0], image: { assetId: "img-1", alt: "Forest" } }, choices[1]],
          },
        ],
      },
    ],
  },
  registry,
);

it("retains ranked order and allows an incomplete grid and ranking only in a draft", () => {
  expectTypeOf<AnswerFor<typeof survey, "order">["value"]>().toEqualTypeOf<
    readonly ("a" | "b")[]
  >();
  expectTypeOf<AnswerFor<typeof survey, "grid">["value"]["speed"]>().toEqualTypeOf<
    "a" | "b" | undefined
  >();
  const partial = {
    order: { type: "custom", value: ["b"] },
    grid: { type: "custom", value: { cost: "a" } },
    terms: true,
  };
  expect(validateAnswers(survey, partial, false, registry)).toEqual({ ok: true, value: partial });
  expect(validateAnswers(survey, partial, true, registry)).toMatchObject({
    ok: false,
    issues: [
      { path: ["order"], reason: "incomplete" },
      { path: ["grid"], reason: "incomplete" },
    ],
  });
  const full = {
    order: { type: "custom", value: ["b", "a"] },
    grid: { type: "custom", value: { cost: "a", speed: "b" } },
    terms: true,
    score: 0,
    scale: -2,
    image: "a",
    signed: ["file_abc"],
  };
  expect(validateAnswers(survey, full, true, registry)).toEqual({ ok: true, value: full });
  expect(validateDefinition(survey, registry)).toMatchObject({
    ok: true,
    value: {
      steps: [
        {
          fields: expect.arrayContaining([
            expect.objectContaining({ id: "image", options: survey.steps[0].fields[6].options }),
          ]),
        },
      ],
    },
  });
});
it.each([
  ["order", { type: "custom", value: ["a", "a"] }],
  ["order", { type: "custom", value: ["z"] }],
  ["grid", { type: "custom", value: { cost: "x" } }],
  ["grid", { type: "custom", value: { extra: "a" } }],
  ["score", 11],
  ["score", 1.2],
  ["scale", -3],
  ["signed", ["file_a", "file_b"]],
  ["terms", false],
] as const)("refuses invalid %s answers", (id, value) => {
  expect(validateAnswers(survey, { terms: true, [id]: value }, true, registry)).toMatchObject({
    ok: false,
    issues: [{ path: [id] }],
  });
});
it("allows only explicitly named prefill parameters and excludes verified and consent fields", () => {
  expect(
    parseFormPrefill(
      survey,
      { terms: "true", signed: "file_z", score: "0", scale: "-2", other: "hidden" },
      ["score", "scale"],
    ),
  ).toEqual({ ok: true, value: { score: 0, scale: -2 } });
  expect(parseFormPrefill(survey, { terms: "true" }, ["terms", "signed"])).toMatchObject({
    ok: false,
    issues: [{ path: ["terms"] }, { path: ["signed"] }],
  });
  expect(
    parseFormPrefill(survey, { score: "  ", image: "unknown" }, ["score", "image"]),
  ).toMatchObject({ ok: false, issues: [{ path: ["score"] }, { path: ["image"] }] });
});
it("accepts a full 100-step route and rejects the next step", () => {
  const step = (index: number) => ({
    id: "step" + index,
    fields: [{ id: "q" + index, type: "text", label: "Question" }],
  });
  const steps = Array.from({ length: 100 }, (_, index) => step(index));
  const parsed = validateDefinition({ formatVersion: 2, steps });
  if (!parsed.ok) throw new Error("Expected a valid route");
  expect(evaluateProgress(parsed.value, {}).steps.at(-1)?.fieldIds).toEqual(["q99"]);
  expect(
    validateDefinition({
      formatVersion: 2,
      steps: [...steps, { id: "extra", fields: [], layout: [{ type: "paragraph", text: "End" }] }],
    }).ok,
  ).toBe(false);
});

it("reads repeated URL choices and rejects duplicate scalars and fractional integer scores", () => {
  const form = defineForm({
    formatVersion: 1,
    fields: [
      questions.nps({ id: "score", label: "Score" }),
      { id: "pick", type: "multi_choice", label: "Choose", options: choices },
    ],
  });
  expect(
    parseFormPrefill(form, new URLSearchParams("pick=a&pick=b&score=0"), ["pick", "score"]),
  ).toEqual({
    ok: true,
    value: { pick: ["a", "b"], score: 0 },
  });
  expect(parseFormPrefill(form, new URLSearchParams("score=1&score=2"), ["score"]).ok).toBe(false);
  expect(parseFormPrefill(form, { score: "1.000000000000000000001" }, ["score"]).ok).toBe(false);
});

it("exports partial draft shapes and translates survey axes without changing answer IDs", () => {
  const localized = localizeForm(
    survey,
    {
      "fields.grid.rows.cost.label": "Costo",
      "fields.grid.columns.b.label": "Segundo",
      "fields.order.options.a.label": "Primero",
    },
    registry,
  );
  if (!localized.ok) throw new Error("Expected translated form");
  expect(exportAnswerSchema(localized.value, registry)).toMatchObject({
    ok: true,
    value: {
      properties: {
        order: {
          properties: {
            value: { type: "array", uniqueItems: true, maxItems: 2, items: { enum: ["a", "b"] } },
          },
        },
        grid: {
          properties: {
            value: {
              type: "object",
              additionalProperties: false,
              properties: {
                cost: { enum: ["a", "b"] },
                speed: { enum: ["a", "b"] },
              },
            },
          },
        },
      },
    },
  });
  expect(
    validateAnswers(
      localized.value,
      {
        terms: true,
        order: { type: "custom", value: ["b", "a"] },
        grid: { type: "custom", value: { cost: "a", speed: "b" } },
      },
      true,
      registry,
    ).ok,
  ).toBe(true);
});

it("rejects duplicate axes, impossible rankings and untrusted image URLs", () => {
  const header = { id: "survey", label: "Survey" };
  for (const field of [
    questions.matrix(header, { rows: [choices[0], choices[0]], columns: choices }),
    questions.ranking(header, { options: choices, count: 3 }),
    {
      ...header,
      type: "choice",
      options: [
        { ...choices[0], image: { assetId: "https://example.test/image", alt: "Picture" } },
        choices[1],
      ],
    },
    {
      ...header,
      type: "choice",
      options: [{ ...choices[0], image: { assetId: "asset", alt: " " } }, choices[1]],
    },
  ]) {
    expect(
      validateDefinition({ formatVersion: 2, steps: [{ id: "step", fields: [field] }] }, registry)
        .ok,
    ).toBe(false);
  }
});

it("accepts runtime field IDs after loading a published definition", () => {
  const parsed = validateDefinition(survey, registry);
  if (!parsed.ok) throw new Error("Expected valid definition");
  expect(parseFormPrefill(parsed.value, { score: "2" }, ["score"])).toEqual({
    ok: true,
    value: { score: 2 },
  });
  // @ts-expect-error authored definitions still reject unknown field IDs
  expect(parseFormPrefill(survey, {}, ["unknown"]).ok).toBe(false);
});
