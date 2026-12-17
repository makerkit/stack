import {
  isFieldId,
  isRecord,
  isRepeatItemId,
  MAX_FIELDS,
  MAX_REPEAT_DEPTH,
  MAX_REPEAT_ITEMS,
  parseRepeatItems,
} from "@makerkit/forms-core";
import type { AnswerValue, FlowField, RepeatItem, SpendAnswerBudget } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import type { RepeatItemChange } from "./types.ts";

const MAX_ITEM_CHANGES = 50;

function hasOnly(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(input).every((key) => keys.includes(key));
}

function readItem(path: readonly string[], item: unknown, spend: SpendAnswerBudget): RepeatItem {
  const result = parseRepeatItems([item], path, spend);
  if (!result.ok) throw new FormsError("INVALID_ANSWERS", "Invalid repeated item.", result.issues);

  const [first] = result.value;
  if (!first) throw new Error("Expected one validated repeated item.");
  return first;
}

function parseItemClear(input: unknown, item: RepeatItem): readonly string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_FIELDS) {
    throw new FormsError("INVALID_REQUEST", "Invalid clear list for a repeated item.");
  }

  const fields = new Set<string>();
  for (const id of input as unknown[]) {
    if (!isFieldId(id) || fields.has(id) || Object.hasOwn(item.values, id)) {
      throw new FormsError("INVALID_REQUEST", "Invalid clear list for a repeated item.");
    }
    fields.add(id);
  }
  return [...fields].sort();
}

interface ChangeBudget {
  readonly spend: SpendAnswerBudget;
  remaining: number;
}

export function assertDistinctGroupEdits(
  items: readonly RepeatItemChange[],
  set: Readonly<Record<string, AnswerValue>>,
  clear: readonly string[],
): void {
  for (const change of items) {
    if (Object.hasOwn(set, change.group) || clear.includes(change.group)) {
      throw new FormsError(
        "INVALID_REQUEST",
        "Choose a group replacement or item edits for a given group.",
      );
    }
  }
}

function parseChange(
  input: unknown,
  budget: ChangeBudget,
  parentPath: readonly string[],
): RepeatItemChange {
  if (!isRecord(input) || !isFieldId(input.group)) {
    throw new FormsError("INVALID_REQUEST", "Expected an item change with a group ID.");
  }
  const { group, itemId } = input;
  const path = [...parentPath, group];

  if (input.op === "append" && hasOnly(input, ["op", "group", "item"])) {
    return { op: "append", group, item: readItem(path, input.item, budget.spend) };
  }
  if (
    input.op === "remove" &&
    hasOnly(input, ["op", "group", "itemId"]) &&
    isRepeatItemId(itemId)
  ) {
    return { op: "remove", group, itemId };
  }
  if (
    input.op === "update" &&
    hasOnly(input, ["op", "group", "itemId", "set", "clear", "items"]) &&
    isRepeatItemId(itemId)
  ) {
    const item = readItem(
      path,
      { id: itemId, values: input.set === undefined ? {} : input.set },
      budget.spend,
    );
    const clear = parseItemClear(input.clear, item);
    const items = parseChanges(input.items, budget, [...path, itemId]);
    assertDistinctGroupEdits(items, item.values, clear);

    // Preserve existing receipt fingerprints when there are no nested edits.
    return {
      op: "update",
      group,
      itemId,
      set: item.values,
      clear,
      ...(items.length > 0 && { items }),
    };
  }
  if (input.op === "reorder" && hasOnly(input, ["op", "group", "itemIds"])) {
    const ids = input.itemIds;
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_REPEAT_ITEMS ||
      ![...ids].every(isRepeatItemId) ||
      new Set(ids).size !== ids.length
    ) {
      throw new FormsError("INVALID_REQUEST", "Expected unique item IDs for reordering.");
    }
    return { op: "reorder", group, itemIds: [...ids] };
  }

  throw new FormsError("INVALID_REQUEST", "Invalid repeated item change.");
}

function parseChanges(
  input: unknown,
  budget: ChangeBudget,
  parentPath: readonly string[],
): readonly RepeatItemChange[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > budget.remaining) {
    throw new FormsError("INVALID_REQUEST", "Expected a bounded list of repeated item changes.");
  }
  if (input.length > 0 && parentPath.length / 2 >= MAX_REPEAT_DEPTH) {
    throw new FormsError("INVALID_REQUEST", "Repeated item changes are nested too deeply.");
  }

  budget.remaining -= input.length;
  const changes: RepeatItemChange[] = [];
  for (const raw of input as unknown[]) {
    changes.push(parseChange(raw, budget, parentPath));
  }
  return changes;
}

export function parseItemChanges(
  input: unknown,
  spend: SpendAnswerBudget,
): readonly RepeatItemChange[] {
  return parseChanges(input, { spend, remaining: MAX_ITEM_CHANGES }, []);
}

function fail(
  code: "read_only" | "invalid" | "duplicate" | "unknown_field",
  path: readonly string[],
): never {
  throw new FormsError("INVALID_ANSWERS", "Cannot apply the repeated item change.", [
    { code, path },
  ]);
}

function reorderItems(
  items: readonly RepeatItem[],
  itemIds: readonly string[],
  path: readonly string[],
): RepeatItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (itemIds.length !== byId.size) fail("invalid", path);

  const reordered: RepeatItem[] = [];
  for (const id of itemIds) {
    const item = byId.get(id);
    if (!item) fail("invalid", [...path, id]);
    reordered.push(item);
  }
  return reordered;
}

export function applyItemChanges(
  answers: Record<string, AnswerValue>,
  fields: ReadonlyMap<string, FlowField>,
  changes: readonly RepeatItemChange[],
  parentPath: readonly string[] = [],
): void {
  for (const change of changes) {
    const path = [...parentPath, change.group];
    const field = fields.get(change.group);
    if (field?.type !== "repeat") fail("unknown_field", path);

    const previous = answers[change.group];
    if (previous !== undefined && !Array.isArray(previous)) fail("invalid", path);
    const items: RepeatItem[] =
      previous === undefined ? [] : [...(previous as readonly RepeatItem[])];

    if (change.op === "reorder") {
      answers[change.group] = reorderItems(items, change.itemIds, path);
      continue;
    }
    if (change.op === "append") {
      if (items.some((item) => item.id === change.item.id)) {
        fail("duplicate", [...path, change.item.id]);
      }
      items.push(change.item);
      answers[change.group] = items;
      continue;
    }

    const index = items.findIndex((item) => item.id === change.itemId);
    const item = items[index];
    const itemPath = [...path, change.itemId];
    if (!item) fail("invalid", itemPath);

    if (change.op === "remove") {
      items.splice(index, 1);
    } else {
      items[index] = updateItem(item, field.fields, change, itemPath);
    }
    answers[change.group] = items;
  }
}

function updateItem(
  item: RepeatItem,
  fields: readonly FlowField[],
  change: Extract<RepeatItemChange, { op: "update" }>,
  path: readonly string[],
): RepeatItem {
  const values = { ...item.values, ...change.set };
  const byId = new Map(fields.map((field) => [field.id, field]));
  for (const id of change.clear ?? []) {
    const field = byId.get(id);
    if (!field) fail("unknown_field", [...path, id]);
    if (field.type === "calculated" || field.type === "calculated_decimal")
      fail("read_only", [...path, id]);
    delete values[id];
  }

  if (change.items) applyItemChanges(values, byId, change.items, path);
  return { id: item.id, values };
}
