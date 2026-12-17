import { isRecord, renameDefinitionId, validateDefinition } from "@makerkit/forms-core";
import type {
  Checked,
  CustomFields,
  Definition,
  Issue,
  RenamedDefinition,
} from "@makerkit/forms-core";
import type { Doc, Map as YMap } from "yjs";
import { mapName, projectDefinition, writeDefinition } from "./document-state.ts";
import type { ProjectedDefinition } from "./document-state.ts";

export { applyFormsUpdate } from "./apply-update.ts";
export type { FormsUpdateResult } from "./apply-update.ts";

export type YjsFormDraftSnapshot =
  | { readonly kind: "empty" }
  | { readonly kind: "ready"; readonly definition: Definition }
  | { readonly kind: "invalid"; readonly definition: unknown; readonly issues: readonly Issue[] };

export interface YjsFormDraft {
  getSnapshot(): YjsFormDraftSnapshot;
  /** Seed the document once before sharing it with other editors. */
  initialize(definition: unknown, origin?: unknown): Checked<Definition>;
  /** Build a valid edit from the current local snapshot in one synchronous call. */
  updateDefinition(
    edit: (draft: Exclude<YjsFormDraftSnapshot, { kind: "empty" }>) => unknown,
    origin?: unknown,
  ): Checked<Definition>;
  /** Rename an authored ID and rewrite its references while retaining its document identity. */
  renameId(target: readonly string[], id: string, origin?: unknown): Checked<RenamedDefinition>;
  subscribe(listener: () => void): () => void;
}

/** Bind a Yjs document to editable Forms definitions without owning its sync provider. */
export function createYjsFormDraft(doc: Doc, customFields?: CustomFields): YjsFormDraft {
  const nodes = doc.getMap<YMap<unknown>>(mapName);

  function apply(
    definition: unknown,
    previous: ProjectedDefinition,
    origin: unknown,
  ): Checked<Definition> {
    const checked = validateDefinition(definition, customFields);
    if (!checked.ok) return checked;

    writeDefinition(doc, nodes, checked.value, previous, "identity", origin);
    return checked;
  }

  function snapshotOf(projected: ProjectedDefinition): YjsFormDraftSnapshot {
    if (nodes.size === 0) return { kind: "empty" };

    const { definition } = projected;
    if (isRecord(definition) && Array.isArray(definition.unplaced)) {
      return {
        kind: "invalid",
        definition,
        issues: [{ code: "invalid", path: ["unplaced"], reason: "missing_parent" }],
      };
    }
    const checked = validateDefinition(definition, customFields);
    if (checked.ok) return { kind: "ready", definition: checked.value };
    return { kind: "invalid", definition, issues: checked.issues };
  }

  return {
    getSnapshot: () => snapshotOf(projectDefinition(nodes)),
    initialize(definition, origin) {
      if (nodes.size !== 0)
        throw new Error("This collaborative form draft is already initialized.");
      return apply(definition, projectDefinition(nodes), origin);
    },
    updateDefinition(edit, origin) {
      const previous = projectDefinition(nodes);
      const snapshot = snapshotOf(previous);
      if (snapshot.kind === "empty") {
        throw new Error("Initialize the collaborative form draft before editing.");
      }
      return apply(edit(snapshot), previous, origin);
    },
    renameId(target, id, origin) {
      const previous = projectDefinition(nodes);
      const renamed = renameDefinitionId(previous.definition, target, id, customFields);
      if (!renamed.ok || renamed.value.changedPaths.length === 0) return renamed;

      writeDefinition(doc, nodes, renamed.value.definition, previous, "path", origin);
      return renamed;
    },
    subscribe(listener) {
      const notify = () => listener();
      nodes.observeDeep(notify);
      return () => nodes.unobserveDeep(notify);
    },
  };
}
