import { parseRepeatEdits, parseRepeatItems } from "@makerkit/forms-core";
import type { Answers, AnswerValue, MultiLookupField, RepeatItem } from "@makerkit/forms";
import { lookupFieldAt, mergeLookupSelection } from "./lookup-merge.ts";
import { mergeRepeatOrder } from "./repeat-order.ts";

export type RebaseChoice = "keep-local" | "take-server";

export interface DraftFieldConflict {
  readonly fieldId: string;
  readonly base: AnswerValue | undefined;
  readonly local: AnswerValue | undefined;
  readonly server: AnswerValue | undefined;
}

type Conflict<Kind, Value> = {
  readonly kind: Kind;
  /** Alternating field and stable row IDs, starting with a top-level field. */
  readonly path: readonly string[];
  readonly base: Value;
  readonly local: Value;
  readonly server: Value;
};

export type DraftConflict =
  | Conflict<"answer", AnswerValue | undefined>
  | Conflict<"row", RepeatItem | undefined>
  | Conflict<"order", readonly string[]>
  | Conflict<"selection_limit", readonly string[] | undefined>
  | Conflict<"limit", readonly RepeatItem[]>;

export interface DraftConflictResolution {
  readonly kind: DraftConflict["kind"];
  readonly path: DraftConflict["path"];
  readonly choice: RebaseChoice;
}

export type DraftRebaseResolutions =
  | Readonly<Record<string, RebaseChoice>>
  | readonly DraftConflictResolution[];

export type DraftChanges = Map<string, AnswerValue | undefined>;

export type DraftRebaseConflict = {
  readonly kind: "conflict";
  readonly fields: readonly DraftFieldConflict[];
  readonly conflicts: readonly DraftConflict[];
};

type MergeResult =
  | DraftRebaseConflict
  | { readonly kind: "rebased"; readonly answers: Answers; readonly changes: DraftChanges };

export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameValue(value, right[index]));
  }

  const leftEntries = Object.entries(left);
  if (leftEntries.length !== Object.keys(right).length) return false;

  const rightRecord = right as Readonly<Record<string, unknown>>;
  return leftEntries.every(
    ([key, value]) => Object.hasOwn(right, key) && sameValue(value, rightRecord[key]),
  );
}

function ownAnswer(answers: Answers, fieldId: string): AnswerValue | undefined {
  return Object.hasOwn(answers, fieldId) ? answers[fieldId] : undefined;
}

const overlap = Symbol("draft edits overlap");
type Merged<T> = T | undefined | typeof overlap;

function mergeValue<T>(
  base: T | undefined,
  local: T | undefined,
  server: T | undefined,
): Merged<T> {
  if (sameValue(local, server) || sameValue(base, local)) return server;
  if (sameValue(base, server)) return local;
  return overlap;
}

interface MergeScope {
  readonly conflicts: DraftConflict[];
  readonly pathChoices: ReadonlyMap<string, RebaseChoice>;
  readonly fieldChoices: Readonly<Record<string, RebaseChoice>>;
  readonly lookupFields: ReadonlyMap<string, MultiLookupField> | undefined;
  unresolved: number;
}

function conflictKey(conflict: Pick<DraftConflict, "path" | "kind">): string {
  return JSON.stringify([conflict.kind, ...conflict.path]);
}

function preferLocal(scope: MergeScope, conflict: DraftConflict): boolean {
  scope.conflicts.push(conflict);
  const field = conflict.path[0];
  const fallback =
    field !== undefined && Object.hasOwn(scope.fieldChoices, field)
      ? scope.fieldChoices[field]
      : undefined;
  const choice = scope.pathChoices.get(conflictKey(conflict)) ?? fallback;
  if (choice === "keep-local") return true;
  if (choice !== "take-server") scope.unresolved += 1;
  return false;
}

function mergeRow(
  base: RepeatItem | undefined,
  local: RepeatItem | undefined,
  server: RepeatItem | undefined,
  path: readonly string[],
  scope: MergeScope,
): RepeatItem | undefined {
  const merged = mergeValue(base, local, server);
  if (merged !== overlap) return merged;

  if (!base || !local || !server) {
    return preferLocal(scope, { kind: "row", path, base, local, server }) ? local : server;
  }

  const values = new Map(Object.entries(server.values));
  const keys = new Set([...Object.keys(base.values), ...Object.keys(local.values)]);
  for (const key of keys) {
    const answer = mergeAnswer(
      ownAnswer(base.values, key),
      ownAnswer(local.values, key),
      ownAnswer(server.values, key),
      [...path, key],
      scope,
    );
    if (answer === undefined) values.delete(key);
    else values.set(key, answer);
  }
  return Object.freeze({ id: server.id, values: Object.freeze(Object.fromEntries(values)) });
}

