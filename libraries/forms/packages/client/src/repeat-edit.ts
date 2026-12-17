import { parseRepeatEdits } from "@makerkit/forms-core";
import type { Answers, RepeatItem } from "@makerkit/forms";

export type RepeatEdit =
  | { readonly op: "append"; readonly item: RepeatItem }
  | {
      readonly op: "update";
      readonly itemId: string;
      readonly set?: Answers;
      readonly clear?: readonly string[];
    }
  | { readonly op: "remove"; readonly itemId: string }
  | { readonly op: "reorder"; readonly itemIds: readonly string[] };

function readRows(answers: Answers, groupId: string): readonly RepeatItem[] {
  if (!Object.hasOwn(answers, groupId)) return [];

  const result = parseRepeatEdits(answers[groupId], [groupId]);
  if (!result.ok) throw new RangeError("Expected a repeat group answer.");
  return result.value;
}

function reorderRows(rows: readonly RepeatItem[], itemIds: readonly string[]): RepeatItem[] {
  if (itemIds.length !== rows.length) throw new RangeError("Expected every repeat row ID.");

  const remaining = new Map(rows.map((row) => [row.id, row]));
  const reordered: RepeatItem[] = [];
  for (const id of itemIds) {
    const row = remaining.get(id);
    if (!row) throw new RangeError("Expected each repeat row ID exactly once.");
    remaining.delete(id);
    reordered.push(row);
  }
  return reordered;
}

function editRows(rows: readonly RepeatItem[], edit: RepeatEdit): readonly RepeatItem[] {
  if (edit.op === "append") return [...rows, edit.item];
  if (edit.op === "reorder") return reorderRows(rows, edit.itemIds);

  const index = rows.findIndex((row) => row.id === edit.itemId);
  const row = rows[index];
  if (!row) throw new RangeError("The repeat row does not exist.");

  const updated = [...rows];
  if (edit.op === "remove") {
    updated.splice(index, 1);
    return updated;
  }

  const values = { ...row.values, ...edit.set };
  for (const id of edit.clear ?? []) {
    if (edit.set && Object.hasOwn(edit.set, id)) {
      throw new RangeError("A repeat answer cannot be set and cleared in the same edit.");
    }
    delete values[id];
  }
  updated[index] = { id: row.id, values };
  return updated;
}

function editGroup(
  answers: Answers,
  groupId: string,
  ancestors: readonly string[],
  edit: RepeatEdit,
): readonly RepeatItem[] {
  const rows = readRows(answers, groupId);
  if (ancestors.length === 0) return editRows(rows, edit);

  const [itemId, childId, ...rest] = ancestors;
  if (!childId) throw new RangeError("Expected a nested repeat group ID.");

  const index = rows.findIndex((row) => row.id === itemId);
  const row = rows[index];
  if (!row) throw new RangeError("The parent repeat row does not exist.");

  const children = editGroup(row.values, childId, rest, edit);
  const updated = [...rows];
  updated[index] = { id: row.id, values: { ...row.values, [childId]: children } };
  return updated;
}

export function editRepeatAnswer(
  answers: Answers,
  groupPath: readonly [string, ...string[]],
  edit: RepeatEdit,
): readonly RepeatItem[] {
  const [root, ...ancestors] = groupPath;
  const hasInvalidId = [...groupPath].some((id) => typeof id !== "string" || id.length === 0);
  if (!root || ancestors.length % 2 !== 0 || hasInvalidId) {
    throw new RangeError("Expected alternating group and row IDs ending with a group ID.");
  }

  const rows = editGroup(answers, root, ancestors, edit);
  const result = parseRepeatEdits(rows, [root]);
  if (!result.ok) throw new RangeError("The repeat edit produced an invalid group answer.");
  return result.value;
}
