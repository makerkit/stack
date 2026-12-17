import { validateId } from "@makerkit/stack-kit";
import { ImportsError } from "./errors.ts";
import type { EntityName, ImportDefinition, LinkMapping } from "./types.ts";

function invalidDefinition(path: string, reason: string): ImportsError {
  return new ImportsError("DEFINITION_INVALID", `Invalid import definition at ${path}.`, {
    details: { path, reason },
  });
}

/** Orders entities so each comes after the entities it depends on. */
export function dependencyOrder(dependencies: Readonly<Record<string, readonly string[]>>) {
  const ordered: string[] = [];
  const active = new Set<string>();
  const visited = new Set<string>();

  function visit(entity: string, path: string) {
    if (!Object.hasOwn(dependencies, entity)) throw invalidDefinition(path, "unknown_entity");
    if (active.has(entity)) throw invalidDefinition(path, "dependency_cycle");
    if (visited.has(entity)) return;

    active.add(entity);
    for (const parent of dependencies[entity]!) visit(parent, `${entity}.${parent}`);
    active.delete(entity);
    visited.add(entity);
    ordered.push(entity);
  }

  for (const entity of Object.keys(dependencies)) visit(entity, entity);
  return ordered;
}

/** Constrains every link's `entity` to the names the definition declares. */
type CheckedLinks<D extends ImportDefinition> = {
  readonly entities: {
    readonly [E in keyof D["entities"]]: {
      readonly links?: Readonly<Record<string, LinkMapping<EntityName<D>>>>;
    };
  };
};

/**
 * Validates an import definition and keeps its literal types, so host callbacks receive
 * typed `values` and `links` and a link to an undeclared entity fails to compile.
 *
 * @throws `ImportsError` `DEFINITION_INVALID` with `{ path, reason }`.
 */
export function defineImport<const D extends ImportDefinition>(definition: D & CheckedLinks<D>): D {
  assertDefinition(definition);
  return definition;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function assertDefinition(definition: ImportDefinition) {
  if (typeof definition !== "object" || definition === null) {
    throw invalidDefinition("definition", "not_object");
  }
  if (!isNonEmptyString(definition.revision)) throw invalidDefinition("revision", "empty");
  const entities = definition.entities;
  if (typeof entities !== "object" || entities === null || !Object.keys(entities).length) {
    throw invalidDefinition("entities", "empty");
  }
  for (const [name, entity] of Object.entries(entities)) {
    const path = `entities.${name}`;
    const nameRejection = validateId(name);
    if (nameRejection) throw invalidDefinition(path, nameRejection);
    if (!isNonEmptyString(entity.externalKey)) {
      throw invalidDefinition(`${path}.externalKey`, "empty");
    }
    for (const [field, column] of Object.entries(entity.columns)) {
      if (!isNonEmptyString(column)) throw invalidDefinition(`${path}.columns.${field}`, "empty");
    }
    for (const [field, link] of Object.entries(entity.links ?? {})) {
      if (!isNonEmptyString(link.column)) {
        throw invalidDefinition(`${path}.links.${field}.column`, "empty");
      }
    }
  }
  orderEntities(definition);
}

export function orderEntities(definition: ImportDefinition) {
  const dependencies = Object.fromEntries(
    Object.entries(definition.entities).map(([entity, mapping]) => [
      entity,
      Object.values(mapping.links ?? {}).map((link) => link.entity),
    ]),
  );
  return dependencyOrder(dependencies);
}

function sortedEntries<T>(values: Readonly<Record<string, T>>) {
  return Object.entries(values).sort(([left], [right]) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
}

/** A stable fingerprint of everything that changes how rows are interpreted. */
export function definitionIdentity(definition: ImportDefinition) {
  return JSON.stringify([
    definition.revision,
    sortedEntries(definition.entities).map(([name, entity]) => [
      name,
      entity.externalKey,
      sortedEntries(entity.columns),
      sortedEntries(entity.links ?? {}).map(([field, link]) => [field, link.entity, link.column]),
    ]),
  ]);
}
