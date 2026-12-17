import { parseRepeatItems } from "@makerkit/forms-core";
import type {
  Answers,
  AnswerValue,
  Definition,
  FlowField,
  Progress,
  RepeatItem,
} from "@makerkit/forms";
import type { FormAnswerPath } from "./answer-path.ts";

type AnswerProgress = Pick<Progress, "steps">;

export interface InspectFormAnswersOptions {
  readonly definition: Definition;
  readonly answers: Answers;
  /** Evaluate the same definition and answers before inspecting them. */
  readonly progress: AnswerProgress;
  /** Optional earlier evaluation of the same form revision. */
  readonly previousProgress?: AnswerProgress;
}

export interface FormAnswerActivity {
  /** Current values for active fields. Validation and normalization still belong to the evaluator. */
  readonly activeAnswers: Answers;
  /** Paths with retained values on hidden fields or skipped steps. */
  readonly inactivePaths: readonly FormAnswerPath[];
  /** Inactive paths whose fields were active in the supplied earlier evaluation. */
  readonly newlyInactivePaths: readonly FormAnswerPath[];
  /** Repeat groups or rows whose answers could not be classified. Never clear them on this signal. */
  readonly unresolvedPaths: readonly FormAnswerPath[];
}

interface ActivityIndex {
  readonly steps: ReadonlyMap<string, ReadonlySet<string>>;
  readonly rows: ReadonlyMap<string, ReadonlySet<string>>;
}

interface Inspection {
  readonly current: ActivityIndex;
  readonly previousActiveFields: ReadonlySet<string>;
  readonly inactivePaths: FormAnswerPath[];
  readonly newlyInactivePaths: FormAnswerPath[];
  readonly unresolvedPaths: FormAnswerPath[];
}

function indexProgress(progress: AnswerProgress): ActivityIndex {
  const steps = new Map<string, ReadonlySet<string>>();
  const rows = new Map<string, ReadonlySet<string>>();

  for (const step of progress.steps) {
    steps.set(step.id, new Set(step.fieldIds));

    for (const row of step.repeatItems ?? []) {
      rows.set(JSON.stringify(row.path), new Set(row.fieldIds));
    }
  }

  return { steps, rows };
}

function indexPreviousFields(progress: AnswerProgress | undefined): ReadonlySet<string> {
  const paths = new Set<string>();

  for (const step of progress?.steps ?? []) {
    for (const fieldId of step.fieldIds) {
      paths.add(JSON.stringify([fieldId]));
    }

    for (const row of step.repeatItems ?? []) {
      for (const fieldId of row.fieldIds) {
        paths.add(JSON.stringify([...row.path, fieldId]));
      }
    }
  }

  return paths;
}

function recordInactive(path: FormAnswerPath, inspection: Inspection): void {
  inspection.inactivePaths.push(path);

  if (inspection.previousActiveFields.has(JSON.stringify(path))) {
    inspection.newlyInactivePaths.push(path);
  }
}

function inspectRepeat(
  field: Extract<FlowField, { type: "repeat" }>,
  answer: AnswerValue,
  path: FormAnswerPath,
  inspection: Inspection,
): AnswerValue | undefined {
  const parsed = parseRepeatItems(answer, path);
  if (!parsed.ok || parsed.value.length > field.maxItems) {
    inspection.unresolvedPaths.push(path);
    return undefined;
  }

  // The parser checks row shape and identity, and also sorts selection values.
  // Inspect the original rows so the projection preserves the draft's values and order.
  const rows = answer as readonly RepeatItem[];
  const activeRows: RepeatItem[] = [];
  for (const row of rows) {
    const rowPath: FormAnswerPath = [...path, row.id];
    const rowFields = inspection.current.rows.get(JSON.stringify(rowPath));
    if (!rowFields) {
      inspection.unresolvedPaths.push(rowPath);
      continue;
    }

    const values = inspectFields(field.fields, row.values, rowFields, rowPath, inspection);
    activeRows.push({ id: row.id, values });
  }

  if (rows.length > 0 && activeRows.length === 0) {
    return undefined;
  }
  return activeRows;
}

function inspectFields(
  fields: readonly FlowField[],
  answers: Answers,
  activeFields: ReadonlySet<string> | undefined,
  parentPath: FormAnswerPath | undefined,
  inspection: Inspection,
): Answers {
  const activeAnswers: Record<string, AnswerValue> = {};

  for (const field of fields) {
    if (field.type === "calculated" || field.type === "calculated_decimal") {
      continue;
    }
    if (!Object.hasOwn(answers, field.id)) {
      continue;
    }

    const answer = answers[field.id];
    if (answer === undefined) {
      continue;
    }

    const fieldPath: FormAnswerPath = parentPath ? [...parentPath, field.id] : [field.id];
    if (!activeFields?.has(field.id)) {
      recordInactive(fieldPath, inspection);
      continue;
    }

    if (field.type === "repeat") {
      const projected = inspectRepeat(field, answer, fieldPath, inspection);
      if (projected !== undefined) {
        activeAnswers[field.id] = projected;
      }
    } else {
      activeAnswers[field.id] = answer;
    }
  }

  return activeAnswers;
}

/** Project draft answers from evaluated field activity without running conditions again. */
export function inspectFormAnswers(options: InspectFormAnswersOptions): FormAnswerActivity {
  const inspection: Inspection = {
    current: indexProgress(options.progress),
    previousActiveFields: indexPreviousFields(options.previousProgress),
    inactivePaths: [],
    newlyInactivePaths: [],
    unresolvedPaths: [],
  };

  const { definition, answers } = options;
  const steps =
    definition.formatVersion === 1 ? [{ id: "form", fields: definition.fields }] : definition.steps;
  const activeAnswers: Record<string, AnswerValue> = {};

  for (const step of steps) {
    const activeFields = inspection.current.steps.get(step.id);
    const stepAnswers = inspectFields(step.fields, answers, activeFields, undefined, inspection);
    Object.assign(activeAnswers, stepAnswers);
  }

  return {
    activeAnswers,
    inactivePaths: inspection.inactivePaths,
    newlyInactivePaths: inspection.newlyInactivePaths,
    unresolvedPaths: inspection.unresolvedPaths,
  };
}
