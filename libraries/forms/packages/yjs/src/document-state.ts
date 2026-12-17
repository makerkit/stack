import { isRecord } from "@makerkit/forms-core";
import type { Definition } from "@makerkit/forms-core";
import { Map as YMap } from "yjs";
import type { Doc } from "yjs";
import { flattenDefinition, rootKey, sameStoredValue } from "./definition-layout.ts";
import type { DefinitionNode, Placement } from "./definition-layout.ts";

export const mapName = "forms.definition.v1";
const placementKey = "placement";
const propertyPrefix = "property:";
const collectionPrefix = "collection:";

interface StoredNode {
  readonly key: string;
  readonly placement: Placement;
  readonly entries: YMap<unknown>;
}

function placementOf(value: unknown): Placement | undefined {
  if (!isRecord(value)) return undefined;
  const { parent, collection, index } = value;
  if (typeof parent !== "string" || typeof collection !== "string") return undefined;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return undefined;
  return { parent, collection, index };
}

function sortNodes(left: StoredNode, right: StoredNode): number {
  const difference = left.placement.index - right.placement.index;
  if (difference !== 0) return difference;
  return left.key < right.key ? -1 : 1;
}

export interface ProjectedDefinition {
  readonly definition: unknown;
  readonly keyAtPath: ReadonlyMap<string, string>;
}

export function projectDefinition(nodes: YMap<YMap<unknown>>): ProjectedDefinition {
  const keyAtPath = new Map<string, string>();
  const invalid = { definition: null, keyAtPath };
  const root = nodes.get(rootKey);
  if (!(root instanceof YMap)) return invalid;

  const children = new Map<string, StoredNode[]>();
  for (const [key, entries] of nodes) {
    if (key === rootKey) continue;
    if (!(entries instanceof YMap)) return invalid;

    const placement = placementOf(entries.get(placementKey));
    if (!placement) return invalid;
    let siblings = children.get(placement.parent);
    if (!siblings) {
      siblings = [];
      children.set(placement.parent, siblings);
    }
    siblings.push({ key, placement, entries });
  }

  function project(key: string, entries: YMap<unknown>, path: readonly string[]): object | null {
    // Valid definitions have at most three nested repeat levels.
    if (path.length > 16) return null;

    keyAtPath.set(JSON.stringify(path), key);
    const properties = new Map<string, unknown>();
    const collections = new Map<string, unknown[]>();
    for (const [name, value] of entries) {
      if (name.startsWith(propertyPrefix)) {
        properties.set(name.slice(propertyPrefix.length), structuredClone(value));
      }
      if (name.startsWith(collectionPrefix)) {
        collections.set(name.slice(collectionPrefix.length), []);
      }
    }
    for (const { key: child, placement, entries } of (children.get(key) ?? []).sort(sortNodes)) {
      const list = collections.get(placement.collection) ?? [];
      const childPath = [...path, placement.collection, String(list.length)];
      list.push(project(child, entries, childPath));
      collections.set(placement.collection, list);
    }
    return Object.fromEntries([...properties, ...collections]);
  }

  const definition = project(rootKey, root, []);
  if (keyAtPath.size === nodes.size) return { definition, keyAtPath };

  // A concurrent move can survive the removal of its destination. Keep each
  // detached subtree in the invalid draft so editors can explicitly rehome it.
  const detached: StoredNode[] = [];
  for (const [parent, siblings] of children) {
    if (!nodes.has(parent)) detached.push(...siblings);
  }
  const unplaced = detached.sort(sortNodes).map(({ key, placement, entries }, index) => ({
    collection: placement.collection,
    node: project(key, entries, ["unplaced", String(index), "node"]),
  }));
  // Cycles or excessive depth cannot be projected as a tree.
  if (keyAtPath.size !== nodes.size) return invalid;
  return { definition: { ...definition, unplaced }, keyAtPath };
}

