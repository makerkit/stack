# Makerkit Forms Yjs adapter

Use `@makerkit/forms-yjs` for shared editing of a form definition. It works with Yjs 13.6 and accepts an application-owned `Y.Doc`. The room host initializes the document once. Other editors open the same document through their sync provider and wait for the initial state to arrive.

## Install

```sh
pnpm add @makerkit/forms-yjs yjs
```

`yjs` is a peer dependency. [`@makerkit/forms-yjs-cloudflare`](../yjs-cloudflare/README.md) hosts the shared document on Cloudflare Workers.

## Edit a shared draft

The examples use the editable form your server loaded, two UI callbacks, and the `draft` that the first example creates.

<!-- snippet:preamble -->

```ts
import type { EditableForm, Issue } from "@makerkit/forms";
import type { YjsFormDraft, YjsFormDraftSnapshot } from "@makerkit/forms-yjs";

declare const editable: EditableForm;
declare const draft: YjsFormDraft;
declare function render(snapshot: YjsFormDraftSnapshot): void;
declare function showEditorIssues(issues: readonly Issue[]): void;
```

```ts
import { moveDefinitionField } from "@makerkit/forms-core";
import { createYjsFormDraft } from "@makerkit/forms-yjs";
import { Doc } from "yjs";

const doc = new Doc();
const draft = createYjsFormDraft(doc);

const seeded = draft.initialize(editable.definition);
if (!seeded.ok) throw new Error("Expected a valid editable definition.");

const unsubscribe = draft.subscribe(() => render(draft.getSnapshot()));
const moved = draft.updateDefinition((snapshot) => {
  if (snapshot.kind !== "ready") return snapshot.definition;

  const result = moveDefinitionField(snapshot.definition, {
    fieldId: "email",
    toStepId: "contact",
  });
  if (!result.ok) {
    showEditorIssues(result.issues);
    return snapshot.definition;
  }
  return result.value;
}, "move-email");
if (!moved.ok) showEditorIssues(moved.issues);

// Call when the editor is disposed.
unsubscribe();
```

`getSnapshot()` returns one of three kinds:

| `kind`    | Meaning                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------- |
| `empty`   | The document holds no definition yet: nobody has initialized it, or the initial state has not arrived.        |
| `ready`   | `definition` is a valid definition.                                                                           |
| `invalid` | The merged document fails validation. `definition` is the raw merged value and `issues` lists what to repair. |

Only the room host calls `initialize()`, and it throws when the document already holds a definition. Other editors wait for a snapshot that is not `empty` before editing, because `updateDefinition()` throws on an empty document. `initialize()`, `updateDefinition()` and `renameId()` return `{ ok: true, value }` or `{ ok: false, issues }` and write nothing when the result is not valid. Each takes an optional last argument, the Yjs transaction origin.

When the form uses custom fields, pass the registry from `createCustomFields()` in `@makerkit/forms-core` as the second argument of `createYjsFormDraft()`.

`updateDefinition()` computes a patch in one Yjs transaction from the latest local snapshot. It preserves independent changes to named fields, steps, and other nodes. Conditions, formulas, and layout are replaced as whole properties on their owning nodes. When simultaneous moves or inserts contend for the same position, the adapter orders them deterministically. See the [Yjs shared types documentation](https://docs.yjs.dev/getting-started/working-with-shared-types) for transaction origins and provider integration.

## Rename an ID without losing concurrent edits

Use `renameId()` for a rename so the adapter can preserve the node's identity and rewrite its Forms references in one transaction.

```ts
const renamed = draft.renameId(["steps", "0", "fields", "1"], "workEmail", "rename-email");
if (!renamed.ok) showEditorIssues(renamed.issues);
```

The path points to the node in the current draft. A concurrent label or requiredness edit can merge with the rename, including edits to descendants of a renamed repeat group. Upgrade all editors before using collaborative renames. Existing room snapshots remain readable.

## Publish a shared draft

A successful local edit can merge with a remote edit into an invalid definition. For example, another editor might delete a field used by a newly added condition. Inspect `snapshot.issues` to help repair the draft. Take a synced snapshot on the server, validate it with the same custom field registry, and pass the valid definition to the version-checked Forms update and publish operations. Keep the room scope and access checks in the host application.

If an editor moves a field into a step that another editor deletes, the snapshot reports `missing_parent`. Its raw definition contains an `unplaced` array of `{ collection, node }` entries, including each detached node's children. Move each node into a surviving collection or explicitly discard it, remove `unplaced`, and submit the repaired definition with `updateDefinition()`. A room cannot seal this invalid draft for rollover.

When two editors independently add nodes with the same authored ID, both nodes are preserved in the invalid snapshot. Use `updateDefinition()` to submit the repaired definition after the author chooses distinct IDs and resolves any ambiguous rule references.

The adapter provides shared authoring state, validation, and change notifications. The host supplies the network provider, storage, and presence. Treat the document's internal shared maps as the adapter's storage format. Operate through the adapter methods and version your room separately from published Forms revisions.

## Host a room

A room that relays updates between editors should apply each one with `applyFormsUpdate(doc, update)` instead of Yjs `applyUpdate`. The call changes `doc` whatever it returns, so apply the update to a copy of the stored state and keep the copy only when the status allows it.

```ts
import { applyFormsUpdate } from "@makerkit/forms-yjs";
import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";

/** Returns the next stored state, or `null` when the room must refuse the update. */
export function acceptUpdate(storedState: Uint8Array, update: Uint8Array): Uint8Array | null {
  const candidate = new Doc();
  try {
    applyUpdate(candidate, storedState);
    const result = applyFormsUpdate(candidate, update);
    if (result.status !== "applied") return null;

    // Persist this state, then relay `update` to the other editors.
    return encodeStateAsUpdate(candidate);
  } finally {
    candidate.destroy();
  }
}
```

| `status`      | Meaning                                                                                                                       | What the room does                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `applied`     | The update was applied.                                                                                                       | Store the new state and relay the update.                                     |
| `preview_map` | The update edits the preview's `makerkit.forms.definition.v1` map, which this release never reads.                            | Refuse it and discard `doc`, so no edit is acknowledged that nobody will see. |
| `incomplete`  | Yjs held back part of this update because it depends on changes `doc` lacks. Pending state `doc` already held does not count. | Refuse it only when every client sends causally complete diffs.               |

Yjs would store the held-back part of an `incomplete` update unchecked, and it could land in the preview map once the gap fills. The `@makerkit/forms-yjs-cloudflare` client waits for the room's state vector and sends its diff against it, and its rooms refuse both statuses. A y-websocket-style provider sends local updates before sync step 2 completes, so a room that refuses `incomplete` would disconnect it.
