import type { Definition, FlowField, Step } from "./definition.ts";
import { isRecord } from "./fields.ts";

type Path = readonly string[];

export function elementAt<T>(
  items: readonly T[] | undefined,
  index: string | undefined,
): T | undefined {
  if (!items || index === undefined) return undefined;

  const position = Number(index);
  if (!Number.isSafeInteger(position) || position < 0 || String(position) !== index)
    return undefined;
  return items[position];
}

function fieldIdAt(fields: readonly FlowField[] | undefined, path: Path): string | undefined {
  const [index, member, ...rest] = path;
  const field = elementAt(fields, index);
  if (!field) return undefined;
  if (path.length === 1) return field.id;

  if (member === "fields" && field.type === "repeat") {
    return fieldIdAt(field.fields, rest);
  }
  if (member === "options" && rest.length === 1) {
    if (field.type === "choice" || field.type === "multi_choice") {
      return elementAt(field.options, rest[0])?.id;
    }
  }
  return undefined;
}

export function definitionNodeIdAt(definition: Definition, path: Path): string | undefined {
  const [section, index, member, ...rest] = path;
  if (definition.formatVersion === 1) {
    return section === "fields" ? fieldIdAt(definition.fields, path.slice(1)) : undefined;
  }

  if (section === "context") return fieldIdAt(definition.context, path.slice(1));
  if (section === "steps") {
    const step = elementAt(definition.steps, index);
    if (path.length === 2) return step?.id;
    if (member === "fields") return fieldIdAt(step?.fields, rest);
  }
  if (path.length !== 2) return undefined;

  if (section === "outcomes") return elementAt(definition.outcomes, index)?.id;
  if (section === "privateScores") return elementAt(definition.privateScores, index)?.id;
  return undefined;
}

function readProperty(container: unknown, key: string): unknown {
  if (Array.isArray(container)) return elementAt(container as readonly unknown[], key);
  if (isRecord(container) && Object.hasOwn(container, key)) return container[key];
  return undefined;
}

export function readDefinitionPath(root: object, path: Path): unknown {
  let current: unknown = root;
  for (const key of path) current = readProperty(current, key);
  return current;
}

export function pathStartsWith(path: Path, prefix: Path): boolean {
  return prefix.every((segment, index) => path[index] === segment);
}

// structuredClone preserves aliases. Detach the path being edited so that
// reusing an object in two scopes cannot rename an unrelated reference.
function detachParent(root: object, path: Path): unknown {
  let parent: unknown = root;
  for (const key of path) {
    const value = readProperty(parent, key);
    if (!Array.isArray(value) && !isRecord(value)) return undefined;
    const child = Array.isArray(value) ? [...value] : { ...value };
    if (Array.isArray(parent)) parent[Number(key)] = child;
    else if (isRecord(parent)) parent[key] = child;
    else return undefined;
    parent = child;
  }
  return parent;
}

export function updateReference(
  definition: object,
  path: Path,
  previous: string,
  next: string,
): void {
  const key = path.at(-1);
  const parent = detachParent(definition, path.slice(0, -1));
  if (key === undefined) throw new Error("Expected a definition property.");

  const current = readProperty(parent, key);
  if (Array.isArray(parent) && current === previous) {
    (parent as unknown[])[Number(key)] = next;
    return;
  }
  if (isRecord(parent)) {
    if (current === previous) {
      parent[key] = next;
      return;
    }
    // A normalized multi-choice context default has several references at one path.
    if (Array.isArray(current) && current.includes(previous)) {
      parent[key] = (current as readonly unknown[]).map((value) =>
        value === previous ? next : value,
      );
      return;
    }
  }
  throw new Error("Expected an existing definition reference.");
}

export function withoutStepField(step: Step, fieldId: string): Step {
  const fields = step.fields.filter((field) => field.id !== fieldId);
  if (!step.layout) return { ...step, fields };

  const layout = step.layout.filter((node) => node.type !== "field" || node.field !== fieldId);
  return { ...step, fields, layout };
}