function applyNode(
  nodes: YMap<YMap<unknown>>,
  entry: DefinitionNode,
  keys: ReadonlyMap<string, string>,
): void {
  const key = keys.get(entry.key);
  if (!key) throw new Error("Missing Forms document node key.");

  let target = nodes.get(key);
  if (!(target instanceof YMap)) {
    target = new YMap<unknown>();
    nodes.set(key, target);
  }

  const next = new Map<string, unknown>();
  if (entry.placement) {
    const parent = keys.get(entry.placement.parent);
    if (!parent) throw new Error("Missing Forms document parent key.");

    next.set(placementKey, { ...entry.placement, parent });
  }
  for (const [name, value] of entry.properties) next.set(propertyPrefix + name, value);
  for (const name of entry.collectionsPresent) next.set(collectionPrefix + name, true);

  for (const name of target.keys()) {
    if (!next.has(name)) target.delete(name);
  }
  for (const [name, value] of next) {
    if (!sameStoredValue(value, target.get(name))) target.set(name, structuredClone(value));
  }
}

function keysByIdentity(
  previous: ProjectedDefinition,
  next: readonly DefinitionNode[],
): ReadonlyMap<string, string> {
  const byIdentity = new Map<string, string>();
  const nodes = flattenDefinition(previous.definition);
  const collisions = new Set<string>();
  for (const node of nodes) {
    const stored = previous.keyAtPath.get(JSON.stringify(node.path));
    if (stored === undefined) continue;
    if (byIdentity.has(node.key)) collisions.add(node.key);
    else byIdentity.set(node.key, stored);
  }
  if (!collisions.size) return byIdentity;

  // Duplicate IDs cannot identify a particular sibling. For in-place repairs
  // use its original path so peers performing the same rename keep one map.
  const duplicatePaths = new Set(
    nodes.filter((node) => collisions.has(node.key)).map((node) => JSON.stringify(node.path)),
  );
  const nextKeys = new Set(next.map((node) => node.key));
  const atPath = new Map(next.map((entry) => [JSON.stringify(entry.path), entry]));
  for (const node of nodes) {
    const path = JSON.stringify(node.path);
    const repaired = atPath.get(path);
    const stored = previous.keyAtPath.get(path);
    if (!repaired || !stored) continue;
    if (!collisions.has(node.key)) {
      // A parent's new scoped identity also changes its children's keys.
      // Keep an unchanged child at its path in the repaired subtree.
      if (node.properties.get("id") !== repaired.properties.get("id")) continue;
      if (
        !node.path.some((_, index) => duplicatePaths.has(JSON.stringify(node.path.slice(0, index))))
      )
        continue;
      if (nextKeys.has(node.key)) continue;
    }
    if (repaired.key !== node.key) {
      if (byIdentity.has(repaired.key)) continue;
      // The original ID may now be elsewhere. Never assign the same map twice.
      if (nextKeys.has(node.key) && byIdentity.get(node.key) === stored)
        byIdentity.delete(node.key);
    }
    byIdentity.set(repaired.key, stored);
  }
  return byIdentity;
}

function assignKeys(
  next: readonly DefinitionNode[],
  previous: ProjectedDefinition,
  match: "identity" | "path",
): ReadonlyMap<string, string> {
  const byIdentity = match === "identity" ? keysByIdentity(previous, next) : undefined;
  const assigned = new Map<string, string>();
  for (const entry of next) {
    if (entry.key === rootKey) {
      assigned.set(rootKey, rootKey);
      continue;
    }

    let key = byIdentity?.get(entry.key);
    if (match === "path") key = previous.keyAtPath.get(JSON.stringify(entry.path));

    // Peers can independently introduce the same authored ID. Distinct map entries
    // preserve both edits so validation can surface the collision for repair.
    key ??= `${entry.key}:${crypto.randomUUID()}`;
    assigned.set(entry.key, key);
  }
  return assigned;
}

export function writeDefinition(
  doc: Doc,
  nodes: YMap<YMap<unknown>>,
  definition: Definition,
  previous: ProjectedDefinition,
  match: "identity" | "path",
  origin: unknown,
): void {
  const entries = flattenDefinition(definition);
  const keys = assignKeys(entries, previous, match);
  const retained = new Set(keys.values());

  doc.transact(() => {
    for (const key of nodes.keys()) {
      if (!retained.has(key)) nodes.delete(key);
    }
    for (const entry of entries) applyNode(nodes, entry, keys);
  }, origin);
}
