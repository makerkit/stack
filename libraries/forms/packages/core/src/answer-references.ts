import type { Definition, FlowField } from "./definition.ts";
import { isLookupId, isRecord, parseAttachmentIds, parseLookupIds } from "./fields.ts";
import type { Answers, LookupSource } from "./fields.ts";
import { listFields } from "./flow.ts";

export interface AttachmentReference {
  readonly path: readonly string[];
  readonly fileIds: readonly string[];
}

export interface LookupReference {
  readonly path: readonly string[];
  readonly source: LookupSource;
  readonly selectedId: string;
  readonly parameters?: Readonly<Record<string, string>>;
}

function visitAnswers(
  fields: readonly FlowField[],
  values: Readonly<Record<string, unknown>>,
  path: readonly string[],
  visit: (
    field: FlowField,
    value: unknown,
    path: readonly string[],
    siblings: Readonly<Record<string, unknown>>,
  ) => void,
): void {
  for (const field of fields) {
    if (!Object.hasOwn(values, field.id)) continue;

    const value = values[field.id];
    const fieldPath = [...path, field.id];
    if (field.type !== "repeat") {
      visit(field, value, fieldPath, values);
      continue;
    }
    if (!Array.isArray(value)) continue;

    for (const item of value as readonly unknown[]) {
      if (!isRecord(item) || typeof item.id !== "string" || !isRecord(item.values)) continue;
      visitAnswers(field.fields, item.values, [...fieldPath, item.id], visit);
    }
  }
}

/** Extract references from an active finalization or checkpoint answer snapshot. */
export function listAttachmentReferences(
  definition: Definition,
  answers: Answers,
): readonly AttachmentReference[] {
  const references: AttachmentReference[] = [];
  visitAnswers(listFields(definition), answers, [], (field, value, path) => {
    if (field.type !== "attachment") return;

    const fileIds = parseAttachmentIds(value);
    if (fileIds?.length) references.push({ path, fileIds });
  });
  return references;
}

export function lookupParameters(
  field: Extract<FlowField, { type: "lookup" | "multi_lookup" }>,
  values: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> | null {
  const parameters: Record<string, string> = {};
  for (const binding of field.bindings ?? []) {
    const value = values[binding.field];
    if (!Object.hasOwn(values, binding.field) || !isLookupId(value)) return null;
    parameters[binding.parameter] = value;
  }
  return parameters;
}

/** Extract selected record IDs from an active finalization or checkpoint answer snapshot. */
export function listLookupReferences(
  definition: Definition,
  answers: Answers,
): readonly LookupReference[] {
  const references: LookupReference[] = [];
  visitAnswers(listFields(definition), answers, [], (field, value, path, siblings) => {
    if (field.type !== "lookup" && field.type !== "multi_lookup") return;
    const parameters = lookupParameters(field, siblings);
    if (!parameters) return;
    const input = { path, source: { ...field.source }, ...(field.bindings && { parameters }) };
    if (field.type === "lookup") {
      if (isLookupId(value)) references.push({ ...input, selectedId: value });
      return;
    }
    for (const selectedId of parseLookupIds(value) ?? []) references.push({ ...input, selectedId });
  });
  return references;
}
