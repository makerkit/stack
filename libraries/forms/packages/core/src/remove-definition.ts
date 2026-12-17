import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition } from "./definition.ts";
import {
  definitionNodeIdAt,
  pathStartsWith,
  readDefinitionPath,
  withoutStepField,
} from "./definition-reference.ts";
import { collectDefinitionDependencies } from "./dependencies.ts";
import type { DefinitionDependency } from "./dependencies.ts";
import { invalidAt } from "./fields.ts";
import type { Checked } from "./fields.ts";

type Path = readonly string[];

export type RemoveDefinitionNodeResult =
  | { readonly kind: "removed"; readonly definition: Definition }
  | {
      readonly kind: "referenced";
      /** References in surviving nodes, using paths in the original definition. */
      readonly dependencies: readonly DefinitionDependency[];
    };

function isStepField(path: Path): boolean {
  return path.length === 4 && path[0] === "steps" && path[2] === "fields";
}

function isLayoutPlacement(source: Path, target: Path): boolean {
  return (
    isStepField(target) &&
    source[0] === "steps" &&
    source[1] === target[1] &&
    source[2] === "layout"
  );
}

/** Remove a node if the surviving rules can still refer to all of their inputs. */
export function removeDefinitionNode(
  input: unknown,
  target: Path,
  customFields?: CustomFields,
): Checked<RemoveDefinitionNodeResult> {
  const parsed = validateDefinition(input, customFields);
  if (!parsed.ok) return parsed;

  const definition = parsed.value;
  const id = definitionNodeIdAt(definition, target);
  if (id === undefined) return invalidAt(target);

  const dependencies = collectDefinitionDependencies(definition).filter(
    ({ source, target: reference }) => {
      return (
        pathStartsWith(reference, target) &&
        !pathStartsWith(source, target) &&
        !isLayoutPlacement(source, target)
      );
    },
  );
  if (dependencies.length > 0) {
    return { ok: true, value: { kind: "referenced", dependencies } };
  }

  let copy = structuredClone(definition);
  if (copy.formatVersion === 2 && isStepField(target)) {
    const steps = copy.steps.map((step, index) =>
      index === Number(target[1]) ? withoutStepField(step, id) : step,
    );
    copy = { ...copy, steps };
  } else {
    const collection = readDefinitionPath(copy, target.slice(0, -1));
    if (!Array.isArray(collection)) return invalidAt(target);

    collection.splice(Number(target.at(-1)), 1);
  }

  const checked = validateDefinition(copy, customFields);
  if (!checked.ok) return checked;
  return { ok: true, value: { kind: "removed", definition: checked.value } };
}