function chooseRepeatOrder(
  base: readonly RepeatItem[],
  local: readonly RepeatItem[],
  server: readonly RepeatItem[],
  rows: ReadonlyMap<string, RepeatItem>,
  path: readonly string[],
  scope: MergeScope,
): readonly string[] {
  const ids = [...rows.keys()];
  const order = mergeRepeatOrder(ids, base, local, server);
  if (order) return order;

  const localIds = local.map(({ id }) => id);
  const serverIds = server.map(({ id }) => id);
  const useLocal = preferLocal(scope, {
    kind: "order",
    path,
    base: base.map(({ id }) => id),
    local: localIds,
    server: serverIds,
  });
  const preferredIds = (useLocal ? localIds : serverIds).filter((id) => rows.has(id));
  return [...new Set([...preferredIds, ...ids])];
}

function mergeRepeat(
  base: readonly RepeatItem[],
  local: readonly RepeatItem[],
  server: readonly RepeatItem[],
  path: readonly string[],
  scope: MergeScope,
): readonly RepeatItem[] {
  const unresolvedBefore = scope.unresolved;
  const before = new Map(base.map((row) => [row.id, row]));
  const edited = new Map(local.map((row) => [row.id, row]));
  const saved = new Map(server.map((row) => [row.id, row]));
  const rows = new Map<string, RepeatItem>();
  for (const id of new Set([...saved.keys(), ...edited.keys()])) {
    const row = mergeRow(before.get(id), edited.get(id), saved.get(id), [...path, id], scope);
    if (row) rows.set(id, row);
  }

  // Membership and cell choices may change whether order or capacity is still in conflict.
  if (scope.unresolved !== unresolvedBefore) return server;
  const order = chooseRepeatOrder(base, local, server, rows, path, scope);
  if (scope.unresolved !== unresolvedBefore) return server;

  const result = Object.freeze(order.map((id) => rows.get(id)!));
  if (parseRepeatEdits(result, []).ok) return result;

  // Two valid drafts can exceed the shared repeat budget once combined.
  return preferLocal(scope, { kind: "limit", path, base, local, server }) ? local : server;
}

function mergeAnswer(
  base: AnswerValue | undefined,
  local: AnswerValue | undefined,
  server: AnswerValue | undefined,
  path: readonly string[],
  scope: MergeScope,
): AnswerValue | undefined {
  const merged = mergeValue(base, local, server);
  if (merged !== overlap) return merged;

  const field = scope.lookupFields && lookupFieldAt(path, scope.lookupFields);
  if (field) {
    const selection = mergeLookupSelection(base, local, server, field);
    if (selection?.kind === "merged") return selection.value;
    if (selection?.kind === "selection_limit") {
      return preferLocal(scope, { ...selection, path }) ? selection.local : selection.server;
    }
  }

  if (Array.isArray(local) && Array.isArray(server)) {
    const before = parseRepeatItems(base ?? [], []);
    const edited = parseRepeatEdits(local, []);
    const saved = parseRepeatItems(server, []);

    if (before.ok && edited.ok && saved.ok) {
      // The parser also normalizes selections. Merge the original draft values.
      return mergeRepeat(
        (base ?? []) as readonly RepeatItem[],
        local as readonly RepeatItem[],
        server as readonly RepeatItem[],
        path,
        scope,
      );
    }
  }
  return preferLocal(scope, { kind: "answer", path, base, local, server }) ? local : server;
}

function isPathResolutions(
  choices: DraftRebaseResolutions,
): choices is readonly DraftConflictResolution[] {
  return Array.isArray(choices);
}

function mergeScope(
  choices: DraftRebaseResolutions,
  lookupFields: ReadonlyMap<string, MultiLookupField> | undefined,
): MergeScope {
  const pathChoices = new Map<string, RebaseChoice>();
  let fieldChoices: Readonly<Record<string, RebaseChoice>> = {};
  if (isPathResolutions(choices)) {
    for (const entry of choices) pathChoices.set(conflictKey(entry), entry.choice);
  } else {
    fieldChoices = choices;
  }
  return { conflicts: [], pathChoices, fieldChoices, lookupFields, unresolved: 0 };
}

export function mergeDraft(
  base: Answers,
  local: DraftChanges,
  server: Answers,
  resolutions: DraftRebaseResolutions,
  lookupFields?: ReadonlyMap<string, MultiLookupField>,
): MergeResult {
  const scope = mergeScope(resolutions, lookupFields);
  const merged = new Map(Object.entries(server));
  const changes: DraftChanges = new Map();
  const fields: DraftFieldConflict[] = [];

  for (const [fieldId, value] of local) {
    const previous = ownAnswer(base, fieldId);
    const current = ownAnswer(server, fieldId);
    const conflictsBefore = scope.conflicts.length;
    const answer = mergeAnswer(previous, value, current, [fieldId], scope);
    if (scope.conflicts.length !== conflictsBefore) {
      fields.push({ fieldId, base: previous, local: value, server: current });
    }

    if (sameValue(answer, current)) continue;
    changes.set(fieldId, answer);
    if (answer === undefined) merged.delete(fieldId);
    else merged.set(fieldId, answer);
  }

  if (scope.unresolved > 0) return { kind: "conflict", fields, conflicts: scope.conflicts };
  return { kind: "rebased", answers: Object.freeze(Object.fromEntries(merged)), changes };
}
