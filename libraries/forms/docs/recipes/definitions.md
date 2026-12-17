# Branch, end, and edit definitions

Route between steps, end with named outcomes, and run the pure editor operations a visual builder needs. Start with the [first 10 minutes](../../README.md#first-10-minutes) if Forms is not set up yet.

The examples use these values from your application. Each example that creates one of them, such as `store`, `forms` or `collector`, shows where it comes from.

<!-- snippet:preamble -->

```ts
import type * as Forms from "@makerkit/forms";
import type * as Core from "@makerkit/forms-core";
import type { FormSession } from "@makerkit/forms-client";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];
type Service = Forms.FormsService<Tx>;
type TenantForms = Forms.FormsClient<Tx>;

declare const db: NodePgDatabase;
declare const env: { FORMS_RECEIPT_SECRET: string };
declare const store: Forms.FormsStore<Tx>;
declare const service: Service;
declare const forms: TenantForms;
declare const collector: Forms.FormsCollectorClient;
declare const session: FormSession;
declare const receiptSecret: string, newSecret: string, oldSecret: string;
declare const tenantId: string, collectorId: string, verifiedCollectorId: string;
declare const formId: string, submissionId: string, originalSubmissionId: string;
declare const requestId: string, startRequestId: string, amendmentRequestId: string;
declare const guestId: string, firstGuestId: string, secondGuestId: string;
declare const travelerId: string, destinationId: string;
declare const definition: Forms.FlowDefinition, publishedDefinition: Forms.Definition;
declare const published: Forms.PublishedForm, latestPublication: Forms.PublishedForm;
declare const editable: Forms.EditableForm, edited: Forms.EditableRef;
declare const earlierRevision: Forms.RevisionSummary;
declare const draft: Forms.Receipt, draftRef: Forms.DraftRef;
declare const startRequest: Forms.SubmitRequest, correctedAnswers: Forms.Answers;
declare const account: { isBusiness: boolean }, verifiedContext: Forms.ContextValues;
declare const editorState: Forms.Definition;
declare const signal: AbortSignal, destination: { write(chunk: string): Promise<void> };
declare const draftCutoff: Date, cutoff: Date;
declare const vendorCatalog: {
  findSelectableForShare(
    tx: Tx,
    input: { tenantId: string; collectorId: string; source: Forms.LookupSource; id: string },
  ): Promise<{ id: string } | null>;
};
declare function claimReadyUploads(tx: Tx, input: object): Promise<void>;
declare function createExternalReview(input: object): Promise<string>;
declare function savePendingConfirmation(input: object): Promise<void>;
declare function loadConfirmedReview(
  externalId: string,
): Promise<{ draft: Forms.DraftRef; token: string; requestKey: string }>;
declare function handleInvalidLink(issues: readonly Core.Issue[]): Response;
declare function setEditorState(definition: Forms.Definition): void;
declare function highlightEditorControl(path: readonly string[], message: string): void;
declare function highlightReferences(dependencies: readonly Forms.DefinitionDependency[]): void;
declare function showEditorIssues(issues: readonly Core.Issue[]): void;
declare function showUpdatedControls(paths: readonly (readonly string[])[]): void;
declare function renderRevisionChange(change: Forms.DefinitionChange): void;
declare function selectStep(stepId: string): void;
declare function writeResponseChunk(chunk: string): Promise<void>;
declare function writeDefinitionChunk(chunk: string): Promise<void>;
declare function scheduleNextErasureBatch(collectorId: string): Promise<void>;
declare function scheduleNextRetentionBatch(): Promise<void>;
```

## Define a branching form

Flat forms use `formatVersion: 1`. Use `formatVersion: 2` to group fields into ordered steps and define branches.

```ts
const definition = {
  formatVersion: 2,
  steps: [
    {
      id: "purchase",
      fields: [{ id: "business", label: "Business purchase", type: "boolean", required: true }],
      branches: [{ when: { field: "business", equals: false }, to: "contact" }],
    },
    {
      id: "billing",
      fields: [{ id: "company", label: "Company name", type: "text", required: true }],
    },
    {
      id: "contact",
      fields: [
        {
          id: "email",
          label: "Contact email",
          type: "text",
          requiredWhen: { field: "business", equals: true },
        },
      ],
    },
  ],
};
```

A step takes the first matching branch or proceeds to the next step. A branch may jump forward or finish with `to: null`. Field conditions refer to earlier fields. Branches can also refer to fields in their own step.

Use `all`, `any`, and `not` to combine conditions. In addition to `{ field, equals }`, use `in` for membership, `lt`, `lte`, `gt`, and `gte` for numeric comparisons, and `present` to check whether an active answer exists. These conditions work in visibility, requiredness, and routing.

```ts
const teamRoute = {
  op: "all",
  conditions: [
    { field: "business", equals: true },
    { op: "gte", field: "seats", value: 10 },
    { op: "in", field: "region", values: ["eu", "uk"] },
  ],
} as const;
```

An absent or inactive answer leaves a comparison unresolved, including under `not`. To match an absent answer explicitly, negate `present`. New operators share a definition-wide budget of 4,096 operands and 65,536 UTF-16 code units of operand text.

The step's `fields` array defines evaluation order and is also the default display order. Add an optional `layout` to interleave plain-text headings and paragraphs with field placements.

```ts
layout: [
  { type: "heading", text: "Your organization" },
  { type: "paragraph", text: "Choose the account type you use for billing." },
  { type: "field", field: "business" },
];
```

Include every field in the step exactly once. The renderer uses the layout order and the current progress to show active fields. Render the copy as text. Published layout is pinned to the same form revision as the field definitions.

Use `collector.getProgress(submissionId)` to render the current route and show which steps are complete. Saving an earlier answer can change the route. Drafts retain skipped answers so a respondent can return to a prior branch. Preview reports the same input and completion issues as finalization. It can still return a route and calculations when some answers are invalid. Finalization checks and stores answers on the active route only. Use public input values in conditions because the respondent definition includes them.

### Add a content-only step

Use an empty `fields` array and a nonempty `layout` for a welcome page or instructions between questions. It remains part of the active route and can branch on earlier answers or context.

```ts
import type { Step } from "@makerkit/forms";

const welcome = {
  id: "welcome",
  fields: [],
  layout: [
    { type: "heading", text: "Welcome" },
    { type: "paragraph", text: "Have your team details ready before you begin." },
  ],
} satisfies Step;
```

Progress marks the page complete because it has no answers to validate. Your renderer controls when the respondent advances and can record that the page was viewed. To require agreement or acknowledgment, add a required `boolean` field.

## End a form with a named outcome

Declare `outcomes: [{ id: "qualified", label: "Qualified" }]` and route a branch to `{ outcome: "qualified" }`. A form can also declare a `defaultOutcome` for normal completion or a branch with `to: null`. Progress exposes the ID when the active path is complete. Finalization stores the outcome ID with the submission and returns it in the receipt, so retries get the same outcome even if a newer revision is live. Map outcome IDs to UI, redirects, or application actions in the host.

This versioned lead form collects an email, then chooses the ending based on the team size.

<!-- snippet:preamble -->

```ts
import type { FlowDefinition } from "@makerkit/forms";

const leadQualifier = {
  formatVersion: 2,
  steps: [
    {
      id: "company",
      fields: [
        { id: "workEmail", type: "email", label: "Work email", required: true },
        { id: "teamSize", type: "number", label: "Team size", required: true },
      ],
      branches: [
        {
          when: { op: "gte", field: "teamSize", value: 10 },
          to: { outcome: "qualified" },
        },
      ],
    },
  ],
  outcomes: [
    { id: "qualified", label: "Talk to sales" },
    { id: "self_serve", label: "Explore plans" },
  ],
  defaultOutcome: "self_serve",
} satisfies FlowDefinition;
```

### Validate a definition from a visual editor

Run `validateDefinition` on the raw JSON before using it to render an editor preview. It returns the validated definition or structured issues that can be attached to controls in the editor. For structural issues, string indexes refer to positions in the submitted definition. For example, `["steps", "0", "branches", "1", "to"]` points at the destination of the second branch on the first step. Diagnostics about custom extensions use authored IDs to identify the affected fields.

```ts
import { validateDefinition } from "@makerkit/forms-core";

const checked = validateDefinition(editorState);
if (!checked.ok) {
  for (const issue of checked.issues) {
    highlightEditorControl(issue.path, issue.code);
  }
}
```

The service checks the definition again when creating or editing a form and returns these issues on `FormsError`. Resolve them before publishing. If a structural error prevents dependent rules from being interpreted, fix that error and validate again.

### Inspect dependencies before changing a definition

Use `inspectDefinitionDependencies()` on the current valid definition before deleting a field, repeat group, step, or option. Each dependency contains a `source` path to the referencing property and a `target` path to the referenced node. Both paths use string indexes into this definition. Inspect the definition again after an edit changes any positions.

```ts
import { inspectDefinitionDependencies } from "@makerkit/forms-core";

const inspected = inspectDefinitionDependencies(editorState);
if (inspected.ok) {
  const removedPath = ["steps", "0", "fields", "1"];
  const isInsideRemoval = (path: readonly string[]) =>
    removedPath.every((segment, index) => path[index] === segment);

  const affected = inspected.value.filter(
    ({ source, target }) => isInsideRemoval(target) && !isInsideRemoval(source),
  );

  for (const { source } of affected) {
    highlightEditorControl(source, "References the field or a descendant");
  }
}
```

Use the full definition from an authorized editor. The inspector includes explicit layout, condition, validation, calculation, scoring, and routing references. Implicit behavior such as falling through to the next step and references inside application-owned custom field configuration are outside the graph. Validate the resulting definition before saving or publishing.

### Rename an ID and update its rules

Use `renameDefinitionId()` to change a field, choice option, context field, step, outcome, or private score ID. Pass the node path without the trailing `id` property. The operation returns a normalized definition and the paths it rewrote, or validation issues if the edit cannot be applied.

```ts
import { renameDefinitionId } from "@makerkit/forms-core";

const renamed = renameDefinitionId(editorState, ["steps", "0", "fields", "1"], "employeeCount");
if (renamed.ok) {
  setEditorState(renamed.value.definition);
  showUpdatedControls(renamed.value.changedPaths);
} else {
  showEditorIssues(renamed.issues);
}
```

Save the edited definition with your current editable version, then publish a new revision. Existing drafts and responses still use their original IDs and pinned revision. Adapt application mappings that use the renamed ID, including report columns and amendment prefill.

### Compare two definitions before publishing

Use `compareDefinitions()` to compare two valid definitions, such as a published revision and an editable draft. Each change points to the node's location in the applicable version. Changed nodes include the property names that differ and indicate whether their parent or relative position changed.

```ts
import { compareDefinitions } from "@makerkit/forms-core";

const comparison = compareDefinitions(publishedDefinition, editorState);
if (comparison.ok) {
  for (const change of comparison.value) renderRevisionChange(change);
} else {
  showEditorIssues(comparison.issues);
}
```

Keep IDs stable to see moves and modifications. The comparison matches top-level fields by form-wide ID and nested fields and options within their parent. An ID change appears as a removal and an addition. Rules without an ID, such as branch conditions, are compared as properties on the owning node. Validation issues start with `before` or `after` to identify the input.

Compare full definitions only in authorized authoring and review tools. Property names and paths can identify changes to private scores and routing rules.

### Copy a step and its rules

Use `copyDefinitionStep()` to duplicate a step immediately after its source. The SDK allocates new IDs for its top-level fields. Use `fieldIds` to override any generated ID. The returned mapping lets an editor select or label the copied fields.

```ts
import { copyDefinitionStep } from "@makerkit/forms-core";

const copied = copyDefinitionStep(editorState, {
  stepId: "contact",
  newStepId: "billing_contact",
  fieldIds: { workEmail: "billingEmail" },
});
if (copied.ok) {
  setEditorState(copied.value.definition);
  selectStep(copied.value.stepId);
}
```

References between fields inside the copy use the new IDs. Nested row fields and options keep their scoped IDs. References to context, earlier fields, and branch destinations keep their current targets. Form-wide scores and private outcomes keep their existing rules. Check the route in preview, since an implicit branch to the next step can now enter the copy.

### Reorder steps, fields, and layout

Use `moveDefinitionStep()` to reorder steps by ID. Explicit branch destinations stay attached to their IDs. The validator reports backward branches and rules whose inputs now occur later. Preview the new route before publishing. Moving steps also changes the default entry step and which step follows when no branch matches.

Use `moveDefinitionLayoutNode()` to reorder display content and field placements without changing which inputs are available to a rule. Its indexes refer to the layout before the move. If the step has no explicit layout, the operation starts from its field order.

```ts
import { moveDefinitionLayoutNode, moveDefinitionStep } from "@makerkit/forms-core";

const movedStep = moveDefinitionStep(editorState, {
  stepId: "billing",
  beforeStepId: "confirmation",
});
if (movedStep.ok) setEditorState(movedStep.value);

const movedLayout = moveDefinitionLayoutNode(editorState, {
  stepId: "contact",
  nodeIndex: 3,
  beforeIndex: 0,
});
if (movedLayout.ok) setEditorState(movedLayout.value);
```

### Move or remove a field

Use `moveDefinitionField()` to move a top-level field to another step or to a new position within its step. The SDK updates the field order and any explicit layout placement and returns definition issues when the move makes an input unavailable to a dependent rule.

```ts
import { moveDefinitionField, removeDefinitionNode } from "@makerkit/forms-core";

const moved = moveDefinitionField(editorState, {
  fieldId: "workEmail",
  toStepId: "contact",
  beforeFieldId: "phone",
});
if (moved.ok) setEditorState(moved.value);

const movedInsideRepeat = moveDefinitionField(editorState, {
  toStepId: "contact",
  repeatPath: ["teams", "members"],
  fieldId: "role",
  beforeFieldId: "phone",
});
if (movedInsideRepeat.ok) setEditorState(movedInsideRepeat.value);

const removed = removeDefinitionNode(editorState, ["steps", "0", "fields", "1"]);
if (removed.ok) {
  if (removed.value.kind === "removed") setEditorState(removed.value.definition);
  else highlightReferences(removed.value.dependencies);
}
```

Use authored group IDs in `repeatPath`. The field moves within that group, preserving its answer path. Rules using earlier answers in the same row or its parent are checked again.

Removal handles fields, nested groups, choice options, context fields, steps, outcomes, and private scores. It removes a field's layout placement automatically. References in surviving rules, including references to children of a removed group, are returned for the editor to resolve. Preview the affected routes before publishing because implicit step fallthrough can change after a deletion or move.

### Edit collaboratively with Yjs

Use `publishDefinition({ form, publicationId, definition })` to save and publish a reviewed snapshot atomically. Keep the base editable reference and the same UUID across retries. Call `getDefinitionPublication({ form, publicationId })` to recover the published revision when the source draft has already advanced. Authorize this lookup as an authoring operation.

Use the optional [Yjs authoring adapter](../../packages/yjs/README.md) with a shared document. Editors can merge independent field changes and use definition diagnostics when merged rules need repair.

### Preview a definition before publishing

Use the core package in an editor or a server preview route. Both calls are pure. Here the same answers drive the route preview and produce a normalized final result.

```ts
import { evaluateProgress, validateFinalAnswers } from "@makerkit/forms-core";

const sample = { workEmail: "sam@example.com", teamSize: 12 };
const route = evaluateProgress(leadQualifier, sample, undefined, { explain: true });
const final = validateFinalAnswers(leadQualifier, sample);

if (final.ok) {
  console.log(route.steps[0]?.requiredFieldIds); // ["workEmail", "teamSize"]
  console.log(route.branchTrace, final.value.outcomeId); // [{ stepId: "company", results: ["matched"] }], "qualified"
}

const incomplete = evaluateProgress(leadQualifier, { workEmail: "sam@example.com" }, undefined, {
  explain: true,
});
console.log(incomplete.branchTrace?.[0]?.unresolved?.[0]?.inputs);
// [{ source: "answer", fieldId: "teamSize" }]
```

Each progress step includes active field IDs and resolved required field IDs. For an authorized editor preview, `explain: true` adds the branch results for visited steps in authored order. Evaluation stops at the first match. An `unresolved` result identifies the answer or context field IDs the rule still needs. A decisive rule can resolve even when another operand is missing. The collector's `getProgress()` never includes a branch trace. Keep traces that use trusted server context in authorized editor or support tools.
