import {
  applyStudioCommands,
  compareDefinitions,
  CustomFieldConfigurationError,
  evaluateFinalResult,
  evaluateProgress,
  inspectDefinitionDependencies,
  projectRespondentDefinition,
  validateDefinition,
} from "@makerkit/forms-core";
import type {
  Answers,
  Checked,
  ContextValues,
  CustomFields,
  FlowDefinition,
  FlowField,
  Issue,
  StudioCommand,
  StudioFieldScope,
} from "@makerkit/forms-core";
import type { EditableRef, PublishedRef } from "@makerkit/forms";

import type { StudioIdentityChange } from "./studio-scenarios.ts";

export { prepareStudioPublication } from "./studio-publication.ts";
export type { StudioCutover } from "./studio-publication.ts";
export { createStudioScenarios } from "./studio-scenarios.ts";
export type {
  StudioScenario,
  StudioIdentityChange,
  StudioScenarios,
  StudioScenariosOptions,
  StudioScenariosSnapshot,
} from "./studio-scenarios.ts";
export { setStudioFixtureAnswer } from "./studio-fixture.ts";

export { applyStudioCommands, compareDefinitions, inspectDefinitionDependencies };
export { createStudioRuleClause, listStudioRuleOperands } from "./studio-rules.ts";
export type { StudioRuleOperand, StudioRuleOperator } from "./studio-rules.ts";
export { inspectStudioFallthroughChanges, inspectStudioRoutes } from "./studio-route.ts";
export type { StudioFallthroughChange, StudioRoutePage } from "./studio-route.ts";
export { inspectStudioDefinition, studioFieldsAt, studioLayoutOf } from "./studio-outline.ts";
export type { StudioOutlineField, StudioOutlineStep } from "./studio-outline.ts";
export { planStudioPlacement } from "./studio-placement.ts";
export type {
  StudioPlacement,
  StudioPlacementResult,
  StudioPlacementSource,
} from "./studio-placement.ts";
export { inspectStudioFieldRemoval, locateStudioDiagnostic } from "./studio-diagnostics.ts";
export type { StudioDiagnosticTarget, StudioReference } from "./studio-diagnostics.ts";
export { inspectStudioFieldDecisions } from "./studio-preview-diagnostics.ts";
export type { StudioFieldDecision } from "./studio-preview-diagnostics.ts";

export type { StudioCommand, StudioFieldAddress, StudioFieldScope } from "@makerkit/forms-core";

export interface AuthoringSnapshot {
  readonly definition: FlowDefinition;
  readonly workingVersion: number;
  readonly editable: EditableRef;
  readonly published: PublishedRef | null;
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Explicit identities changed during this working-version transition. */
  readonly identityChanges: readonly StudioIdentityChange[];
}

export interface AuthoringCandidate {
  readonly definition: FlowDefinition;
  readonly workingVersion: number;
  readonly form: EditableRef;
  readonly expectedPublishedRevisionId: string | null;
}

export type AuthoringEditResult =
  | { readonly kind: "applied" | "unchanged" | "stale" }
  | { readonly kind: "invalid"; readonly issues: readonly Issue[] };

export interface AuthoringRemote {
  readonly definition: FlowDefinition;
  readonly editable: EditableRef;
  readonly published: PublishedRef | null;
}

export type AuthoringReconcileResult =
  | { readonly kind: "reconciled" | "stale" }
  | { readonly kind: "invalid"; readonly issues: readonly Issue[] };

export interface AuthoringDraft {
  getSnapshot(this: void): AuthoringSnapshot;
  subscribe(this: void, listener: () => void): () => void;
  apply(commands: readonly StudioCommand[], expectedVersion: number): AuthoringEditResult;
  capture(): AuthoringCandidate;
  acknowledge(
    candidate: AuthoringCandidate,
    editable: EditableRef,
    published?: PublishedRef,
  ): boolean;
  /** Acknowledge a lost save only if the next server version contains the exact captured edit. */
  recoverSave(candidate: AuthoringCandidate, remote: AuthoringRemote): boolean;
  /** Deliberately adopt a remote baseline, with or without retaining the local definition. */
  reconcile(
    remote: AuthoringRemote,
    choice: "keep-local" | "use-remote",
    expectedVersion: number,
  ): AuthoringReconcileResult;
  undo(): boolean;
  redo(): boolean;
}

