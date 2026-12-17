import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition, FlowField } from "./definition.ts";
import type { Checked, Issue } from "./fields.ts";

type Path = readonly string[];

export type DefinitionNodeKind =
  | "definition"
  | "step"
  | "field"
  | "option"
  | "context"
  | "outcome"
  | "score"
  | "check"
  | "unique_key";

export interface DefinitionNodeLocation {
  readonly kind: DefinitionNodeKind;
  /** The root definition has no authored ID. */
  readonly id: string | null;
  readonly path: Path;
}

export type DefinitionChange =
  | { readonly kind: "added"; readonly after: DefinitionNodeLocation }
  | { readonly kind: "removed"; readonly before: DefinitionNodeLocation }
  | {
      readonly kind: "changed";
      readonly before: DefinitionNodeLocation;
      readonly after: DefinitionNodeLocation;
      readonly moved: boolean;
      /** Properties on this node, excluding separately reported child collections. */
      readonly properties: readonly string[];
    };

interface IndexedNode {
  readonly location: DefinitionNodeLocation;
  readonly collection: string;
  readonly properties: ReadonlyMap<string, unknown>;
}

interface NamedNode {
  readonly id: string;
}

function nodeKey(kind: DefinitionNodeKind, id: string | null, parent?: string): string {
  return JSON.stringify([kind, id, parent]);
}

function indexDefinition(definition: Definition): ReadonlyMap<string, IndexedNode> {
  const nodes = new Map<string, IndexedNode>();
  const root = nodeKey("definition", null);
  const rootChildren =
    definition.formatVersion === 1 ? ["fields"] : ["steps", "context", "outcomes", "privateScores"];
  add(root, { kind: "definition", id: null, path: [] }, root, definition, rootChildren);

  function add(
    key: string,
    location: DefinitionNodeLocation,
    collection: string,
    value: object,
    omit: readonly string[] = ["id"],
  ): void {
    const properties = new Map(Object.entries(value).filter(([key]) => !omit.includes(key)));
    nodes.set(key, { location, collection, properties });
  }

  function addNamed(
    entries: readonly NamedNode[] | undefined,
    kind: DefinitionNodeKind,
    parent: string,
    path: Path,
  ): void {
    for (const [position, entry] of (entries ?? []).entries()) {
      const key = nodeKey(kind, entry.id, parent);
      add(key, { kind, id: entry.id, path: [...path, String(position)] }, parent, entry);
    }
  }

  function addField(field: FlowField, path: Path, collection: string, repeat?: string): void {
    const key = nodeKey("field", field.id, repeat);
    add(key, { kind: "field", id: field.id, path }, collection, field, [
      "id",
      "fields",
      "options",
      "checks",
      "uniqueKeys",
    ]);

    if (field.type === "choice" || field.type === "multi_choice") {
      addNamed(field.options, "option", key, [...path, "options"]);
    }
    if (field.type !== "repeat") return;

    for (const [position, child] of field.fields.entries()) {
      addField(child, [...path, "fields", String(position)], key, key);
    }
    addNamed(field.checks, "check", key, [...path, "checks"]);
    addNamed(field.uniqueKeys, "unique_key", key, [...path, "uniqueKeys"]);
  }

  if (definition.formatVersion === 1) {
    for (const [position, field] of definition.fields.entries()) {
      addField(field, ["fields", String(position)], root);
    }
    return nodes;
  }

  for (const [position, step] of definition.steps.entries()) {
    const path = ["steps", String(position)];
    const key = nodeKey("step", step.id);
    add(key, { kind: "step", id: step.id, path }, root, step, ["id", "fields", "checks"]);
    for (const [fieldPosition, field] of step.fields.entries()) {
      addField(field, [...path, "fields", String(fieldPosition)], key);
    }
    addNamed(step.checks, "check", key, [...path, "checks"]);
  }

  for (const [position, field] of (definition.context ?? []).entries()) {
    const path = ["context", String(position)];
    const key = nodeKey("context", field.id);
    add(key, { kind: "context", id: field.id, path }, root, field, ["id", "options"]);
    if (field.type === "choice" || field.type === "multi_choice") {
      addNamed(field.options, "option", key, [...path, "options"]);
    }
  }

  addNamed(definition.outcomes, "outcome", root, ["outcomes"]);
  addNamed(definition.privateScores, "score", root, ["privateScores"]);
  return nodes;
}

function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => equal(value, right[index]));
  }

  const entries = Object.entries(left);
  const record = right as Readonly<Record<string, unknown>>;
  return (
    entries.length === Object.keys(record).length &&
    entries.every(([key, value]) => Object.hasOwn(record, key) && equal(value, record[key]))
  );
}

function relativeRanks(
  nodes: ReadonlyMap<string, IndexedNode>,
  otherVersion: ReadonlyMap<string, IndexedNode>,
): ReadonlyMap<string, number> {
  const ranks = new Map<string, number>();
  const counters = new Map<string, number>();
  for (const [key, node] of nodes) {
    if (otherVersion.get(key)?.collection !== node.collection) continue;

    // Each kind is its own ordered collection, even under the same parent.
    const collection = nodeKey(node.location.kind, null, node.collection);
    const rank = counters.get(collection) ?? 0;
    ranks.set(key, rank);
    counters.set(collection, rank + 1);
  }
  return ranks;
}

/** Compare valid definitions by stable authored IDs and scoped child identities. */
export function compareDefinitions(
  before: unknown,
  after: unknown,
  customFields?: CustomFields,
): Checked<readonly DefinitionChange[]> {
  const previous = validateDefinition(before, customFields);
  const next = validateDefinition(after, customFields);
  if (!previous.ok || !next.ok) {
    const issues: Issue[] = [];
    if (!previous.ok) {
      for (const issue of previous.issues) {
        issues.push({ ...issue, path: ["before", ...issue.path] });
      }
    }
    if (!next.ok) {
      for (const issue of next.issues) {
        issues.push({ ...issue, path: ["after", ...issue.path] });
      }
    }
    return { ok: false, issues };
  }

  const oldNodes = indexDefinition(previous.value);
  const newNodes = indexDefinition(next.value);
  const oldRanks = relativeRanks(oldNodes, newNodes);
  const newRanks = relativeRanks(newNodes, oldNodes);
  const changes: DefinitionChange[] = [];
  for (const [key, oldNode] of oldNodes) {
    const newNode = newNodes.get(key);
    if (!newNode) {
      changes.push({ kind: "removed", before: oldNode.location });
      continue;
    }

    const names = new Set([...oldNode.properties.keys(), ...newNode.properties.keys()]);
    const properties = [...names].filter(
      (name) => !equal(oldNode.properties.get(name), newNode.properties.get(name)),
    );
    const moved =
      oldNode.collection !== newNode.collection || oldRanks.get(key) !== newRanks.get(key);
    if (moved || properties.length) {
      changes.push({
        kind: "changed",
        before: oldNode.location,
        after: newNode.location,
        moved,
        properties,
      });
    }
  }
  for (const [key, node] of newNodes) {
    if (!oldNodes.has(key)) changes.push({ kind: "added", after: node.location });
  }
  return { ok: true, value: changes };
}
