import type { CustomFields, JsonValue } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition, FlowField } from "./definition.ts";
import type { Checked } from "./fields.ts";
import { surveyValueSchema } from "./questions.ts";
import { listFields } from "./flow.ts";

export type AnswerSchema = Readonly<Record<string, JsonValue>>;

function property(field: FlowField): AnswerSchema | undefined {
  switch (field.type) {
    case "calculated":
    case "calculated_decimal":
      return undefined;
    case "repeat":
      return {
        type: "array",
        maxItems: field.maxItems,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "values"],
          properties: {
            id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" },
            values: objectSchema(field.fields),
          },
        },
      };
    case "custom": {
      const type = field.projection === "text" ? "string" : field.projection;
      return {
        type: "object",
        additionalProperties: false,
        required: ["type", "value"],
        properties: {
          type: { const: "custom" },
          value: type ? { type } : (surveyValueSchema(field) ?? {}),
        },
        "x-forms-extension": field.extension,
        "x-forms-version": field.version,
      };
    }
    case "choice":
      return { type: "string", enum: field.options.map((option) => option.id) };
    case "multi_choice":
      return {
        type: "array",
        uniqueItems: true,
        maxItems: field.maxSelections ?? field.options.length,
        items: { type: "string", enum: field.options.map((option) => option.id) },
      };
    case "multi_lookup":
      return {
        type: "array",
        uniqueItems: true,
        items: { type: "string" },
        ...(field.maxSelections !== undefined && { maxItems: field.maxSelections }),
      };
    case "attachment":
      return {
        type: "array",
        uniqueItems: true,
        maxItems: field.maxFiles,
        items: { type: "string", pattern: "^file_" },
      };
    case "number": {
      const { min, max, integer } = field.constraints ?? {};
      return {
        type: integer ? "integer" : "number",
        ...(min !== undefined && { minimum: min }),
        ...(max !== undefined && { maximum: max }),
      };
    }
    case "rating":
      return { type: "integer", minimum: 1, maximum: field.max };
    case "boolean":
      return { type: "boolean" };
    case "text":
      // The evaluator uses UTF-16 units. JSON Schema length counts Unicode code points.
      return {
        type: "string",
        ...(field.constraints && { "x-forms-utf16": { ...field.constraints } }),
      };
    case "decimal":
      return { type: "string", "x-forms-precision": field.precision, "x-forms-scale": field.scale };
    default:
      return { type: "string", "x-forms-format": field.type };
  }
}

function objectSchema(fields: readonly FlowField[]): AnswerSchema {
  const properties: Record<string, JsonValue> = {};
  for (const field of fields) {
    const schema = property(field);
    if (schema) properties[field.id] = schema;
  }
  return { type: "object", additionalProperties: false, properties };
}

/** JSON Schema for writable draft shapes. Final requiredness and active routes need the evaluator. */
export function exportAnswerSchema(
  definition: Definition,
  customFields?: CustomFields,
): Checked<AnswerSchema> {
  const parsed = validateDefinition(definition, customFields);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    value: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...objectSchema(listFields(parsed.value)),
    },
  };
}
