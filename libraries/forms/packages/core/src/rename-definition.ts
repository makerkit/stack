import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition } from "./definition.ts";
import { collectDefinitionDependencies } from "./dependencies.ts";
import { invalidAt, isFieldId } from "./fields.ts";
import { definitionNodeIdAt, pathStartsWith, updateReference } from "./definition-reference.ts";
import type { Checked } from "./fields.ts";

type Path = readonly string[];

export interface RenamedDefinition {
  readonly definition: Definition;
  /** The renamed ID followed by the references rewritten in this definition. */
  readonly changedPaths: readonly Path[];
}

/** Rename a node ID and rewrite its explicit references in a validated copy. */
export function renameDefinitionId(
  input: unknown,
  target: Path,
  id: string,
  customFields?: CustomFields,
): Checked<RenamedDefinition> {
  const parsed = validateDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  const renamed = renameDefinitionAt(parsed.value, target, id);
  if (!renamed.ok) return renamed;
  const checked = validateDefinition(renamed.value.definition, customFields);
  if (!checked.ok) return checked;

  return { ok: true, value: { ...renamed.value, definition: checked.value } };
}

/** Rewrite one scoped identity inside an atomic authoring batch. */
export function renameDefinitionAt(
  definition: Definition,
  target: Path,
  id: string,
): Checked<RenamedDefinition> {
  const current = definitionNodeIdAt(definition, target);
  const idPath = [...target, "id"];
  if (current === undefined) return invalidAt(target);
  if (!isFieldId(id)) return invalidAt(idPath);
  if (current === id) return { ok: true, value: { definition, changedPaths: [] } };

  const changedPaths: Path[] = [idPath];
  for (const dependency of collectDefinitionDependencies(definition)) {
    if (dependency.target.length !== target.length) continue;
    if (pathStartsWith(dependency.target, target)) {
      changedPaths.push(dependency.source);
    }
  }

  const copy = structuredClone(definition);
  for (const path of changedPaths) updateReference(copy, path, current, id);

  return { ok: true, value: { definition: copy, changedPaths } };
}
