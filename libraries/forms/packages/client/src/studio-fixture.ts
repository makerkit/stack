import type { Answers, AnswerValue } from "@makerkit/forms-core";
import type { FormAnswerPath } from "./answer-path.ts";
import { editRepeatAnswer } from "./repeat-edit.ts";

/** Edit scenario answers without starting a respondent session or writing to storage. */
export function setStudioFixtureAnswer(
  answers: Answers,
  path: FormAnswerPath,
  value: AnswerValue | undefined,
): Answers {
  const [root, ...nested] = path;
  if (!root || nested.length % 2 !== 0) throw new RangeError("Expected a stable field path.");
  if (nested.length === 0) {
    if (value !== undefined) return { ...answers, [root]: value };
    const next = { ...answers };
    delete next[root];
    return next;
  }

  const itemId = nested.at(-2)!;
  const fieldId = nested.at(-1)!;
  const change = value === undefined ? { clear: [fieldId] } : { set: { [fieldId]: value } };
  return {
    ...answers,
    [root]: editRepeatAnswer(answers, [root, ...nested.slice(0, -2)], {
      op: "update",
      itemId,
      ...change,
    }),
  };
}
