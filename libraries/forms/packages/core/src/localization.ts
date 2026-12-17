import { validateDefinition } from "./definition.ts";
import type { Definition, FlowField } from "./definition.ts";
import { invalidAt, isRecord } from "./fields.ts";
import type { Checked } from "./fields.ts";
import type { CustomFields } from "./custom.ts";

export type FormMessages = Readonly<Record<string, string>>;

type Translate = (key: string, source: string) => string;

// Only respondent-facing copy is visited. Never descend into formula literals,
// context, score rules or arbitrary extension configuration.
function mapMessages(definition: Definition, text: Translate): Definition {
  function fields(input: readonly FlowField[], parent: string): readonly FlowField[] {
    return input.map((field) => {
      const key = parent + "." + field.id;
      const label = text(key + ".label", field.label);
      if (field.type === "repeat")
        return { ...field, label, fields: fields(field.fields, key + ".fields") };
      if (field.type === "choice" || field.type === "multi_choice") {
        return {
          ...field,
          label,
          options: field.options.map((option) => {
            const path = key + ".options." + option.id;
            const image = option.image;
            return {
              ...option,
              label: text(path + ".label", option.label),
              ...(image && { image: { ...image, alt: text(path + ".alt", image.alt) } }),
            };
          }),
        };
      }
      if (
        field.type === "custom" &&
        field.version === 1 &&
        (field.extension === "ranking" || field.extension === "matrix") &&
        isRecord(field.config)
      ) {
        const config = { ...field.config };
        for (const axis of field.extension === "ranking" ? ["options"] : ["rows", "columns"]) {
          const items = config[axis];
          if (!Array.isArray(items)) continue;
          config[axis] = items.map((item) => {
            if (!isRecord(item) || typeof item.id !== "string" || typeof item.label !== "string")
              return item;
            return {
              ...item,
              label: text(key + "." + axis + "." + item.id + ".label", item.label),
            };
          });
        }
        return { ...field, label, config };
      }
      return { ...field, label };
    });
  }
  if (definition.formatVersion === 1) {
    // A flat definition contains only base fields. The traversal preserves every type.
    return {
      ...definition,
      fields: fields(definition.fields, "fields") as typeof definition.fields,
    };
  }
  return {
    ...definition,
    steps: definition.steps.map((step) => ({
      ...step,
      fields: fields(step.fields, "fields"),
      ...(step.layout && {
        layout: step.layout.map((node, index) =>
          node.type === "field"
            ? node
            : { ...node, text: text("steps." + step.id + ".layout." + index, node.text) },
        ),
      }),
    })),
    ...(definition.outcomes && {
      outcomes: definition.outcomes.map((outcome) => ({
        ...outcome,
        label: text("outcomes." + outcome.id + ".label", outcome.label),
      })),
    }),
  };
}

/** Keys are scoped to a publication. Missing translations fall back to authored text. */
export function collectFormMessages(definition: Definition): FormMessages {
  const messages: Record<string, string> = {};
  mapMessages(definition, (key, source) => {
    messages[key] = source;
    return source;
  });
  return Object.freeze(messages);
}

export function localizeForm(
  definition: Definition,
  messages: FormMessages,
  customFields?: CustomFields,
): Checked<Definition> {
  if (!isRecord(messages)) return invalidAt([]);
  const remaining = new Set(Object.keys(messages));
  const localized = mapMessages(definition, (key, source) => {
    if (!remaining.has(key)) return source;
    const replacement = messages[key];
    if (typeof replacement !== "string") return source;
    remaining.delete(key);
    return replacement;
  });
  if (remaining.size) return invalidAt(["messages"]);
  return validateDefinition(localized, customFields);
}
