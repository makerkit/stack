import type { RepeatItem } from "@makerkit/forms";

function positions(rows: readonly RepeatItem[]): Map<string, number> {
  return new Map(rows.map(({ id }, index) => [id, index]));
}

function precedes(positions: ReadonlyMap<string, number>, left: string, right: string) {
  const first = positions.get(left);
  const second = positions.get(right);
  if (first === undefined || second === undefined) return undefined;
  return first < second;
}

/** Merge relative order so inserts and deletes cannot masquerade as reorder operations. */
export function mergeRepeatOrder(
  ids: readonly string[],
  base: readonly RepeatItem[],
  local: readonly RepeatItem[],
  server: readonly RepeatItem[],
): string[] | null {
  const baseOrder = positions(base);
  const localOrder = positions(local);
  const serverOrder = positions(server);
  const successors = new Map<string, string[]>();
  const incoming = new Map<string, number>();

  for (const id of ids) {
    successors.set(id, []);
    incoming.set(id, 0);
  }
  for (const [index, left] of ids.entries()) {
    for (const right of ids.slice(index + 1)) {
      const before = precedes(baseOrder, left, right);
      const edited = precedes(localOrder, left, right);
      const saved = precedes(serverOrder, left, right);
      let leftFirst = edited ?? saved;
      if (edited !== undefined && saved !== undefined && edited !== saved) {
        if (before === undefined) return null;
        leftFirst = edited === before ? saved : edited;
      }
      if (leftFirst === undefined) continue;

      const first = leftFirst ? left : right;
      const second = leftFirst ? right : left;
      successors.get(first)!.push(second);
      incoming.set(second, incoming.get(second)! + 1);
    }
  }

  const order: string[] = [];
  // The input lists saved rows first, which breaks ties between independent inserts.
  while (order.length < ids.length) {
    const next = ids.find((id) => incoming.get(id) === 0);
    if (next === undefined) return null;

    order.push(next);
    incoming.delete(next);
    for (const after of successors.get(next)!) {
      incoming.set(after, incoming.get(after)! - 1);
    }
  }
  return order;
}
