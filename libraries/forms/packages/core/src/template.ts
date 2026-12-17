import { validateDefinition } from "./definition.ts";
import type { Definition } from "./definition.ts";
import type { CustomFields } from "./custom.ts";
import { hasOnly, invalidAt, isRecord } from "./fields.ts";
import type { Checked } from "./fields.ts";

/** An author-only document. Includes scoring rules and context declarations, never submissions. */
export interface FormTemplate {
  readonly templateVersion: 1;
  readonly definition: Definition;
}

export function exportFormTemplate(
  definition: Definition,
  customFields?: CustomFields,
): Checked<FormTemplate> {
  const parsed = validateDefinition(definition, customFields);
  if (!parsed.ok) return parsed;
  return { ok: true, value: { templateVersion: 1, definition: structuredClone(parsed.value) } };
}

export function importFormTemplate(
  input: unknown,
  customFields?: CustomFields,
): Checked<Definition> {
  if (!isRecord(input) || !hasOnly(input, ["templateVersion", "definition"])) return invalidAt([]);
  if (input.templateVersion !== 1) return invalidAt(["templateVersion"]);
  const parsed = validateDefinition(input.definition, customFields);
  if (!parsed.ok)
    return {
      ok: false,
      issues: parsed.issues.map((issue) => ({ ...issue, path: ["definition", ...issue.path] })),
    };
  return { ok: true, value: structuredClone(parsed.value) };
}
