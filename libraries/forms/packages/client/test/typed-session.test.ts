import { defineForm } from "@makerkit/forms-core";
import { expect, it, vi } from "vite-plus/test";
import { createFormSession } from "../src/index.ts";
import type { SubmitResult } from "../src/index.ts";

const contact = defineForm({
  formatVersion: 1,
  fields: [
    { id: "name", label: "Name", type: "text", required: true },
    { id: "age", label: "Age", type: "number" },
    {
      id: "plan",
      label: "Plan",
      type: "choice",
      options: [
        { id: "free", label: "Free" },
        { id: "pro", label: "Pro" },
      ],
    },
  ],
});

const ref = { id: "form", revisionId: "revision" };

it("types setAnswer by the session's code-authored definition", () => {
  const submit = vi.fn<() => Promise<SubmitResult>>().mockResolvedValue({
    kind: "committed",
    receipt: { submission: { id: "response", version: 1 }, status: "draft", replayed: false },
  });
  const session = createFormSession({
    initial: { form: ref },
    transport: { submit },
    publication: { ref, definition: contact },
  });

  session.setAnswer("name", "Ada");
  session.setAnswer("age", 36);
  session.setAnswer("plan", "pro");
  session.clearAnswer("age");

  // @ts-expect-error "not_a_field" is not a field of the definition.
  session.setAnswer("not_a_field", 42);
  // @ts-expect-error A number field takes a number.
  session.setAnswer("age", "36");
  // @ts-expect-error "enterprise" is not an option of the choice field.
  session.setAnswer("plan", "enterprise");

  // The runtime still accepts whatever the caller forced through; the server validates.
  expect(session.getSnapshot().answers).toEqual({
    name: "Ada",
    plan: "enterprise",
    not_a_field: 42,
    age: "36",
  });
});

it("accepts any field ID when the definition is only known at runtime", () => {
  const session = createFormSession({
    initial: { form: ref },
    transport: { submit: vi.fn() },
  });

  session.setAnswer("anything", "value");
});
