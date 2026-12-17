import {
  isRecord,
  isLookupId,
  isFieldId,
  isWellFormedText,
  listLookupReferences,
  listFields,
} from "@makerkit/forms-core";
import type {
  Answers,
  ChoiceOption,
  Definition,
  FlowField,
  Issue,
  LookupSource,
  LookupReference,
  Progress,
} from "@makerkit/forms-core";
import type { FormsSession } from "./store.ts";
import { FormsError } from "./errors.ts";
import { notFound, unsupportedStoreFeature } from "./validation.ts";
type ParametersMap = Readonly<Record<string, string>>;
export interface LookupRow {
  readonly id: string;
  readonly label: string;
  readonly parameters?: ParametersMap;
}
export function invalid(): never {
  throw new FormsError("INVALID_REQUEST", "Check the lookup field, parameters and page.");
}

export function option(value: unknown): ChoiceOption {
  if (
    !isRecord(value) ||
    !isLookupId(value.id) ||
    typeof value.label !== "string" ||
    !value.label.trim() ||
    value.label.length > 200 ||
    !isWellFormedText(value.label)
  )
    invalid();
  return { id: value.id, label: value.label };
}

export function normalizeRows(input: unknown): readonly LookupRow[] {
  if (!Array.isArray(input) || input.length > 5000) invalid();
  const ids = new Set<string>();
  const rows: LookupRow[] = [];
  let keys: string | undefined;
  for (const raw of input as unknown[]) {
    const item = option(raw);
    if (
      !isRecord(raw) ||
      ids.has(item.id) ||
      Object.keys(raw).some((key) => !["id", "label", "parameters"].includes(key))
    )
      invalid();
    ids.add(item.id);
    const values = raw.parameters === undefined ? {} : raw.parameters;
    if (!isRecord(values) || Object.keys(values).length > 8) invalid();
    const parameters: Record<string, string> = {};
    const names = Object.keys(values).sort();
    for (const name of names) {
      const id = values[name];
      if (!isFieldId(name) || !isLookupId(id)) invalid();
      parameters[name] = id;
    }
    keys ??= names.join(".");
    if (keys !== names.join(".")) invalid();
    rows.push(names.length ? { ...item, parameters } : item);
  }
  return rows;
}

export function matches(row: LookupRow, parameters: ParametersMap) {
  const values = row.parameters ?? {};
  return (
    Object.keys(values).length === Object.keys(parameters).length &&
    Object.entries(parameters).every(([name, id]) => values[name] === id)
  );
}

export function active(progress: Progress, path: readonly string[]) {
  const step = progress.steps.find((step) => step.fieldIds.includes(path[0]!));
  if (!step) return false;
  if (path.length === 1) return true;
  return (
    step.repeatItems?.some(
      (item) =>
        item.path.length === path.length - 1 &&
        item.path.every((part, index) => part === path[index]) &&
        item.fieldIds.includes(path.at(-1)!),
    ) ?? false
  );
}

export async function snapshot<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  source: LookupSource,
) {
  if (!session.readLibraryRevision) unsupportedStoreFeature("The lookup library is unavailable.");
  const revision = await session.readLibraryRevision(tenantId, source.id, source.version);
  if (revision?.entry.kind !== "lookup") notFound();
  return revision.entry.rows;
}

export async function snapshotIssues<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  references: readonly LookupReference[],
): Promise<Issue[]> {
  const groups = new Map<string, LookupReference[]>();
  for (const ref of references) {
    if (!ref.source.snapshot) continue;
    const key = ref.source.id + ":" + ref.source.version;
    const group = groups.get(key);
    if (group) group.push(ref);
    else groups.set(key, [ref]);
  }

  // A selection may cover many repeat rows. Keep only one catalog in memory at a time.
  const issues = new Map<string, Issue>();
  for (const group of groups.values()) {
    const rows = await snapshot(session, tenantId, group[0]!.source);
    const index = new Map(rows.map((row) => [row.id, row]));
    for (const ref of group) {
      const row = index.get(ref.selectedId);
      if (!row || !matches(row, ref.parameters ?? {})) {
        issues.set(JSON.stringify(ref.path), { code: "invalid_lookup", path: ref.path });
      }
    }
  }
  return [...issues.values()];
}

export async function checkSnapshots<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  definition: Definition,
) {
  const sources = new Map<string, LookupSource>();
  const parameters = new Map<string, string>();
  function collect(fields: readonly FlowField[]) {
    for (const field of fields) {
      if (field.type === "repeat") collect(field.fields);
      if ((field.type !== "lookup" && field.type !== "multi_lookup") || !field.source.snapshot)
        continue;
      const key = field.source.id + ":" + field.source.version;
      const names = (field.bindings ?? [])
        .map((binding) => binding.parameter)
        .sort()
        .join(".");
      if (parameters.has(key) && parameters.get(key) !== names) invalid();
      parameters.set(key, names);
      sources.set(key, field.source);
    }
  }
  collect(listFields(definition));
  for (const [key, source] of sources) {
    const rows = await snapshot(session, tenantId, source);
    if (
      rows.length &&
      Object.keys(rows[0]!.parameters ?? {})
        .sort()
        .join(".") !== parameters.get(key)
    )
      invalid();
  }
}

export async function verifySnapshots<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  references: readonly LookupReference[],
) {
  const issues = await snapshotIssues(session, tenantId, references);
  if (issues.length)
    throw new FormsError("INVALID_ANSWERS", "Check the selected lookup values.", issues);
}

export async function progressWithSnapshots<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  definition: Definition,
  answers: Answers,
  progress: Progress,
): Promise<Progress> {
  const selections = listLookupReferences(definition, answers).filter(
    (ref) => ref.source.snapshot && active(progress, ref.path),
  );
  const issues = await snapshotIssues(session, tenantId, selections);
  if (!issues.length) return progress;
  const { outcomeId: _outcomeId, ...incomplete } = progress;
  return {
    ...incomplete,
    complete: false,
    issues: [...(progress.issues ?? []), ...issues],
    steps: progress.steps.map((step) => {
      const extra = issues.filter((issue) => step.fieldIds.includes(issue.path[0]!));
      return extra.length
        ? { ...step, complete: false, issues: [...(step.issues ?? []), ...extra] }
        : step;
    }),
  };
}
