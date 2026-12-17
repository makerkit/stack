import type {
  Answers,
  ContextValues,
  FieldAnswer,
  AnswerValue,
  FlowDefinition,
  FlowField,
  RepeatItem,
} from "@makerkit/forms-core";
import type { FormAnswerPath } from "./answer-path.ts";
import type { StudioCommand } from "@makerkit/forms-core";
import { editRepeatAnswer } from "./repeat-edit.ts";
import type { RepeatEdit } from "./repeat-edit.ts";
import { setStudioFixtureAnswer } from "./studio-fixture.ts";

export type StudioIdentityChange = Extract<
  StudioCommand,
  { type: "field.rename" | "option.rename" }
>;

export interface StudioScenario {
  readonly id: number;
  readonly answers: Answers;
  readonly context: ContextValues;
}

export interface StudioScenariosSnapshot {
  readonly activeId: number;
  readonly scenarios: readonly StudioScenario[];
  readonly limit: number;
}

export interface StudioScenarios {
  getSnapshot(this: void): StudioScenariosSnapshot;
  subscribe(this: void, listener: () => void): () => void;
  add(copy?: boolean): boolean;
  select(id: number): boolean;
  remove(id: number): boolean;
  reset(): void;
  setAnswer(path: FormAnswerPath, value: AnswerValue | undefined): void;
  setContext(fieldId: string, value: FieldAnswer | undefined): boolean;
  editRepeat(groupPath: FormAnswerPath, edit: RepeatEdit): void;
  updateDefinition(definition: FlowDefinition, changes?: readonly StudioIdentityChange[]): void;
}

export interface StudioScenariosOptions {
  readonly definition: FlowDefinition;
  readonly createContext?: (definition: FlowDefinition) => ContextValues;
  readonly createAnswers?: (definition: FlowDefinition) => Answers;
  readonly limit?: number;
}

function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

function rows(value: AnswerValue | undefined): readonly RepeatItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.every((row) => typeof row === "object" && row !== null && "values" in row))
    return undefined;
  return value as readonly RepeatItem[];
}

function renameAnswer(
  answers: Answers,
  groups: readonly string[],
  change: StudioIdentityChange,
): Answers {
  const [group, ...rest] = groups;
  if (group !== undefined) {
    const list = rows(answers[group]);
    if (!list) return answers;
    return {
      ...answers,
      [group]: list.map((row) => ({ ...row, values: renameAnswer(row.values, rest, change) })),
    };
  }

  const { target, id: to } = change;
  const from = target.fieldId;
  const value = Object.hasOwn(answers, from) ? answers[from] : undefined;
  if (change.type === "option.rename") {
    return renameOption(answers, from, value, change.optionId, to);
  }
  if (value === undefined || from === to) return answers;

  const renamed = { ...answers, [to]: value };
  delete renamed[from];
  return renamed;
}

function renameOption(
  answers: Answers,
  field: string,
  value: AnswerValue | undefined,
  from: string,
  to: string,
): Answers {
  if (value === from) return { ...answers, [field]: to };
  if (
    Array.isArray(value) &&
    value.every((entry): entry is string => typeof entry === "string") &&
    value.includes(from)
  ) {
    return { ...answers, [field]: value.map((entry) => (entry === from ? to : entry)) };
  }
  return answers;
}

function projectAnswers(fields: readonly FlowField[], answers: Answers): Answers {
  const result: Record<string, AnswerValue> = Object.create(null);
  for (const field of fields) {
    if (field.type === "calculated" || field.type === "calculated_decimal") continue;

    const value = Object.hasOwn(answers, field.id) ? answers[field.id] : undefined;
    if (value === undefined) continue;
    if (field.type !== "repeat") {
      result[field.id] = value;
      continue;
    }
    const existing = rows(value);
    if (!existing) {
      result[field.id] = value;
      continue;
    }
    result[field.id] = existing.map((row) => ({
      id: row.id,
      values: projectAnswers(field.fields, row.values),
    }));
  }
  return result;
}

/** Keep independent, in-memory answer sets while an author edits a form. */
export function createStudioScenarios(options: StudioScenariosOptions): StudioScenarios {
  const { limit = 8, createAnswers = () => ({}), createContext = () => ({}) } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Expected a scenario limit between 1 and 100.");
  }

  let definition = options.definition;
  let seeds = immutable(structuredClone(createAnswers(definition)));
  let contextSeeds = immutable(structuredClone(createContext(definition)));
  let entries: readonly StudioScenario[] = [{ id: 1, answers: seeds, context: contextSeeds }];
  let activeId = 1;
  let nextId = 2;
  const listeners = new Set<() => void>();
  let snapshot = readSnapshot();

  function readSnapshot(): StudioScenariosSnapshot {
    const fields = definition.steps.flatMap((step) => step.fields);
    const contextIds = new Set(definition.context?.map(({ id }) => id));
    return immutable({
      activeId,
      limit,
      scenarios: entries.map(({ id, answers, context }) => ({
        id,
        answers: projectAnswers(fields, answers),
        context: Object.fromEntries(
          Object.entries(context).filter(([name]) => contextIds.has(name)),
        ),
      })),
    });
  }

  function notify(): void {
    snapshot = readSnapshot();
    for (const listener of Array.from(listeners)) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch {
        // The state change is already committed; subscriber failures are isolated.
      }
    }
  }

  function updateActive(update: (scenario: StudioScenario) => StudioScenario): void {
    entries = entries.map((entry) => (entry.id === activeId ? update(entry) : entry));
    notify();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    add(copy = false) {
      if (entries.length >= limit) return false;
      const active = entries.find(({ id }) => id === activeId);
      const entry = {
        id: nextId++,
        answers: copy && active ? active.answers : seeds,
        context: copy && active ? active.context : contextSeeds,
      };
      entries = [...entries, entry];
      activeId = entry.id;
      notify();
      return true;
    },
    select(id) {
      if (!entries.some((entry) => entry.id === id)) return false;
      if (activeId !== id) {
        activeId = id;
        notify();
      }
      return true;
    },
    remove(id) {
      if (entries.length === 1 || !entries.some((entry) => entry.id === id)) return false;
      entries = entries.filter((entry) => entry.id !== id);
      if (activeId === id) activeId = entries[0]!.id;
      notify();
      return true;
    },
    reset() {
      updateActive((entry) => ({ ...entry, answers: seeds, context: contextSeeds }));
    },
    setAnswer(path, value) {
      updateActive((entry) => ({
        ...entry,
        answers: setStudioFixtureAnswer(entry.answers, path, structuredClone(value)),
      }));
    },
    setContext(fieldId, value) {
      if (!definition.context?.some(({ id }) => id === fieldId)) return false;
      updateActive((entry) => {
        const context = { ...entry.context };
        if (value === undefined) delete context[fieldId];
        else context[fieldId] = structuredClone(value);
        return { ...entry, context };
      });
      return true;
    },
    editRepeat(groupPath, edit) {
      updateActive((entry) => ({
        ...entry,
        answers: {
          ...entry.answers,
          [groupPath[0]]: editRepeatAnswer(entry.answers, groupPath, structuredClone(edit)),
        },
      }));
    },
    updateDefinition(next, changes = []) {
      if (definition === next) return;
      definition = next;
      seeds = immutable(structuredClone(createAnswers(definition)));
      contextSeeds = immutable(structuredClone(createContext(definition)));
      for (const change of changes) {
        entries = entries.map((entry) => ({
          ...entry,
          answers: renameAnswer(entry.answers, change.target.groups ?? [], change),
        }));
      }
      notify();
    },
  };
}
