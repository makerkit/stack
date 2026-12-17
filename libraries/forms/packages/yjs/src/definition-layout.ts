import { isRecord } from "@makerkit/forms-core";

export const rootKey = "definition";

export interface Placement {
  readonly parent: string;
  readonly collection: string;
  readonly index: number;
}

export interface DefinitionNode {
  readonly key: string;
  readonly path: readonly string[];
  readonly placement?: Placement;
  readonly properties: ReadonlyMap<string, unknown>;
  readonly collectionsPresent: readonly string[];
}

function childCollections(
  value: Record<string, unknown>,
  collection: string | undefined,
): readonly string[] {
  if (collection === undefined) {
    if (value.formatVersion === 1) return ["fields"];
    return ["steps", "context", "outcomes", "privateScores"];
  }
  if (collection === "steps") return ["fields", "checks"];
  if (collection === "fields" && value.type === "repeat") return ["fields", "checks", "uniqueKeys"];
  if (collection !== "fields" && collection !== "context") return [];
  if (value.type === "choice" || value.type === "multi_choice") return ["options"];
  return [];
}

function childKey(
  parent: string,
  collection: string,
  id: string,
  parentPlacement?: Placement,
): string {
  // Top-level field IDs are unique across steps, so a move retains the same Yjs map.
  if (collection === "fields" && (parent === rootKey || parentPlacement?.collection === "steps")) {
    return JSON.stringify(["field", id]);
  }
  return JSON.stringify([parent, collection, id]);
}

export function flattenDefinition(definition: unknown): readonly DefinitionNode[] {
  const nodes: DefinitionNode[] = [];

  function visit(
    key: string,
    entry: Record<string, unknown>,
    path: readonly string[],
    placement?: Placement,
  ): void {
    const collections = childCollections(entry, placement?.collection);
    const properties = new Map(
      Object.entries(entry).filter(([name]) => !collections.includes(name)),
    );
    const collectionsPresent: string[] = [];

    for (const collection of collections) {
      const entries = entry[collection];
      if (!Array.isArray(entries)) continue;
      collectionsPresent.push(collection);
      for (const [index, child] of (entries as readonly unknown[]).entries()) {
        // A concurrently merged definition can temporarily contain invalid nodes.
        if (!isRecord(child) || typeof child.id !== "string") continue;

        const identity = childKey(key, collection, child.id, placement);
        visit(identity, child, [...path, collection, String(index)], {
          parent: key,
          collection,
          index,
        });
      }
    }

    nodes.push({ key, path, properties, collectionsPresent, ...(placement && { placement }) });
  }

  if (!isRecord(definition)) return nodes;
  visit(rootKey, definition, []);
  // A field moved across steps keeps its global identity even when the
  // destination disappears. Index its descendants under that identity too.
  if (Array.isArray(definition.unplaced)) {
    for (const [index, item] of (definition.unplaced as unknown[]).entries()) {
      if (!isRecord(item) || item.collection !== "fields" || !isRecord(item.node)) continue;
      if (typeof item.node.id !== "string") continue;
      visit(
        childKey(rootKey, "fields", item.node.id),
        item.node,
        ["unplaced", String(index), "node"],
        {
          parent: rootKey,
          collection: "fields",
          index,
        },
      );
    }
  }
  return nodes;
}

export function sameStoredValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameStoredValue(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;

  const entries = Object.entries(left);
  return (
    entries.length === Object.keys(right).length &&
    entries.every(([key, value]) => Object.hasOwn(right, key) && sameStoredValue(value, right[key]))
  );
}
