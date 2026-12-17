# Author, edit, and restore forms

Type-check forms defined in code, read the catalog, edit definitions with version checks, and restore earlier revisions. Start with the [first 10 minutes](../../README.md#first-10-minutes) if Forms is not set up yet.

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

## Type-check a form defined in code

`defineForm()` validates an authored definition and preserves literal field and option IDs for TypeScript. Use `SubmitRequestFor` at the point where your application builds a command.

```ts
import { defineForm } from "@makerkit/forms";
import type { SubmitRequestFor } from "@makerkit/forms";

const contact = defineForm({
  formatVersion: 1,
  fields: [
    { id: "email", label: "Work email", type: "email", required: true },
    {
      id: "topic",
      label: "Topic",
      type: "choice",
      options: [
        { id: "support", label: "Support" },
        { id: "sales", label: "Sales" },
      ],
    },
  ],
});

const forms = service.forTenant(tenantId);
const collector = forms.forCollector(collectorId);
const editable = await forms.createForm({ key: "contact", definition: contact });
const published = await forms.publish({ form: editable });
const request = {
  form: published.ref,
  intent: "finalize",
  idempotencyKey: requestId,
  answers: { email: "alex@example.com", topic: "sales" },
} satisfies SubmitRequestFor<typeof contact>;

const receipt = await collector.submit(request);
```

`AnswersFor` is useful for local editor state or payloads. `StartSubmissionOptionsFor` types server context when your definition declares it. Typed requests also check field IDs in draft changes and the item values for each repeat group. Calculated fields are omitted from writable answers.

The inferred answer fields are optional because the active route is resolved at runtime. Forms still checks requiredness, available choices, formats, and the actual published revision on submit. Use the regular runtime validation APIs for definitions loaded from a builder or database.

## Read and edit forms

In an authoring endpoint, authorize the caller for the tenant before calling `forms.listForms({ limit, cursor })`. The catalog lists published and unpublished forms by key and returns summaries. Pass `nextCursor` back to continue. The limit defaults to 25 and allows up to 100.

Use `forms.getEditableForm(id)` to load the current definition and reference. Pass that reference to `updateDefinition`. If an edit returns `STALE_REVISION`, reload the editable form and reconcile the changes. Editable definitions can include private scoring rules and policy bindings, so use the respondent APIs for public routes.

For example, an editor can add an optional field to the flat contact form and publish it as a new revision. The version on `editable.ref` prevents overwriting another author's edit.

```ts
const editable = await forms.getEditableForm(formId);
if (!editable || editable.definition.formatVersion !== 1) {
  throw new Error("Expected a flat form");
}

const revised = await forms.updateDefinition({
  form: editable.ref,
  definition: {
    ...editable.definition,
    fields: [...editable.definition.fields, { id: "phone", type: "text", label: "Phone number" }],
  },
});

const nextPublication = await forms.publish({ form: revised, previousAcceptance: "closing" });
```

A trusted authoring endpoint can also change the policy for the next publication. Register the new policy across your deployment first and keep older versions available while their revisions accept submissions. Derive the binding on the server or authorize policy changes separately from content edits.

```ts
const edited = await forms.updateDefinition({
  form: editable.ref,
  definition: editable.definition,
  policy: { id: "intake", version: 2 },
});
await forms.publish({ form: edited });
```

Omit `policy` to keep the current binding or pass `policy: null` to clear it. Publishing with the default `previousAcceptance: "closing"` lets existing drafts finish under their original policy. Use `closeEarlierRevisions: true` to apply the new policy to all future submissions in one cutover.

Use `forms.listRevisions({ formId, limit, cursor })` for publication history. It returns the pinned reference, source editable version, publication time, and live acceptance.

### Restore a published definition

Use `restoreDefinition()` to copy an earlier revision of the same form into a new editable version. Pass the current editable reference so a concurrent edit cannot be overwritten. Preview the restored content, then pass its returned reference to `publish()` when you want it to become current.

```ts
const restored = await forms.restoreDefinition({
  form: editable.ref,
  fromRevisionId: earlierRevision.ref.revisionId,
});
const publication = await forms.publish({ form: restored });
```

To restore and publish atomically, call both methods on `forms.inTransaction(tx)` inside the same database transaction. The current editable acceptance-policy binding carries forward. Verify that the policy can accept the restored fields before publishing. The earlier publication keeps its original acceptance state, and existing drafts continue to use their pinned revisions under the normal collection acceptance settings.

## Manage form lifecycles

Pass the latest editable ref to `renameForm({ form, key })`, `duplicateForm({ form, key })`, `archiveForm({ form })` or `restoreForm({ form })`. Renaming keeps the form and revision IDs. Duplication copies the editable definition and policy into a new unpublished form. Authorize the caller to use that policy. No submissions, revision history or schedules are copied.

`listForms({ state: "active", search: "intake" })` filters by a literal, case-insensitive substring of the key. Use `"archived"` for archived records. Omitting the state returns both. Continue with the same filters and the returned cursor. A rename can move a key across a cursor between reads.

Archiving closes all revisions, removes lookup by published key and preserves authorized history and receipts. Restoring keeps those revisions closed. Reopen a revision explicitly through `setAcceptance` or publish a new one.

### Collection windows

`setCollectionWindow({ form: published.ref, opensAt, closesAt })` replaces the schedule on one revision. Bounds are canonical UTC timestamps with milliseconds. Omitted bounds are unbounded. The opening instant is inclusive and the closing instant exclusive. Call with just the published ref to remove both bounds. The schedule can only restrict manual acceptance. Review effective acceptance and window bounds with `listRevisions`. PostgreSQL checks its clock when a write acquires the collection lock. A committed receipt can still replay after closure.

### Portable templates and migrating drafts

`exportFormTemplate(definition)` and `importFormTemplate(document)` return checked results. Only the definition and a template version travel. Treat templates as private authoring data because they include scoring rules, context defaults and extension configuration. Choose the destination key and policy separately. Install the required extensions before import.

Use `collector.migrateDraft({ from, form, answers, idempotencyKey }, start)` to move a regular draft to a later open publication of the same form. Pass the latest draft ref in `from` and the target publication ref in `form`. Explicitly map the complete target answers and supply trusted target context through `start`. The source can be closed. The operation validates the new draft and marks the old one superseded atomically. It preserves earlier answers and checkpoints under their own pinned revision. It does not copy them into the new draft. Reuse the same command and key on uncertain results. A second command against the retired version fails. Erasing the source clears the successor's `migratedFromId`.

### Permanent deletion

Authorize `purgeArchivedForm({ form: archivedRef, limit: 25 })` separately. It is irreversible from the first committed batch. Use the same archived ref until `hasMore` is false. Each transaction erases at most the limit of submissions, then at most the limit of revisions once no submissions remain. The result's `erased` counts submissions only. A locked row can leave work pending with zero erased. Resume in a later transaction. Receipt tombstones remain until expiry. A retry after removal returns zero and no more work. The key can then be reused for a different form.
