import { listFields } from "@makerkit/forms-core";
import type { Answers, Definition } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import { applyItemChanges } from "./repeat-changes.ts";
import type { ParsedChanges } from "./request.ts";

export function materializeAnswerChanges(
  definition: Definition,
  previous: Answers | undefined,
  changes: ParsedChanges,
): Answers {
  const next = { ...previous, ...changes.set };
  const fieldsById = new Map(listFields(definition).map((field) => [field.id, field]));

  for (const id of changes.clear) {
    const field = fieldsById.get(id);
    if (!field) {
      throw new FormsError("INVALID_ANSWERS", "Unknown field.", [
        { code: "unknown_field", path: [id] },
      ]);
    }
    if (field.type === "calculated" || field.type === "calculated_decimal") {
      throw new FormsError("INVALID_ANSWERS", "Calculated fields are read-only.", [
        { code: "read_only", path: [id] },
      ]);
    }
    delete next[id];
  }

  applyItemChanges(next, fieldsById, changes.items);

  return next;
}
