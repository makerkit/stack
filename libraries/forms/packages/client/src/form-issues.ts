import type { Answers, Issue } from "@makerkit/forms";
import { resolveFormFieldName } from "./answer-path.ts";
import type { FormArrayNotation } from "./answer-path.ts";

export interface MapFormIssuesOptions {
  readonly arrayNotation: FormArrayNotation;
  /** Return true for rendered fields. The original issue includes its stable answer path. */
  readonly isField: (name: string, issue: Issue) => boolean;
}

export interface MappedFormIssues {
  readonly fields: Readonly<Record<string, readonly Issue[]>>;
  readonly form: readonly Issue[];
}

/** Map stable repeat-row paths to field names in the current answers. */
export function mapFormIssues(
  answers: Answers,
  issues: readonly Issue[],
  options: MapFormIssuesOptions,
): MappedFormIssues {
  const fields = new Map<string, Issue[]>();
  const form: Issue[] = [];
  for (const issue of issues) {
    const name = resolveFormFieldName(answers, issue.path, options.arrayNotation);
    if (!name || !options.isField(name, issue)) {
      form.push(issue);
      continue;
    }
    const existing = fields.get(name);
    if (existing) existing.push(issue);
    else fields.set(name, [issue]);
  }
  return { fields: Object.fromEntries(fields), form };
}
