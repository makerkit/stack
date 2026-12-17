import { expect, it } from "vite-plus/test";
import { exportFormTemplate, importFormTemplate } from "../src/index.ts";
it("isolates portable authoring documents and refuses extra host bindings or unsupported versions", () => {
  const definition = {
    formatVersion: 1 as const,
    fields: [{ id: "subject", type: "text" as const, label: "Title" }],
  };
  const result = exportFormTemplate(definition);
  if (!result.ok) throw new Error();
  definition.fields[0]!.label = "Edited";
  const document: unknown = JSON.parse(JSON.stringify(result.value));
  expect(importFormTemplate(document)).toMatchObject({
    ok: true,
    value: { fields: [{ label: "Title" }] },
  });
  expect(importFormTemplate({ ...result.value, policy: { id: "custom", version: 1 } }).ok).toBe(
    false,
  );
  expect(importFormTemplate({ ...result.value, templateVersion: 2 }).ok).toBe(false);
});
