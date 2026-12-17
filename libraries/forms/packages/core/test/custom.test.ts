import { expect, it } from "vite-plus/test";
import {
  createCustomFields,
  CustomFieldConfigurationError,
  evaluateProgress,
  parseCustomAnswer,
  validateAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { CustomFieldExtension, FlowDefinition } from "../src/index.ts";

const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "contact",
      fields: [
        {
          type: "custom",
          id: "address",
          label: "Address",
          extension: "address",
          version: 1,
          required: true,
          config: "TW",
        },
      ],
    },
  ],
};

const address: CustomFieldExtension = {
  id: "address",
  version: 1,
  validateConfig(config) {
    return config === "TW";
  },
  normalize({ value }) {
    if (typeof value !== "string" || !value.trim()) return { ok: false };
    return { ok: true, value: value.trim() };
  },
};

it("requires the exact extension version to validate a definition or accept answers", () => {
  const unavailable = createCustomFields([{ ...address, version: 2 }]);
  const issue = { code: "unsupported_extension", path: ["steps", "contact", "fields", "address"] };
  expect(validateDefinition(definition).ok).toBe(true);
  expect(validateDefinition(definition, unavailable)).toEqual({ ok: false, issues: [issue] });
  expect(validateAnswers(definition, {}, false, unavailable)).toEqual({
    ok: false,
    issues: [issue],
  });
  expect(() => createCustomFields([address, address])).toThrow(TypeError);
});

it("normalizes custom answers and keeps required checks in finalization", () => {
  const registry = createCustomFields([address]);
  expect(validateDefinition(definition, registry).ok).toBe(true);
  expect(validateAnswers(definition, {}, false, registry)).toEqual({ ok: true, value: {} });
  expect(validateAnswers(definition, {}, true, registry)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["address"] }],
  });
  expect(
    validateAnswers(definition, { address: { type: "custom", value: " Taipei " } }, true, registry),
  ).toEqual({
    ok: true,
    value: { address: { type: "custom", value: "Taipei" } },
  });
});

it("bounds JSON inputs and suppresses exceptions containing answer data", () => {
  expect(
    parseCustomAnswer({ type: "custom", value: Array.from({ length: 256 }, () => null) }),
  ).toBeNull();
  expect(parseCustomAnswer({ type: "custom", value: "x".repeat(16_385) })).toBeNull();
  expect(parseCustomAnswer({ type: "custom", value: [NaN] })).toBeNull();

  const registry = createCustomFields([
    {
      ...address,
      normalize() {
        throw new Error("Private answer");
      },
    },
  ]);
  expect(
    validateAnswers(definition, { address: { type: "custom", value: " Taipei " } }, true, registry),
  ).toEqual({
    ok: false,
    issues: [{ code: "extension_failed", path: ["address"] }],
  });
});

it("captures an immutable registration independent of the caller's descriptor", () => {
  const descriptor = { ...address };
  const registry = createCustomFields([descriptor]);
  descriptor.version = 2;
  descriptor.validateConfig = () => false;
  descriptor.normalize = () => ({ ok: false });

  const pinned = registry.get("address", 1);
  expect(pinned).toMatchObject({ id: "address", version: 1 });
  if (!pinned) throw new Error("Expected the registered extension.");
  expect(Object.isFrozen(pinned)).toBe(true);
  expect(Reflect.set(pinned, "version", 3)).toBe(false);
  expect(registry.get("address", 2)).toBeUndefined();
  expect(validateDefinition(definition, registry).ok).toBe(true);
  expect(
    validateAnswers(definition, { address: { type: "custom", value: " Taipei " } }, true, registry),
  ).toEqual({
    ok: true,
    value: { address: { type: "custom", value: "Taipei" } },
  });
});

it("reports unsupported custom extensions before evaluating progress", () => {
  const step = definition.steps[0];
  const field = step?.fields[0];
  if (!step || field?.type !== "custom") throw new Error("Invalid test fixture.");

  for (const required of [true, false]) {
    const form = { ...definition, steps: [{ ...step, fields: [{ ...field, required }] }] };
    expect(() => evaluateProgress(form, {})).toThrow(CustomFieldConfigurationError);
    const registry = createCustomFields([address]);
    expect(evaluateProgress(form, {}, registry).complete).toBe(!required);
  }
});
