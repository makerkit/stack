# Framework-free Forms Studio architecture

This is the contract for building custom form studios with Makerkit Forms. Fieldwork Studio uses it in React. The Fieldwork DOM editor exercises the same command, history, and simulation contracts without React.

## Building blocks

- Core validates definitions and has pure operations for moving steps, moving fields, ordering layout, copying steps, inspecting dependencies, removing nodes, renaming IDs, and comparing definitions. Most operations accept and return publishable definitions.
- The Forms service implements version-checked editable saves, immutable published revisions, publication history, and restoration to a new editable version. `publishDefinition()` atomically saves and publishes the definition it receives, using a caller-supplied publication ID for retries.
- Core evaluates progress and can explain branch decisions. The respondent client projects fields, options, and nested rows from progress and answers. The existing collector preview operates on a published revision or an already saved respondent draft.
- Yjs and the optional Cloudflare room adapter already provide a collaborative draft and a way to select a reviewed room sequence. The optional adapters remain available to applications that need collaboration.

Sources are the [core exports](../packages/core/src/index.ts), [Forms service](../packages/forms/src/service.ts), [progress evaluator](../packages/core/src/flow.ts), [respondent projection](../packages/client/src/project-step.ts), and [Yjs authoring](../packages/yjs/README.md).

## Boundaries

| Layer                     | Responsibilities                                                                                                                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core authoring            | Edit and validate definitions, resolve references and affected rules, and expose diagnostics with enough context for a UI to locate the source.                                                                                                                      |
| Headless authoring client | A local working copy, immutable snapshots and subscriptions, bounded undo and redo, and an exact publication candidate tied to an expected server version. An app can also use the pure functions directly.                                                          |
| Authorized Forms service  | Tenant scope, canonical validation, editable version checks, archived revisions, atomic publication, and retry recovery. An author preview endpoint can use the pure evaluator behind the host's authorization.                                                      |
| Host application          | Widgets, drag and drop, keyboard shortcuts, selection, property editor inputs, theme, transport, author and publisher permissions, custom integrations, and storage for optional recovery. React, Vue, Svelte, and DOM consumers can choose different UI approaches. |

Use the existing core and client packages for the first slice. Export an authoring entry point from the client so a Studio can import the headless API independently of the respondent session. Runtime authoring helpers may depend on pure core exports. Import server Forms contracts as types only in the browser client. The editor has no dependency on React, a form library, a drag-and-drop library, PostgreSQL, or Cloudflare. Real-time collaboration remains an optional integration.

## 1. A definition editor with commands and queries

Build one validated edit pipeline around typed, serializable intents. Provide focused commands for common operations instead of asking every app to construct definition JSON. Use named payloads for edits to settings and rules, with explicit operations for rename, removal, and moves.

| Area                   | First Studio commands and queries                                                                                                                                                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Steps                  | Insert, move, copy, remove, and list the available branch targets. Use a valid, content-only template for new forms. Current validation requires at least one step and content for a step with no fields. Use authored headings as step titles in the reference app.          |
| Fields and layout      | Insert supported field kinds and repeat groups, edit settings, add or reorder display blocks, move a top-level field across steps, and reorder repeat children within their group. Materialize implicit layout when required. Insertion and placement occur in the same edit. |
| Options and rules      | Edit option labels and IDs, set visibility and requiredness, and edit branch conditions and priority. Ask which earlier fields, options, parent fields, or allowed context values can be referenced for a given rule location.                                                |
| Impact and diagnostics | List references to a node, show which edits would invalidate the definition, and map issues back to an inspector target. Use existing comparison and validation logic where it can provide that evidence.                                                                     |

The authoring entry point exports independent functions:

```ts
const inspection = inspectStudioDefinition(definition);
const options = listStudioRuleOperands(definition, ruleLocation);
const edit = applyStudioCommands(definition, commands, extensions);
```

