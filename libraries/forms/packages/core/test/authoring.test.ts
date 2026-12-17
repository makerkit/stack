import { expect, expectTypeOf, it } from "vite-plus/test";
import { defineForm, InvalidFormDefinitionError } from "../src/index.ts";
import type {
  AnswerFor,
  AnswersFor,
  ContextFor,
  UnknownFieldReference,
  WritableFieldIdFor,
} from "../src/index.ts";

it("infers authored option IDs, nested answers, and context without requiring inactive answers", () => {
  const intake = defineForm({
    formatVersion: 2,
    context: [{ type: "boolean", id: "partner", label: "Partner", required: true }],
    steps: [
      {
        id: "booking",
        fields: [
          {
            type: "choice",
            id: "market",
            label: "Market",
            required: true,
            options: [
              { id: "eu", label: "Europe" },
              { id: "us", label: "United States" },
            ],
          },
          {
            type: "multi_choice",
            id: "interests",
            label: "Interests",
            options: [
              { id: "tennis", label: "Tennis" },
              { id: "cycling", label: "Cycling" },
            ],
          },
          {
            type: "repeat",
            id: "guests",
            label: "Guests",
            maxItems: 4,
            fields: [
              { type: "text", id: "name", label: "Name", required: true },
              { type: "number", id: "fee", label: "Fee" },
            ],
          },
          {
            type: "calculated",
            id: "total",
            label: "Total",
            formula: { op: "sum", group: "guests", field: "fee" },
          },
        ],
      },
    ],
  });

  expectTypeOf<WritableFieldIdFor<typeof intake>>().toEqualTypeOf<
    "market" | "interests" | "guests"
  >();
  expectTypeOf<AnswersFor<typeof intake>>().toEqualTypeOf<{
    readonly market?: "eu" | "us";
    readonly interests?: readonly ("tennis" | "cycling")[];
    readonly guests?: readonly {
      readonly id: string;
      readonly values: { readonly name?: string; readonly fee?: number };
    }[];
  }>();
  expectTypeOf<ContextFor<typeof intake>>().toEqualTypeOf<{ readonly partner?: boolean }>();
  expect(intake.steps[0].fields[0].id).toBe("market");
});

it("reports runtime authoring errors even when a definition is structurally typed", () => {
  expect(() =>
    defineForm({
      formatVersion: 1,
      fields: [
        { id: "email", type: "email", label: "Email" },
        { id: "email", type: "text", label: "Second email" },
      ],
    }),
  ).toThrow(InvalidFormDefinitionError);
});

it("rejects a condition on an unknown field at compile time and at runtime", () => {
  expect(() =>
    // @ts-expect-error The error names the reference: unknownFieldReference: "countryy".
    defineForm({
      formatVersion: 2,
      steps: [
        {
          id: "address",
          fields: [
            { type: "text", id: "country", label: "Country" },
            {
              type: "text",
              id: "state",
              label: "State",
              visibleWhen: { field: "countryy", equals: "US" },
            },
          ],
        },
      ],
    }),
  ).toThrow(InvalidFormDefinitionError);

  const valid = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "address",
        fields: [
          { type: "text", id: "country", label: "Country" },
          {
            type: "text",
            id: "state",
            label: "State",
            visibleWhen: { field: "country", equals: "US" },
          },
        ],
      },
    ],
  });
  expectTypeOf<UnknownFieldReference<typeof valid>>().toEqualTypeOf<never>();
  expectTypeOf<AnswerFor<typeof valid, "country">>().toEqualTypeOf<string>();
});

it("rejects a field reference to a step or option ID at compile time and at runtime", () => {
  expect(() =>
    // @ts-expect-error unknownFieldReference: "address" names a step, not a field.
    defineForm({
      formatVersion: 2,
      steps: [
        {
          id: "address",
          fields: [
            { type: "text", id: "country", label: "Country" },
            {
              type: "text",
              id: "state",
              label: "State",
              visibleWhen: { field: "address", equals: "US" },
            },
          ],
        },
      ],
    }),
  ).toThrow(InvalidFormDefinitionError);

  expect(() =>
    // @ts-expect-error unknownFieldReference: "pro" names a choice option, not a field.
    defineForm({
      formatVersion: 2,
      steps: [
        {
          id: "billing",
          fields: [
            {
              type: "choice",
              id: "plan",
              label: "Plan",
              options: [
                { id: "free", label: "Free" },
                { id: "pro", label: "Pro" },
              ],
            },
            {
              type: "text",
              id: "other",
              label: "Other",
              visibleWhen: { field: "pro", equals: "x" },
            },
          ],
        },
      ],
    }),
  ).toThrow(InvalidFormDefinitionError);
});

