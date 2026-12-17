import { parseLookupIds } from "@makerkit/forms-core";
import type { AnswerValue, Definition, FlowField, MultiLookupField } from "@makerkit/forms";

export function lookupSelectionFields(
  definition: Definition,
): ReadonlyMap<string, MultiLookupField> {
  const byPath = new Map<string, MultiLookupField>();

  function visit(fields: readonly FlowField[], parent: readonly string[]): void {
    for (const field of fields) {
      if (field.type === "multi_lookup") {
        byPath.set(JSON.stringify([...parent, field.id]), { ...field });
      }
      if (field.type === "repeat") visit(field.fields, [...parent, field.id]);
    }
  }

  if (definition.formatVersion === 1) {
    visit(definition.fields, []);
  } else {
    for (const step of definition.steps) visit(step.fields, []);
  }
  return byPath;
}

export function lookupFieldAt(
  path: readonly string[],
  fields: ReadonlyMap<string, MultiLookupField>,
): MultiLookupField | undefined {
  const authoredIds = path.filter((_id, index) => index % 2 === 0);
  return fields.get(JSON.stringify(authoredIds));
}

type MergedSelection =
  | { readonly kind: "merged"; readonly value: readonly string[] }
  | {
      readonly kind: "selection_limit";
      readonly base: readonly string[] | undefined;
      readonly local: readonly string[];
      readonly server: readonly string[];
    };

export function mergeLookupSelection(
  base: AnswerValue | undefined,
  local: AnswerValue | undefined,
  server: AnswerValue | undefined,
  field: MultiLookupField,
): MergedSelection | undefined {
  // Clearing the entire answer overlaps an edit to that answer.
  const edited = parseLookupIds(local);
  const saved = parseLookupIds(server);
  const before = base === undefined ? [] : parseLookupIds(base);
  if (!edited || !saved || !before) return undefined;

  const baseIds = new Set(before);
  const merged = new Set(saved);
  for (const id of edited) {
    if (!baseIds.has(id)) merged.add(id);
  }
  const editedIds = new Set(edited);
  for (const id of before) {
    if (!editedIds.has(id)) merged.delete(id);
  }

  const normalized = parseLookupIds([...merged]);
  if (
    !normalized ||
    (field.maxSelections !== undefined && normalized.length > field.maxSelections)
  ) {
    return {
      kind: "selection_limit",
      base: base === undefined ? undefined : before,
      local: edited,
      server: saved,
    };
  }
  return { kind: "merged", value: normalized };
}
