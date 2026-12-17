import { expect, it } from "vite-plus/test";
import { validateCheckpointAnswers, validateDefinition } from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const form: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "start",
      fields: [
        { id: "skip", type: "boolean", label: "Skip details", required: true },
        { id: "name", type: "text", label: "Name", required: true },
      ],
      branches: [{ when: { field: "skip", equals: true }, to: "finish" }],
    },
    {
      id: "contact",
      checkpoint: true,
      fields: [{ id: "email", type: "email", label: "Email", required: true }],
    },
    {
      id: "finish",
      fields: [{ id: "details", type: "text", label: "Details", required: true }],
    },
  ],
};

it("captures only the completed active prefix, irrespective of later requirements", () => {
  const parsed = validateDefinition(form);
  if (!parsed.ok) throw new Error("Expected a publishable checkpoint.");

  const answers = { skip: false, name: "Alex", email: "alex@example.com", details: "Later answer" };
  expect(validateCheckpointAnswers(parsed.value, "contact", answers)).toEqual({
    ok: true,
    value: {
      draftAnswers: answers,
      checkpoint: {
        answers: { skip: false, name: "Alex", email: "alex@example.com" },
        stepIds: ["start", "contact"],
      },
    },
  });
  expect(
    validateCheckpointAnswers(parsed.value, "contact", {
      skip: false,
      name: "Alex",
      email: "alex@example.com",
    }).ok,
  ).toBe(true);
});

it("requires a declared reachable checkpoint and all required answers in its prefix", () => {
  const answers = { skip: false, email: "alex@example.com" };
  expect(validateCheckpointAnswers(form, "contact", answers)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["name"] }],
  });
  expect(validateCheckpointAnswers(form, "contact", { ...answers, skip: true })).toEqual({
    ok: false,
    issues: [{ code: "checkpoint_unavailable", path: ["steps", "contact"] }],
  });
  expect(validateCheckpointAnswers(form, "finish", answers)).toEqual({
    ok: false,
    issues: [{ code: "checkpoint_unavailable", path: ["steps", "finish"] }],
  });
});