it("rejects a field reference widened to string at compile time", () => {
  // Previously one widened reference switched the check off for the whole form.
  const widened: string = "country";

  // @ts-expect-error unknownFieldReference: string cannot be proven to name a field.
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "address",
        fields: [
          { type: "text", id: "country", label: "Country" },
          {
            type: "text",
            id: "city",
            label: "City",
            visibleWhen: { field: widened, equals: "x" },
          },
        ],
      },
    ],
  });
  expect(form.steps[0].fields).toHaveLength(2);

  type Mixed = UnknownFieldReference<{
    readonly formatVersion: 1;
    readonly fields: readonly [
      { readonly type: "text"; readonly id: "country"; readonly label: "Country" },
      {
        readonly type: "text";
        readonly id: "city";
        readonly label: "City";
        readonly visibleWhen: { readonly field: string; readonly equals: "x" };
      },
    ];
  }>;
  expectTypeOf<Mixed>().toEqualTypeOf<string>();
});

it("accepts references to repeat children and context fields only from their scopes", () => {
  const valid = defineForm({
    formatVersion: 2,
    context: [{ type: "boolean", id: "partner", label: "Partner" }],
    steps: [
      {
        id: "people",
        fields: [
          {
            type: "repeat",
            id: "guests",
            label: "Guests",
            maxItems: 3,
            fields: [
              { type: "text", id: "name", label: "Name" },
              {
                type: "text",
                id: "diet",
                label: "Diet",
                visibleWhen: { field: "name", equals: "Alex" },
              },
            ],
          },
          {
            type: "text",
            id: "note",
            label: "Note",
            visibleWhen: { field: "partner", source: "context", equals: true },
          },
        ],
      },
    ],
  });
  expectTypeOf<UnknownFieldReference<typeof valid>>().toEqualTypeOf<never>();

  type ContextAsField = UnknownFieldReference<{
    readonly formatVersion: 1;
    readonly context: readonly [
      { readonly type: "boolean"; readonly id: "partner"; readonly label: "Partner" },
    ];
    readonly fields: readonly [
      {
        readonly type: "text";
        readonly id: "note";
        readonly label: "Note";
        readonly visibleWhen: { readonly field: "partner"; readonly equals: true };
      },
    ];
  }>;
  expectTypeOf<ContextAsField>().toEqualTypeOf<"partner">();
});

it("resolves private scores only in later scoring formulas and private outcome rules", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [{ id: "items", fields: [{ type: "number", id: "qty", label: "Quantity" }] }],
    outcomes: [
      { id: "pass", label: "Pass" },
      { id: "fail", label: "Fail" },
    ],
    defaultOutcome: "fail",
    privateScores: [
      { id: "points", formula: { op: "field", field: "qty" } },
      { id: "total", formula: { op: "field", field: "points" } },
    ],
    privateOutcomeRules: [{ when: { field: "total", equals: 1 }, outcomeId: "pass" }],
  });
  expectTypeOf<UnknownFieldReference<typeof form>>().toEqualTypeOf<never>();
  type PublicRule = typeof form & {
    steps: readonly [{ fields: readonly [{ id: "qty"; visibleWhen: { field: "points" } }] }];
  };
  expectTypeOf<UnknownFieldReference<PublicRule>>().toEqualTypeOf<"points">();
  type InvalidOutcome = Omit<typeof form, "privateOutcomeRules"> & {
    privateOutcomeRules: readonly [{ when: { field: "qty" } }];
  };
  expectTypeOf<UnknownFieldReference<InvalidOutcome>>().toEqualTypeOf<"qty">();
  type ForwardScore = {
    privateScores: readonly [
      { id: "a"; formula: { field: "b" } },
      { id: "b"; formula: { field: "noSuchId" } },
    ];
  };
  expectTypeOf<UnknownFieldReference<ForwardScore>>().toEqualTypeOf<"b" | "noSuchId">();
  type ExtensionConfig = {
    fields: readonly [{ type: "custom"; id: "opaque"; config: { field: "remoteColumn" } }];
  };
  expectTypeOf<UnknownFieldReference<ExtensionConfig>>().toEqualTypeOf<never>();
});
