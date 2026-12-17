import { InvalidFormDefinitionError } from "./authoring.ts";
import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition, FlowDefinition } from "./definition.ts";
import { collectDefinitionDependencies } from "./dependencies.ts";
import type { Issue } from "./fields.ts";
import { listFields } from "./flow.ts";
import { validateGroupAnswers } from "./repeat.ts";

export interface DraftPlan {
  /** Changed top-level IDs to keep local, including edits tied to an invalid answer. */
  readonly deferred: readonly string[];
  readonly issues: readonly Issue[];
}

function rootField(form: FlowDefinition, path: readonly string[]) {
  if (path[0] !== "steps" || path[2] !== "fields") return undefined;
  return form.steps[Number(path[1])]?.fields[Number(path[3])]?.id;
}

// A whole repeat is one patch. Rules within it, including parent references, belong
// to that root. A step check can also tie multiple otherwise independent roots together.
function linkedFields(form: Definition) {
  const links = new Map<string, Set<string>>();
  if (form.formatVersion === 1) return links;
  const firstOperand = new Map<string, string>();

  function link(a: string, b: string) {
    const adjacent = links.get(a) ?? new Set<string>();
    adjacent.add(b);
    links.set(a, adjacent);
  }

  for (const { source, target } of collectDefinitionDependencies(form)) {
    const operand = rootField(form, target);
    if (!operand) continue;

    let owner = rootField(form, source);
    if (source[0] === "steps" && (source[2] === "checks" || source[2] === "branches")) {
      const rule = source.slice(0, 4).join("/");
      owner = firstOperand.get(rule);
      if (!owner) firstOperand.set(rule, operand);
    }
    if (!owner || owner === operand) continue;
    link(owner, operand);
    link(operand, owner);
  }
  return links;
}

/**
 * Compile once per publication. Pass pending top-level edits, including undefined
 * for clears. Checks only draft shape and values. The server still validates the
 * merged submission, pinned context and active path.
 */
export function createDraftPlanner(
  definition: Definition,
  customFields?: CustomFields,
): (edits: Readonly<Record<string, unknown>>) => DraftPlan {
  const parsed = validateDefinition(definition, customFields);
  if (!parsed.ok) throw new InvalidFormDefinitionError(parsed.issues);
  const fields = new Map(listFields(parsed.value).map((field) => [field.id, field]));
  const links = linkedFields(parsed.value);

  return (edits) => {
    const issues: Issue[] = [];
    const held = new Set<string>();
    for (const [id, value] of Object.entries(edits)) {
      const field = fields.get(id);
      if (!field) {
        issues.push({ code: "unknown_field", path: [id] });
      } else if (field.type === "calculated" || field.type === "calculated_decimal") {
        issues.push({ code: "read_only", path: [id] });
      } else {
        if (value === undefined) continue;
        const checked = validateGroupAnswers(
          [field],
          { [id]: value },
          { complete: false, customFields },
        );
        if (checked.ok) continue;
        issues.push(...checked.issues);
      }
      held.add(id);
    }

    // Set iteration visits newly reached neighbors, including through computed fields.
    for (const id of held) {
      for (const neighbor of links.get(id) ?? []) held.add(neighbor);
    }
    return { deferred: Object.keys(edits).filter((id) => held.has(id)), issues };
  };
}