export interface AuthoringDraftOptions {
  readonly definition: FlowDefinition;
  readonly editable: EditableRef;
  readonly published: PublishedRef | null;
  readonly extensions?: CustomFields;
  readonly historyLimit?: number;
  readonly onSubscriberError?: (error: unknown) => void;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function equivalent(
  left: FlowDefinition,
  right: FlowDefinition,
  extensions?: CustomFields,
): boolean {
  if (left === right) return true;
  const diff = compareDefinitions(left, right, extensions);
  return diff.ok && diff.value.length === 0;
}

function invertIdentityChange(change: StudioIdentityChange): StudioIdentityChange {
  if (change.type === "option.rename") {
    return { ...change, optionId: change.id, id: change.optionId };
  }
  return { ...change, target: { ...change.target, fieldId: change.id }, id: change.target.fieldId };
}

/** A single-author working copy. The application manages network writes and conflicts. */
export function createAuthoringDraft(options: AuthoringDraftOptions): AuthoringDraft {
  const { extensions, historyLimit = 50, onSubscriberError } = options;
  if (!Number.isInteger(historyLimit) || historyLimit < 0 || historyLimit > 1000) {
    throw new RangeError("Expected a history limit between 0 and 1000.");
  }

  const checked = applyStudioCommands(options.definition, [], extensions);
  if (!checked.ok) throw new TypeError("Expected a valid flow definition.");

  let definition = freeze(checked.value);
  let baseline = definition;
  let editable = freeze({ ...options.editable });
  let published = options.published ? freeze({ ...options.published }) : null;
  let workingVersion = 0;
  type History = {
    readonly before: FlowDefinition;
    readonly after: FlowDefinition;
    readonly renames: readonly StudioIdentityChange[];
  };
  const undo: History[] = [];
  const redo: History[] = [];
  let identityChanges: readonly StudioIdentityChange[] = Object.freeze([]);
  const listeners = new Set<() => void>();
  const candidates = new WeakSet<AuthoringCandidate>();
  let snapshot = readSnapshot();

  function readSnapshot(): AuthoringSnapshot {
    return Object.freeze({
      definition,
      workingVersion,
      editable,
      published,
      dirty: !equivalent(definition, baseline, extensions),
      canUndo: undo.length > 0,
      canRedo: redo.length > 0,
      identityChanges,
    });
  }

  function notify() {
    snapshot = readSnapshot();
    const subscribed = Array.from(listeners);
    for (const listener of subscribed) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        try {
          onSubscriberError?.(error);
        } catch {
          // The edit is committed even if a subscriber or diagnostics hook fails.
        }
      }
    }
  }

  function replace(next: FlowDefinition, renames: readonly StudioIdentityChange[] = []) {
    definition = next;
    identityChanges = freeze(structuredClone(renames));
    workingVersion += 1;
    notify();
  }

  function acknowledge(
    candidate: AuthoringCandidate,
    saved: EditableRef,
    revision?: PublishedRef,
  ): boolean {
    if (
      !candidates.has(candidate) ||
      candidate.form !== editable ||
      saved.id !== editable.id ||
      saved.version !== editable.version + 1 ||
      (revision && revision.id !== editable.id)
    ) {
      return false;
    }

    baseline = candidate.definition;
    editable = freeze({ ...saved });
    if (revision) published = freeze({ ...revision });
    notify();
    return true;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply(commands, expectedVersion) {
      if (expectedVersion !== workingVersion) return { kind: "stale" };

      const result = applyStudioCommands(definition, commands, extensions);
      if (!result.ok) return { kind: "invalid", issues: result.issues };
      if (equivalent(definition, result.value, extensions)) return { kind: "unchanged" };

      const next = freeze(result.value);
      const renames = commands.filter(
        (command): command is StudioIdentityChange =>
          command.type === "field.rename" || command.type === "option.rename",
      );
      undo.push({ before: definition, after: next, renames: freeze(structuredClone(renames)) });
      if (undo.length > historyLimit) undo.shift();
      redo.length = 0;
      replace(next, renames);
      return { kind: "applied" };
    },
    capture() {
      const candidate = Object.freeze({
        definition,
        workingVersion,
        form: editable,
        expectedPublishedRevisionId: published?.revisionId ?? null,
      });
      candidates.add(candidate);
      return candidate;
    },
    acknowledge,
    recoverSave(candidate, remote) {
      if (!equivalent(candidate.definition, remote.definition, extensions)) return false;
      return acknowledge(candidate, remote.editable, remote.published ?? undefined);
    },
    reconcile(remote, choice, expectedVersion) {
      if (
        expectedVersion !== workingVersion ||
        remote.editable.id !== editable.id ||
        !Number.isSafeInteger(remote.editable.version) ||
        remote.editable.version < editable.version ||
        (remote.published && remote.published.id !== editable.id)
      ) {
        return { kind: "stale" };
      }

      const result = applyStudioCommands(remote.definition, [], extensions);
      if (!result.ok) return { kind: "invalid", issues: result.issues };
      if (
        remote.editable.version === editable.version &&
        !equivalent(baseline, result.value, extensions)
      ) {
        return { kind: "stale" };
      }

      baseline = freeze(result.value);
      editable = freeze({ ...remote.editable });
      published = remote.published ? freeze({ ...remote.published }) : null;
      undo.length = 0;
      redo.length = 0;
      replace(choice === "use-remote" ? baseline : definition);
      return { kind: "reconciled" };
    },
    undo() {
      const previous = undo.pop();
      if (!previous) return false;
      redo.push(previous);
      const inverse = [...previous.renames].reverse().map(invertIdentityChange);
      replace(previous.before, inverse);
      return true;
    },
    redo() {
      const next = redo.pop();
      if (!next) return false;
      undo.push(next);
      replace(next.after, next.renames);
      return true;
    },
  };
}