`inspectStudioDefinition` supplies a read model for an outline or canvas. An outline entry includes its locator, node kind, ordered children, and a path into the analyzed definition. `listStudioRuleOperands` takes a rule location, such as a visibility condition inside a repeat group. `inspectStudioRoutes` exposes branch targets and implicit fallthrough. It returns references with explicit scope and the supported operator or value kinds. Build that query on the engine's scope and type rules. The UI chooses how to present candidates and which features it exposes.

`applyStudioCommands` produces one normalized definition or structured issues. It applies a batch to an isolated candidate and validates the resulting definition as a unit. Replacing several options in one operation is a valid edit if the final state meets all constraints. Chaining strict helpers that independently validate every intermediate state cannot implement that behavior. Reuse their validation and reference machinery underneath.

The command result should distinguish a stale or missing target, a structural validation failure, and a successful change. Diagnostics carry a code, a source address anchored to the analyzed snapshot, and related target addresses where available. The address distinguishes a document path from scoped authoring IDs. For example, structural and custom-extension issues use different path conventions today. Preserve raw engine issues for consumers that already use them. Keep wording in the UI. The current validator can report early failures, so the first contract promises actionable diagnostics rather than an exhaustive list.

### Identity and reference semantics

- Steps and top-level fields have authored IDs. Repeat child IDs and option IDs are scoped. A locator should express that scope, for example a repeat-field path plus a child ID. Avoid using mutable array positions as durable identity. Keep respondent repeat **row** IDs separate from authoring repeat **field** IDs.
- Layout text nodes, branches, and individual rule clauses lack authored IDs in today's definition format. Address them by an index anchored to a working snapshot, and reject the command if the snapshot changed. The app can keep local React row keys or collaboration-specific identities where it needs them. A persisted node-ID format would require a separate compatibility decision.
- For a move, use an explicit before/after target in the same snapshot where practical. Keep display order and evaluation order separate. If an author wants to change evaluation order, validate any forward references and explain resulting changes.
- A label edit preserves the ID. An ID rename explicitly rewrites references in the editable definition. Published revisions and recorded answers retain their original IDs. Warn about app-owned references where the app can supply that information.
- A destructive or scope-changing edit reports references that must be repaired, including formulas, condition rules, branch targets, and published definition changes where applicable. The caller can submit an explicit companion repair in the same batch. Review rule priority by authored order, since the first matching branch wins. Moving or copying a step can also change implicit fallthrough without leaving a dangling reference. Include route and layout changes in publish review. Cross-repeat reparenting requires explicit repair and is outside the first slice.
- Preserve advanced rules and field configuration when editing nearby supported settings. Inspectors may display a read-only representation of a rule they cannot edit. A change to one property must retain unrelated rules, lookup versions, hidden fields, and private scoring settings. Field kind conversion is a separate edit with an impact check. Keep host presentation metadata in a sidecar with explicit versioning if it affects what is published. The current definition parser rejects unknown metadata keys.

## 2. A working copy that any UI can subscribe to

Start with a persisted `EditableRef` and a validated working definition. Expose read/subscribe, apply a batch, undo, redo, and acknowledge a remote save. One successful user action creates one bounded undo entry. A rejected or equivalent edit creates no entry. Remote replacement or an explicit restore resets the local undo boundary. A UI can keep focus, selection, open panels, and transient property editor input independently.

```ts
const draft = createAuthoringDraft({ definition, editable, published, extensions });
const { workingVersion, dirty, canUndo } = draft.getSnapshot();
const stop = draft.subscribe(render);
const result = draft.apply(
  [
    {
      type: "field.insert",
      into: { stepId: "intake", groups: ["contacts", "sites"] },
      field: {
        id: "gateCode",
        type: "text",
        label: "Gate access instructions",
        visibleWhen: { field: "onSite", equals: true },
        requiredWhen: { field: "onSite", equals: true },
      },
    },
  ],
  workingVersion,
);
// Call stop() when the host UI unmounts.
```

