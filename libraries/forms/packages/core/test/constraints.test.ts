import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  getRepeatItemFields,
  readHiddenFields,
  validateAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { ChronologicalField, FlowDefinition, RepeatField } from "../src/index.ts";

const form: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "contact",
      fields: [
        {
          id: "message",
          label: "Message",
          type: "text",
          constraints: { minLength: 2, maxLength: 5 },
        },
        {
          id: "seats",
          label: "Seats",
          type: "number",
          constraints: { min: 1, max: 10, integer: true },
        },
        { id: "consent", label: "Consent", type: "boolean", constraints: { mustBeTrue: true } },
        {
          id: "price",
          label: "Price",
          type: "decimal",
          precision: 20,
          scale: 4,
          constraints: { min: "9007199254740993.0001", max: "9007199254740993.0002" },
        },
      ],
    },
  ],
};

it("validates supplied values and only requires explicit consent at finalization", () => {
  const parsed = validateDefinition(form);
  if (!parsed.ok) throw new Error("Expected valid field constraints.");

  expect(validateAnswers(parsed.value, {}, false)).toEqual({ ok: true, value: {} });
  expect(validateAnswers(parsed.value, {}, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["consent"] }],
  });
  expect(
    validateAnswers(
      parsed.value,
      {
        message: "x",
        seats: 1.5,
        consent: false,
        price: "9007199254740993.0000",
      },
      false,
    ),
  ).toEqual({
    ok: false,
    issues: [
      { code: "too_short", path: ["message"] },
      { code: "not_integer", path: ["seats"] },
      { code: "must_be_true", path: ["consent"] },
      { code: "out_of_range", path: ["price"] },
    ],
  });
  expect(validateAnswers(parsed.value, { message: "123456", seats: 11 }, false)).toEqual({
    ok: false,
    issues: [
      { code: "too_long", path: ["message"] },
      { code: "out_of_range", path: ["seats"] },
    ],
  });
  expect(
    validateAnswers(
      parsed.value,
      {
        message: "ok",
        seats: 10,
        consent: true,
        price: "9007199254740993.0002",
      },
      true,
    ).ok,
  ).toBe(true);
});

it("rejects impossible constraints and constraints for the wrong field type", () => {
  const fields = [
    { type: "text", constraints: { minLength: 4, maxLength: 2 } },
    { type: "text", constraints: { minLength: -1 } },
    { type: "number", constraints: { min: 0.2, max: 0.8, integer: true } },
    { type: "number", constraints: { min: Infinity } },
    { type: "boolean", constraints: { min: 0 } },
    { type: "decimal", precision: 4, scale: 2, constraints: { min: "1.001" } },
    { type: "decimal", precision: 4, scale: 2, constraints: { min: "1.2", max: "1.1" } },
    { type: "repeat", maxItems: 1, fields: form.steps[0]?.fields, constraints: { minLength: 1 } },
    { type: "custom", extension: "host", version: 1, config: null, constraints: { minLength: 1 } },
  ];
  for (const field of fields) {
    expect(
      validateDefinition({
        formatVersion: 2,
        steps: [{ id: "contact", fields: [{ id: "field", label: "Field", ...field }] }],
      }).ok,
    ).toBe(false);
  }
});

it("rejects a zero-length maximum for required or conditionally required text", () => {
  const emptyText = { id: "note", label: "Note", type: "text", constraints: { maxLength: 0 } };
  const validate = (note: unknown) =>
    validateDefinition({
      formatVersion: 2,
      steps: [
        {
          id: "start",
          fields: [{ id: "team", label: "Team", type: "boolean" }, note],
        },
      ],
    });
  expect(validate(emptyText).ok).toBe(true);
  expect(validate({ ...emptyText, required: true }).ok).toBe(false);
  expect(validate({ ...emptyText, requiredWhen: { field: "team", equals: true } }).ok).toBe(false);
});

it("enforces inclusive date and time bounds for drafts, repeats, and hidden inputs", () => {
  const date = {
    id: "day",
    label: "Appointment day",
    type: "date",
    constraints: { min: "2028-02-29", max: "2028-03-01" },
  } satisfies ChronologicalField;
  const time = {
    id: "time",
    label: "Appointment time",
    type: "time",
    constraints: { min: "08:30", max: "17:00" },
  } satisfies ChronologicalField;
  const windows = {
    id: "windows",
    type: "repeat",
    label: "Windows",
    maxItems: 2,
    fields: [time],
  } satisfies RepeatField;
  const parsed = validateDefinition({
    formatVersion: 2,
    context: [{ ...time, id: "cutoff", defaultValue: "17:00", queryParameter: "cutoff" }],
    steps: [{ id: "schedule", fields: [date, windows] }],
  });
  if (!parsed.ok) throw new Error("Expected chronological bounds to validate.");

  const repeat = (value: string) => [{ id: "first", values: { time: value } }];
  expect(getRepeatItemFields(windows, {})).toEqual([time]);
  expect(validateAnswers(parsed.value, {}, false).ok).toBe(true);
  expect(
    validateAnswers(parsed.value, { day: "2028-02-29", windows: repeat("17:00") }, true).ok,
  ).toBe(true);
  expect(
    validateAnswers(parsed.value, { day: "2028-03-01", windows: repeat("08:30") }, true).ok,
  ).toBe(true);

  const answers = { day: "2028-03-02", windows: repeat("08:29") };
  const issues = [
    { code: "out_of_range", path: ["day"] },
    { code: "out_of_range", path: ["windows", "first", "time"] },
  ];
  expect(validateAnswers(parsed.value, answers, false)).toEqual({ ok: false, issues });
  expect(evaluateProgress(parsed.value, answers)).toMatchObject({ complete: false, issues });
  expect(readHiddenFields(parsed.value, new URLSearchParams("cutoff=17%3A01"))).toEqual({
    ok: false,
    issues: [{ code: "out_of_range", path: ["context", "cutoff"] }],
  });
});

it("rejects malformed and inverted bounds and invalid hidden defaults", () => {
  for (const [type, constraints] of [
    ["date", { min: "2027-02-29" }],
    ["date", { min: "2028-03-01", max: "2028-02-29" }],
    ["time", { min: "8:30" }],
    ["time", { max: "24:00" }],
    ["time", { min: "22:00", max: "02:00" }],
    ["email", { min: "a@example.com" }],
  ] as const) {
    expect(
      validateDefinition({
        formatVersion: 1,
        fields: [{ id: "field", label: "Field", type, constraints }],
      }).ok,
    ).toBe(false);
  }
  expect(
    validateDefinition({
      formatVersion: 2,
      context: [
        {
          id: "cutoff",
          label: "Cutoff",
          type: "time",
          defaultValue: "08:29",
          constraints: { min: "08:30" },
        },
      ],
      steps: [{ id: "entry", fields: [{ id: "name", label: "Name", type: "text" }] }],
    }).ok,
  ).toBe(false);
});
