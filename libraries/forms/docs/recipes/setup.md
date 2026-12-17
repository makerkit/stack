# Set up the store and receipt keys

Connect Forms to your PostgreSQL database, check the installed schema, and rotate the receipt secret. Start with the [first 10 minutes](../../README.md#first-10-minutes) if Forms is not set up yet.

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

## Connect a store

Apply the migrations as the [first 10 minutes](../../README.md#first-10-minutes) shows, then build a store over your driver. Choose `uuid`, `text`, or `bigint` to match your tenant table. The library takes tenant IDs as strings. Pass bigint IDs as decimal strings. Add any external tenant foreign keys or application indexes in your own migrations.

With Drizzle, the store joins your application's transactions. Pass the transaction Drizzle supplies to `forms.inTransaction(tx)`.

```ts
import { createForms } from "@makerkit/forms";
import { drizzleFormsStore } from "@makerkit/forms-drizzle";

const store = drizzleFormsStore(db, { tenantIdType: "uuid" });
await store.checkSchema();

const service = createForms({
  store,
  receiptSecret: env.FORMS_RECEIPT_SECRET,
});
```

Use a high-entropy secret of at least 32 bytes across instances. The receipt window defaults to 24 hours. Supply an integer between 1 and 2,147,483,647 to set it in seconds.

To rotate without interrupting retries, first deploy the upcoming key to every instance in `receiptVerificationSecrets` while the current key is still active. Then promote the new key to `receiptSecret` and keep the old key in `receiptVerificationSecrets`.

```ts
import { createForms } from "@makerkit/forms";

const service = createForms({
  store,
  receiptSecret: newSecret,
  receiptVerificationSecrets: [oldSecret],
});
```

Remove the old key after the last old-key receipt has expired. Old signed pagination cursors can also verify during the overlap. A client holding one after key retirement can restart pagination. Each instance signs with its active key and can verify with up to three additional keys.

## Use a schema other than `forms`

Forms installs into the `forms` schema unless you pass another name. Use the same name for `migrateForms` and the store. The name must be a plain PostgreSQL identifier; Forms quotes it in every statement.

```ts
import { createForms } from "@makerkit/forms";
import { drizzleFormsStore } from "@makerkit/forms-drizzle";

const store = drizzleFormsStore(db, { tenantIdType: "uuid", schema: "intake" });
await store.checkSchema();
const service = createForms({ store, receiptSecret: env.FORMS_RECEIPT_SECRET });
```

`checkSchema()` throws `FormsError` with code `SCHEMA_MISMATCH` when the installation is missing (`migrate` never ran) or was installed for another tenant type, the kit's `SCHEMA_OUTDATED` error when migrations are pending, and the kit's `MIGRATION_CHECKSUM_MISMATCH` when the applied migrations differ from this release's.

## Transaction isolation

Forms needs PostgreSQL 16 or later. Finalization under the single-response or collector-capacity policy must run at `READ COMMITTED`, the PostgreSQL default: those policies serialize admission with an advisory lock and read the rows the previous lock holder committed. Under any other isolation level they throw `UNSUPPORTED_TRANSACTION_ISOLATION`. When you call `forms.inTransaction(tx)`, open `tx` at the default level. Submission exports run in their own `REPEATABLE READ, READ ONLY` snapshot.