Keep three identities explicit. `workingVersion` belongs to the local editing session and prevents stale gestures from targeting a different node. `EditableRef.version` is the server's compare-and-swap token. `PublishedRef.revisionId` identifies an immutable respondent contract. Compare dirty state against the last saved editable baseline. Compare publish impact against the currently published revision.

### Unfinished work

V1 keeps the working definition valid between successful batches. Text being typed, partially configured rules, and dialogs that need several inputs can sit in the inspector until the author applies a complete change. Surface staged inputs visibly and coordinate selection changes and publication with the inspector. A publish review must never silently use the last valid definition when an author expects staged changes to be included.

An app can choose to persist its unfinished inspector state separately, bound to the relevant author, form, and editable base, if it needs reload recovery. Current Forms saves and Yjs local updates validate the definition, so saving an invalid working document would be a separate product and storage contract. Add that only when a real editor proves it needs durable invalid work across multiple inspectors. Local snapshot undo is also distinct from collaborative undo, which needs origin tracking and its own rules for remote edits.

### Saving and concurrency

The application supplies transport and authorization and uses the existing Forms service for durable writes. A save captures the exact definition, working version, and expected editable version at dispatch. If more local edits arrive before the response, advance the saved baseline to the acknowledged snapshot and keep the later edits. Serialize authoring writes from one working copy.

On a stale server version, return enough information for the app to show the local and remote changes and retain the local work. The first release can require the author to choose a version or reapply edits. Automatic merge, silent last-write-wins, and publishing over an unknown save need stronger contracts. After an uncertain editable save, reload and compare the authorized editable record to the captured command and base. Preserve the in-flight snapshot and report a conflict or uncertain outcome if the match is ambiguous. The existing editable update has a version check and returns a new ref. A replay after a lost successful acknowledgment can return stale because the first write already advanced the version.

## 3. Simulation and publishing

### Preview an unpublished, validated definition

`previewStudioDefinition` validates the candidate and evaluates it with the same core used for submissions. The API takes the exact working snapshot plus sample answers and sample context. It returns progress, issues, and explanations that the engine can substantiate. Expose a respondent-safe definition projection for the client renderer. Reuse the current branch trace first. When the author explicitly simulates completion, use core final evaluation to show private scores and simulated outcomes in the author-only inspector. Extend the evaluator to explain leaf visibility or option availability only where the same evaluation can emit the decision. The preview should be useful when a required sample context value is missing and should say which input is unresolved.

```ts
const simulation = previewStudioDefinition(candidate.definition, {
  answers: fixture.answers,
  context: fixture.context,
});
```

`createStudioScenarios` keeps independent sets of fixture answers and context in memory. Its definition updates accept the draft’s explicit identity changes, including those from undo and redo. The sample values are fixtures. The preview creates no submission, claims no file, invokes no acceptance policy, and emits no durable respondent event. Lookup and attachment widgets can use explicit fixtures. An application can supply an authorized preview transport for server-only custom field extensions or private context. The service gets the candidate and the fixture subject to the same bounds and validation as the authoring contract. Allow trusted, registered evaluators; a definition never supplies executable code. Distinguish a missing editor widget, an absent versioned evaluator, and invalid extension configuration. Structural validation can pass without an installed registry, including in a collaborative room. Mark it as structural and rerun full validation on the server before publishing. Report external verification as unevaluated so the preview can explain engine behavior while leaving the acceptance decision to the actual submit path.

Keep author traces and full definitions on author-only surfaces. When using the respondent renderer in preview, feed it the projected definition and send diagnostics through a separate author channel. Public collector APIs and author simulation have different data visibility.

### Review and publish the exact candidate

