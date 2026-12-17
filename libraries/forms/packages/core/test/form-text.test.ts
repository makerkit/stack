import { expect, it } from "vite-plus/test";
import {
  compileFormText,
  collectFormMessages,
  defineForm,
  localizeForm,
  evaluateProgress,
} from "../src/index.ts";

const definition = defineForm({
  formatVersion: 2,
  context: [{ id: "secret", type: "text", label: "Private" }],
  outcomes: [{ id: "done", label: "Done" }],
  defaultOutcome: "done",
  steps: [
    {
      id: "start",
      fields: [
        { type: "boolean", id: "show", label: "Reveal" },
        {
          type: "text",
          id: "company",
          label: "Company",
          visibleWhen: { field: "show", equals: true },
        },
        { type: "number", id: "amount", label: "Amount" },
        {
          type: "calculated",
          id: "total",
          label: "Total",
          formula: { op: "field", field: "amount" },
        },
        {
          type: "choice",
          id: "pick",
          label: "Plan",
          options: [
            { id: "one", label: "One", image: { assetId: "asset", alt: "First" } },
            { id: "two", label: "Two", visibleWhen: { field: "show", equals: true } },
          ],
        },
        { type: "attachment", id: "proof", label: "Proof", maxFiles: 1 },
        {
          type: "repeat",
          id: "people",
          maxItems: 2,
          label: "People",
          fields: [{ type: "text", id: "name", label: "Name" }],
        },
      ],
    },
    { id: "thanks", fields: [], layout: [{ type: "heading", text: "Thank you" }] },
  ],
});

it("recalls active answers and calculated values as plain text with no recursive expansion", () => {
  const copy = compileFormText(
    definition,
    "{{company|there}} • {{pick|none}} • {{total}} • {{show}}",
  );
  if (!copy.ok) throw new Error();
  const answers = { company: "{{show}}", pick: "two", show: true, amount: 0 };
  expect(copy.value.render({ answers, progress: evaluateProgress(definition, answers) })).toEqual(
    "{{show}} • Two • 0 • true",
  );
  const hidden = { ...answers, show: false };
  const progress = evaluateProgress(definition, hidden);
  expect(
    copy.value.render({
      answers: hidden,
      progress,
      format: (field, value) => (field.id === "total" ? "$" + String(value) : String(value)),
    }),
  ).toEqual("there • none • $0 • false");
  expect(copy.value.render({ answers: hidden, progress, allowedFields: ["show"] })).toEqual(
    "there • none •  • false",
  );
});
it.each([
  "{{secret}}",
  "{{proof}}",
  "{{people}}",
  "{{company.name}}",
  "{{company",
  "{{show}}".repeat(33),
])("refuses unavailable or malformed references", (template) => {
  expect(compileFormText(definition, template).ok).toBe(false);
});
it("localizes labels and copy without changing conditions, IDs or private metadata", () => {
  const messages = collectFormMessages(definition);
  expect(messages).toMatchObject({
    "fields.people.fields.name.label": "Name",
    "fields.pick.options.one.alt": "First",
    "steps.thanks.layout.0": "Thank you",
  });
  expect(Object.values(messages)).not.toContain("Private");
  const translated = localizeForm(definition, {
    "fields.pick.options.one.label": "Uno",
    "outcomes.done.label": "Fin",
    "steps.thanks.layout.0": "Gracias",
  });
  if (!translated.ok) throw new Error();
  const answers = { show: false, pick: "one", amount: 3 };
  expect(compileFormText(translated.value, [{ field: "amount" }]).ok).toBe(true);
  const progress = evaluateProgress(translated.value, answers);
  expect(progress).toEqual(evaluateProgress(definition, answers));
  const text = compileFormText(translated.value, "{{pick}}");
  expect(text.ok && text.value.render({ answers, progress })).toBe("Uno");
  expect(collectFormMessages(definition)).toEqual(messages);
  expect(localizeForm(definition, { "fields.pick.options.one.id": "changed" }).ok).toBe(false);
  expect(localizeForm(definition, { "fields.company.label": " " }).ok).toBe(false);
});

it("type-checks structured references and preserves literal parts and fallbacks", () => {
  const copy = compileFormText(definition, [
    "For ",
    { field: "company", fallback: "{{secret}}" },
    " the amount is ",
    { field: "total" },
  ]);
  if (!copy.ok) throw new Error();
  const answers = { amount: 5 };
  expect(copy.value.render({ answers, progress: evaluateProgress(definition, answers) })).toBe(
    "For {{secret}} the amount is 5",
  );
  // @ts-expect-error a context field cannot be recalled
  expect(compileFormText(definition, [{ field: "secret" }]).ok).toBe(false);
  // @ts-expect-error file references cannot be recalled
  expect(compileFormText(definition, [{ field: "proof" }]).ok).toBe(false);
});