export interface StudioPreviewOptions {
  readonly answers: Answers;
  readonly context?: ContextValues;
  readonly extensions?: CustomFields;
}

/** Evaluate a candidate in memory. The preview has no submission or host policy effects. */
export function previewStudioDefinition(
  input: unknown,
  options: StudioPreviewOptions,
): Checked<{
  readonly definition: ReturnType<typeof projectRespondentDefinition>;
  readonly progress: ReturnType<typeof evaluateProgress>;
}> {
  const checked = validateDefinition(input, options.extensions);
  if (!checked.ok) return checked;

  try {
    const progress = evaluateProgress(checked.value, options.answers, options.extensions, {
      ...(options.context && { context: options.context }),
      explain: true,
      includeStepIssues: true,
      includeDraftIssues: true,
    });

    return {
      ok: true,
      value: { definition: projectRespondentDefinition(checked.value), progress },
    };
  } catch (error) {
    if (error instanceof CustomFieldConfigurationError) return { ok: false, issues: error.issues };
    throw error;
  }
}

/** Run private scoring and outcome selection in an authorized author simulation. */
export function previewStudioFinalization(
  input: unknown,
  options: StudioPreviewOptions,
): ReturnType<typeof evaluateFinalResult> {
  const checked = validateDefinition(input, options.extensions);
  if (!checked.ok) return checked;

  try {
    return evaluateFinalResult(checked.value, options.answers, options.extensions, {
      ...(options.context && { context: options.context }),
    });
  } catch (error) {
    if (error instanceof CustomFieldConfigurationError) return { ok: false, issues: error.issues };
    throw error;
  }
}

export interface StudioConditionSource {
  readonly field: string;
  readonly label: string;
  readonly options: readonly { readonly value: string | boolean; readonly label: string }[];
}

/** List preceding local choice and boolean operands for a simple equality inspector. */
export function listStudioConditionSources(
  definition: FlowDefinition,
  location: StudioFieldScope & { readonly fieldId?: string },
): readonly StudioConditionSource[] {
  const sources: StudioConditionSource[] = [];
  for (const step of definition.steps) {
    if (step.id !== location.stepId) {
      if (!location.groups?.length) for (const field of step.fields) addSource(field, sources);
      continue;
    }

    let fields = step.fields;
    for (const groupId of location.groups ?? []) {
      const group = fields.find(({ id }) => id === groupId);
      if (group?.type !== "repeat") return [];
      fields = group.fields;
    }
    for (const field of fields) {
      if (field.id === location.fieldId) break;
      addSource(field, sources);
    }
    return sources;
  }
  return [];
}

function addSource(field: FlowField, sources: StudioConditionSource[]): void {
  if (field.type === "choice") {
    sources.push({
      field: field.id,
      label: field.label,
      options: field.options.map(({ id, label }) => ({ value: id, label })),
    });
  }
  if (field.type === "boolean") {
    sources.push({
      field: field.id,
      label: field.label,
      options: [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ],
    });
  }
}