1. Capture an immutable working snapshot, expected editable version, current published baseline, the normalized cutover settings (`previousAcceptance` and `closeEarlierRevisions`), and a fresh publication ID. Show a diff against the authorized published definition, implicit fallthrough changes, and the impact on existing drafts. The working copy validates before capture, and the server validates again before committing. Distinguish changing the immediate predecessor’s acceptance from closing earlier revisions too. Existing drafts can continue on their pinned revision under the default closing behavior.
2. Pass the captured candidate to `publishDefinition()` with the expected editable version and an optional `expectedPublishedRevisionId` guard. An omitted guard preserves the existing behavior. Explicit `null` expects the form to have no live revision, and a revision ID expects that exact live revision. Compare the guard under the same form row lock before a new publication. The existing `publish()` path can advance the live pointer without changing the editable version, so the editable CAS alone cannot protect the reviewed live diff. Check for a matching replay before checking either guard. A concurrent change causes a fresh review. Later local edits stay local.
3. On an uncertain response, query `getDefinitionPublication()` with the same expected version and publication ID, or retry the exact request with the same ID. Never generate a new ID for that attempt. A successful response identifies the immutable published revision. The returned definition is respondent-projected. Use the reviewed candidate or read the authorized editable definition to update the editor baseline, retaining private authoring data and newer local work.
4. Use `listRevisions()`, `getRevisionForReview()`, and `restoreDefinition()` for the history UI. Restore creates a new editable version and preserves publication history. Publishing that restored definition is a separate action.

The client can prepare the review artifact as data. It contains the normalized candidate, its source working version, the editable ref, the expected live revision ID, cutover settings, and a publication ID. Keep the review diff and diagnostics alongside that request in the UI. Transport only sends the command fields needed by the service.

The host authorizes content editing, policy changes, and publication separately. The service enforces tenant scope, version checks, and definition validity. Authoring routes must parse and select the fields they can write at runtime. The Fieldwork Studio save and publish routes select allowed command fields explicitly. Its tenant and authorization are demo setup. A deployed app must authorize each route. For a saved definition that was already reviewed, the standalone `publish()` path remains useful, with the same live baseline guard if its diff is reviewed. If a product requires independent approval as a hard server-side policy, the server must bind that approval to the candidate and publication settings. A client snapshot or diff alone does not enforce it.

For Yjs, select the reviewed room sequence and preserve edits that arrive afterward. Use the room generation and sequence with the PostgreSQL version checks. If retiring a room must cancel an already captured publish candidate, serialize publication with the host’s generation state. The room is a working transport and may have a merge state that fails validation. Preserve a path to repair it. Require a deliberate adapter for Yjs history and identity rewrites instead of treating a collaborative snapshot as a normal single-writer undo stack.

## Fieldwork reference application

| Surface             | What it exercises                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build               | Page and block ordering, keyboard and drag placement, scoped repeat fields, stable field and option IDs, compound conditions, and dependency repair.             |
| Routes              | Authored branch priority, default fallthrough, navigation to an affected page, and guided branch editing.                                                        |
| Preview             | Independent scenarios, per-row answers and rule decisions, sample context, and explicit completion simulation with private scores and outcomes.                  |
| Publish and history | Exact candidate review, default route changes, earlier revision access, retry, competing edits, pinned respondent drafts, and revision restore.                  |
| Plain DOM and Node  | The DOM editor uses the same working copy and evaluator. The installed package smoke exercises the authoring entry point in Node without a browser or framework. |

The [Studio browser suite](../examples/vendor-intake/test/studio.spec.ts) covers the procurement workflow and failure recovery. The [authoring unit suite](../packages/client/test/authoring.test.ts) covers stale indexed commands, implicit fallthrough, missing extensions, save acknowledgment with newer local edits, scoped reference rewrites, and sample isolation. The [installed consumer smoke](../tools/consumer-smoke/workflow.mts.txt) covers imports and authoring with the packaged artifacts.

The reference app keeps sample scenarios in the current session. Applications can add durable author fixtures, authorization, themes, embedded distribution, and optional collaboration as needed.
