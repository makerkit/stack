import { describe, expect, it } from "vite-plus/test";
import { validateAnswers, validateDefinition } from "../src/index.ts";

describe("flat definitions", () => {
  it("rejects duplicate IDs and unrecognized definition properties", () => {
    const field = { id: "name", label: "Name", type: "text" };
    expect(validateDefinition({ formatVersion: 1, fields: [field, field] })).toMatchObject({
      ok: false,
      issues: [{ code: "duplicate", path: ["fields", "1", "id"] }],
    });
    expect(
      validateDefinition({ formatVersion: 1, fields: [{ ...field, branches: [] }] }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("distinguishes missing required fields from false and zero", () => {
    const definition = {
      formatVersion: 1,
      fields: [
        { id: "count", label: "Count", type: "number", required: true },
        { id: "confirmed", label: "Confirmed", type: "boolean", required: true },
      ],
    } as const;
    expect(validateAnswers(definition, {}, false)).toEqual({ ok: true, value: {} });
    expect(validateAnswers(definition, {}, true)).toMatchObject({ ok: false });
    expect(validateAnswers(definition, { count: 0, confirmed: false }, true)).toEqual({
      ok: true,
      value: { count: 0, confirmed: false },
    });
  });
});
