# Fields, rules, and calculations

Server context, hidden fields, formatted answers, constraints, repeat groups, attachments, catalog lookups, custom fields, exact decimals, calculations, and private scoring. Start with the [first 10 minutes](../../README.md#first-10-minutes) if Forms is not set up yet.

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

## Route on server-supplied context

Declare a `context` array of built-in fields in a version 2 definition. Conditions in steps and repeat rows can reference these fields with `source: "context"`. Context IDs and respondent field IDs have separate scopes.

```ts
const context = [{ id: "business", type: "boolean", label: "Business", required: true }];
const onlyForBusinesses = { source: "context", field: "business", equals: true } as const;

await collector.submit(startRequest, { context: { business: account.isBusiness } });
```

Pass context from trusted server code when creating a draft or final response. The respondent request body carries answers. Derive verified facts from the application, and treat raw URL parameters as unverified attribution. Context is validated against the published revision, pinned to the submission, and included in the identity of a start retry. Resend the original context, including the original decimal string representation, when retrying a start. Later writes use the pinned values. Respondent receipts and reads omit context values. Authorized reviewer detail and acceptance policies can read them. The public definition includes the schema and rule operands, and the resulting route can reveal information about the context. Use values and conditions appropriate for that visibility.

## Capture hidden fields from links

Context fields can declare `queryParameter`, a typed `defaultValue`, and optionally `exposure: "client"`. They stay outside the rendered question list. Use `readHiddenFields` in your server route to capture only declared URL parameters.

```ts
import { readHiddenFields } from "@makerkit/forms";

const campaign = {
  id: "campaign",
  label: "Campaign",
  type: "text",
  queryParameter: "utm_campaign",
  defaultValue: "direct",
  exposure: "client",
} as const;

async function startFromLink(url: URL) {
  const captured = readHiddenFields(published.definition, url.searchParams);
  if (!captured.ok) return handleInvalidLink(captured.issues);

  return collector.submit(startRequest, {
    context: { ...captured.value, ...verifiedContext },
  });
}
```

Read repeated query parameters as multi-choice selections. Scalars accept at most one value per declared parameter. The published revision supplies defaults for missing fields at submission creation. Captured URL values are unverified. Keep verified claims in server-supplied fields and let them take precedence when merging context.

Hidden fields default to server exposure. The respondent definition omits server-only default values, and `collector.getHiddenFields(submissionId)` returns only pinned values explicitly marked for client exposure. Use `requiresServerContext(definition)` to defer local preview when a rule depends on server-only context or a required context value is server-only. The server's `collector.getProgress()` evaluates with the full pinned context.

## Collect formatted answers, selections, and ratings

Use `email` for common ASCII email addresses, `url` for HTTP or HTTPS addresses without credentials, `date` for Gregorian dates written as `YYYY-MM-DD`, and `time` for local wall-clock times written as `HH:mm` from `00:00` through `23:59`. The application handles timezone conversion, delivery, URL fetching, and ownership verification.

A `rating` takes an integer from 1 through its configured `max` of 2–10 and works with numeric rules and formulas. A `multi_choice` field uses the same option definitions as a choice field and can declare `maxSelections`. Submit its answer as an array of unique option IDs. Selection order is immaterial for storage and retries. Use `{ op: "includes", field: "topics", value: "travel" }` to match a selected option. Date conditions can use chronological comparisons.

Omit `maxSelections` to let respondents select any available options as the list changes. An explicit cap stays fixed when options are added or removed. Earlier releases stored omitted caps as numbers, so an existing editable definition may still carry a number. Remove it from the editable definition to adopt the dynamic default.

### Make choices depend on earlier answers

In a version 2 step, place the controlling field before the dependent field. Add `visibleWhen` to options in a `choice` or `multi_choice` field. The lead qualifier uses one `region` field for every market.

```ts
import type { FlowField } from "@makerkit/forms";

const region = {
  id: "region",
  type: "choice",
  label: "Region",
  required: true,
  options: [
    { id: "central", label: "Central", visibleWhen: { field: "market", equals: "eu" } },
    { id: "west", label: "West", visibleWhen: { field: "market", equals: "us" } },
  ],
} satisfies FlowField;

const progress = await collector.getProgress(submissionId);
const step = progress?.steps.find((step) => step.id === "qualification");
const availableIds = step?.availableOptionIds?.[region.id] ?? [];
const options = region.options.filter((option) => availableIds.includes(option.id));
```

`availableOptionIds` preserves authored order and includes an empty list when a visible conditional choice has no available options. For repeat items, use `getRepeatItemFields()` to get each item's filtered options. Top-level options may also depend on trusted context. Use server progress when `requiresServerContext(definition)` returns true.

Draft saves retain selections that become unavailable. If any selected option is unavailable, the whole answer is excluded from rule evaluation until corrected. Finalization reports `invalid_choice` for that active field. A selection becomes valid again if the respondent restores the earlier answer. Conditions and authored options are visible in respondent definitions.

## Constrain answers

Use field `constraints` to keep validation with the versioned definition. Text supports `minLength` and `maxLength` in UTF-16 code units. Numbers support inclusive `min` and `max`, and `integer: true` requires a safe integer. Decimal ranges use inclusive string bounds at the field's declared precision and scale.

Date and time fields also accept inclusive `min` and `max` strings in the field's own format. For example, a `time` field can use `constraints: { min: "09:00", max: "17:00" }`. Read bounds from the pinned definition when rendering a draft. Forms rejects supplied out-of-range values on draft saves and finalization.

A checkbox with `constraints: { mustBeTrue: true }` must be checked to finalize when the field is active. An unanswered checkbox can remain in a draft. A regular required boolean accepts either yes or no. Use custom fields for domain-specific formats.

### Validate relationships between answers

Add a step check when a rule involves more than one field. This booking step requires departure after arrival.

<!-- snippet:preamble -->

```ts
import type { Step } from "@makerkit/forms";

const bookingDates = {
  id: "dates",
  fields: [
    { id: "arrival", type: "date", label: "Arrival", required: true },
    { id: "departure", type: "date", label: "Departure", required: true },
  ],
  checks: [
    {
      id: "after_arrival",
      fieldId: "departure",
      assert: {
        op: "compare_fields",
        left: { field: "departure" },
        right: { field: "arrival" },
        comparison: "gt",
      },
    },
  ],
} satisfies Step;
```

Checks see active fields in the current step and earlier steps, plus declared context. An optional `when` applies the check only when that condition matches. A false assertion yields `check_failed` with the check ID and an error path. Use the ID to choose a localized message. Omit `fieldId` for a step-level issue. A check targeting a hidden field is skipped. Missing operands leave a comparison unresolved, so declare any mandatory answers separately.

Set `onUnresolved: "fail"` on a check to block completion when its guard or assertion lacks an input. Hidden targets stay skipped. Use `evaluateProgress(definition, answers, undefined, { explain: true })` for an author-side `checkTrace` with check IDs, paths, decisions, blocking status and missing references. It omits answer values. Checks keep their existing skip behavior by default.

A reusable rule can compile to ordinary definition data. For example, `const limit = defineFieldRule({ op: "between", min: 1, max: 100 })` creates a rule that can be bound to a field with `limit("expense_limit", "expense", { when: { field: "review", equals: true } })`. Use the result in `checks`. Applications can wrap the factory with domain-specific parameters. Publication validates the compiled rules. Readers need no callbacks.

Drafts can save a pair of individually valid dates that fail this check. Progress, checkpoint capture, and finalization use the pinned check and report the same error. `compare_fields` is also available in conditions for routing, options, and visibility within their existing reference scopes. Use `eq` for compatible scalars and `lt`, `lte`, `gt`, or `gte` for dates, times, exact decimals, numbers, and ratings.

The same pattern can validate opening hours on one day. Use separate dates when a window spans midnight.

```ts
const openingHours = {
  id: "hours",
  fields: [
    { id: "open", type: "time", label: "Opens at", required: true },
    { id: "close", type: "time", label: "Closes at", required: true },
  ],
  checks: [
    {
      id: "close_after_open",
      fieldId: "close",
      assert: {
        op: "compare_fields",
        left: { field: "close" },
        right: { field: "open" },
        comparison: "gt",
      },
    },
  ],
} satisfies Step;
```

To collect several stays, put the same fields and check on a repeat group. Forms evaluates the check independently for each stay.

```ts
import type { RepeatField } from "@makerkit/forms";

const stays = {
  id: "stays",
  type: "repeat",
  label: "Stays",
  maxItems: 10,
  fields: bookingDates.fields,
  checks: bookingDates.checks,
} satisfies RepeatField;
```

Each repeat check can use active scalar answers from its own row. The departure check produces `["stays", stayId, "departure"]` for the relevant row. Omit `fieldId` to attach the issue to the row itself. Nested groups include each group and row ID in the path. Draft saves allow corrections, and the same check runs for progress, checkpoint capture, and finalization.

## Collect a repeating group

In a version 2 step, add a field with `type: "repeat"`. For example, this group collects one to eight guests.

```ts
const guestsField = {
  id: "guests",
  label: "Guests",
  type: "repeat",
  minItems: 1,
  maxItems: 8,
  fields: [
    { id: "name", label: "Name", type: "text", required: true },
    { id: "vegetarian", label: "Vegetarian meal", type: "boolean" },
  ],
};
```

Supply the group as an ordered array of items, each with an ID and a `values` object. Generate the ID when an item is added and keep it when editing or reordering.

```ts
await collector.submit({
  submission: draft.submission,
  intent: "save",
  idempotencyKey: requestId,
  changes: {
    set: {
      guests: [
        { id: firstGuestId, values: { name: "Sam", vegetarian: true } },
        { id: secondGuestId, values: { name: "Jo", vegetarian: false } },
      ],
    },
  },
});
```

Setting `guests` replaces that group's list and preserves other answers. To remove an item, omit it from the replacement list. Duplicate IDs and too many items are rejected on save. Finalization also checks the minimum and each item's required values. A field error identifies the group, item ID, and field, such as `["guests", firstGuestId, "name"]`.

For a targeted draft edit, pass `changes.items`. Operations apply in order in the same submit call.

```ts
const changes = {
  items: [
    { op: "append", group: "guests", item: { id: secondGuestId, values: { name: "Jo" } } },
    { op: "update", group: "guests", itemId: firstGuestId, set: { vegetarian: true } },
    { op: "reorder", group: "guests", itemIds: [secondGuestId, firstGuestId] },
  ],
};
```

Use `remove` with the item ID to delete an item. An update can set values and clear selected fields. A reorder lists every current item ID exactly once. Use either item edits or a full replacement for a particular group in a single request.

A group can contain other repeat fields, up to three levels of repeats. For example, each traveler can have their own list of destinations. Item IDs are unique within their list. An error can point to `["travelers", travelerId, "destinations", destinationId, "city"]`.

To edit nested rows by ID, put child operations in the parent item's `items` list.

```ts
await collector.submit({
  submission: draft.submission,
  intent: "save",
  idempotencyKey: requestId,
  changes: {
    items: [
      {
        op: "update",
        group: "travelers",
        itemId: travelerId,
        items: [
          { op: "update", group: "destinations", itemId: destinationId, set: { city: "Tainan" } },
        ],
      },
    ],
  },
});
```

Each request accepts up to 50 item operations total, including parent updates. You can also replace a nested list through the parent item's `set` map. Use one of these approaches per group in an update.

The form can declare conditions on the top-level repeat field. Routing refers to top-level values.

Use `visibleWhen` and `requiredWhen` on fields inside a repeat, including a nested repeat. Each item has its own answer scope. Use an unqualified reference for an earlier sibling, `source: "context"` for pinned context, `source: "form"` for an earlier top-level answer, or `source: "parent"` for an earlier answer in the immediate enclosing row.

For each guest, require an accessibility note only when they request assistance.

<!-- snippet:preamble -->

```ts
import { getRepeatItemFields } from "@makerkit/forms";
import type { RepeatField } from "@makerkit/forms";

const guestsWithAssistance = {
  id: "guests",
  label: "Guests",
  type: "repeat",
  maxItems: 8,
  fields: [
    { id: "assistance", label: "Need assistance?", type: "boolean" },
    {
      id: "accessNeeds",
      label: "What assistance do you need?",
      type: "text",
      visibleWhen: { field: "assistance", equals: true },
      requiredWhen: { field: "assistance", equals: true },
    },
  ],
} satisfies RepeatField;

const fieldsForGuest = getRepeatItemFields(guestsWithAssistance, { assistance: true });
```

If `currency` is a top-level choice defined before the line-item group, each line can use it to show an exchange-rate field. Changing the currency recomputes the row rules on the next progress read.

```ts
const exchangeRate = {
  id: "exchangeRate",
  type: "decimal",
  label: "Exchange rate",
  precision: 12,
  scale: 6,
  required: true,
  visibleWhen: { source: "form", field: "currency", equals: "eur" },
} satisfies RepeatField["fields"][number];
```

Form references work in repeat visibility, requiredness, choice options, and row checks. They resolve only earlier active fields. An answer retained from a skipped step is unavailable to repeat rules. Use server progress for branched drafts. If a trusted renderer already has the current active form answers, it can provide them as `activeFormAnswers` in the third argument to `getRepeatItemFields()`.

Use a parent reference whenever each nested list needs its own rule inputs. For example, define `international` before the `stays` group in each trip row. A field inside `stays` can then depend on that trip's answer.

```ts
const entryPermitType = {
  id: "entryPermitType",
  type: "text",
  label: "Entry permit type",
  required: true,
  visibleWhen: { source: "parent", field: "international", equals: true },
} satisfies RepeatField["fields"][number];
```

Parent references work in visibility, requiredness, choice options, and row checks. They read active fields defined before the child group. In a local preview, pass `ancestors: [{ group: trips, answers: trip.values }]` to `getRepeatItemFields()` for a stay. For deeper nesting, list the enclosing rows from the outermost to the immediate parent.

For a repeat field that uses declared context, a trusted renderer can pass the pinned definition and context as the third argument to `getRepeatItemFields()`. For a browser that relies on server-only values, save the row and use the resolved fields and choices from the submission view.

```ts
const view = await collector.getSubmissionView(submissionId);
const step = view?.progress.steps.find(({ id }) => id === "contacts");
const row = step?.repeatItems?.find(
  ({ path }) => path.length === 2 && path[0] === "guests" && path[1] === guestId,
);

const visibleFields = guestsWithAssistance.fields.filter((field) =>
  row?.fieldIds.includes(field.id),
);
const requiredFields = row?.requiredFieldIds ?? [];
```

`repeatItems` lists active rows in traversal order. Its path alternates group and item IDs at every nesting level. `availableOptionIds` lists the allowed options for active conditional choice fields, including an empty list when no options match. Field and option visibility can reveal facts about context.

Drafts retain hidden answers. Finalization removes them, and sums skip hidden operands. An active item with a missing operand still leaves a sum unresolved. The same rules apply to preview and scoring.

### Additional predicates

- `empty` matches absence, an empty string or an empty list. Spaces, zero and false are values. Other predicates preserve unresolved inputs.
- `contains`, `starts_with` and `ends_with` compare a literal `value` against text, email or URL fields, case sensitively. `size_between` takes inclusive `min` and `max` bounds on Unicode code points for text or selections for a list.
- `includes_all` and `includes_any` take a nonempty, unique `values` list of choice or lookup IDs. `between` includes both bounds for numbers, ratings, dates, times and exact decimals.
- `{ op: "some_row", field: "lines", condition: { op: "gt", field: "quantity", value: 0 } }` checks an earlier top-level repeat. Use `every_row` for universal checks and `no_row` for exclusion. An empty repeat satisfies the latter two. A missing repeat stays unresolved. A conclusive row decides the result even if another row has a missing answer. The inner condition sees active row answers, earlier form values via `source: "form"` and declared context.

### Require unique answers within a repeat list

Give a repeating group a named `uniqueKeys` rule to require a unique answer or combination of answers. For example, each leg of a term sheet can require a distinct instrument and currency pair.

```ts
import type { RepeatField } from "@makerkit/forms";

const allocations = {
  id: "allocations",
  type: "repeat",
  label: "Allocations",
  maxItems: 10,
  fields: [
    { id: "instrument", type: "text", label: "Instrument", required: true },
    { id: "currency", type: "text", label: "Currency", required: true },
  ],
  uniqueKeys: [{ id: "unique_instrument_currency", fields: ["instrument", "currency"] }],
} satisfies RepeatField;
```

Each list is checked independently. A row participates when every key field has an active, valid, nonblank value. Text and email use exact, case-sensitive comparison. Decimals compare after normalization to the field's scale. A rule can use direct scalar fields, including dates and single choices.

Draft saves allow duplicates. Progress, checkpoint capture, and finalization report `check_failed` with the rule's `checkId` for every conflicting row. A one-field rule points to the field and a composite rule points to the row. Each group supports up to ten named keys.

## Collect file attachments

An attachment field stores opaque IDs issued by your upload service. Use IDs beginning with `file_` and pass them as an array. Forms validates the count and distinct IDs. The application owns upload authorization, file size and type checks, scanning, and downloads.

```ts
import { createForms } from "@makerkit/forms";
import type { AttachmentField } from "@makerkit/forms";

const evidence = {
  id: "evidence",
  type: "attachment",
  label: "Supporting documents",
  minFiles: 1,
  maxFiles: 3,
} satisfies AttachmentField;

const service = createForms({
  store,
  receiptSecret,
  async verifyAttachments({ tx, tenantId, collectorId, submission, attachments }) {
    await claimReadyUploads(tx, { tenantId, collectorId, submission, attachments });
  },
});

const answers = { evidence: ["file_upload_123"] };
```

Attachment IDs start with `file_`, followed by 1 to 59 ASCII letters, digits, underscores, or hyphens. Implement `claimReadyUploads` in your application. For each reference, check tenant and collector ownership, file readiness, and any policy for its field path. Use the supplied transaction to check or claim the upload and throw if any reference is unavailable. The Drizzle integration suite includes a [database-backed example](../../packages/drizzle/test/postgres.test.ts) that rolls back a batch if any file cannot be claimed.

Ordinary draft saves can hold pending references while files upload. Checkpoint capture and finalization require verification for active, nonempty attachments and fail with `ATTACHMENT_VERIFIER_REQUIRED` if the callback is missing. A verifier gets the target intent and stable paths, including repeat item IDs. Allow the same submission to re-verify its files after a checkpoint. Successful request retries return their stored receipt without claiming files again. Authorize downloads independently, including in reviewer routes that read drafts. Schedule cleanup of abandoned uploads and erased submissions in your application.

## Reuse fields and search a snapshot

Use the tenant library from an authorized authoring service. Publish each entry once, then reuse its exact reference across forms. Save the blueprint in your editor if you want to offer upgrades. Resolving it copies questions and option sets into the definition. A lookup retains a reference to an immutable table in the same tenant.

```ts
const name = await forms.library.publish({
  key: "contactName",
  expectedVersion: 0,
  entry: { kind: "field", field: { type: "text", id: "name", label: "Name", required: true } },
});
const countries = await forms.library.publish({
  key: "countries",
  expectedVersion: 0,
  entry: {
    kind: "options",
    options: [
      { id: "tw", label: "Taiwan" },
      { id: "jp", label: "Japan" },
    ],
  },
});
const cities = await forms.library.publish({
  key: "cities",
  expectedVersion: 0,
  entry: {
    kind: "lookup",
    rows: [
      { id: "tpe", label: "Taipei", parameters: { country: "tw" } },
      { id: "tyo", label: "Tokyo", parameters: { country: "jp" } },
    ],
  },
});
const definition = await forms.library.resolve({
  formatVersion: 2,
  steps: [
    {
      id: "address",
      fields: [
        { type: "library", ref: name, label: "Contact name" },
        { type: "choice", id: "region", label: "Country", options: countries },
        {
          type: "lookup",
          id: "city",
          label: "City",
          source: { id: cities.key, version: cities.version, snapshot: true },
          bindings: [{ field: "region", parameter: "country" }],
        },
      ],
    },
  ],
});
const form = await forms.createForm({ key: "address", definition });
const { ref } = await forms.publish({ form });
const page = await collector.searchLookup({
  target: { form: ref, answers: { region: "tw" } },
  path: ["city"],
  query: "Tai",
});
```

Use `library.list({ after, limit })` to page through keys, `library.get({ key })` to inspect the latest entry and `expectedVersion` to publish its successor. On `STALE_REVISION`, reload and review the competing change. Old forms and drafts keep their pins. The single pre-release v1 migration includes `field_library`. A disposable installation with the previous v1 checksum needs a fresh schema.

Use snapshots only for respondent-visible lists of up to 5,000 unique IDs. All rows share the same parameter names. Bind up to eight parameters to earlier single choices or lookups in the same scope. A child becomes active when its parents have values. Preview reports stale selections as `invalid_lookup`. Checkpoints and finalization verify active snapshot selections automatically.

A session backed by `createFetchCollectorClient` can call `session.searchLookup({ path: ["city"], query: "Tai" })`. Mount the `lookup` collector operation and authorize the target. Restart pagination after edits and ignore obsolete results. For live sources, omit `snapshot`, supply `loadLookup` for search, and recheck authorization, source version and every bound parameter in `verifyLookups`.

## Select a record from an application catalog

Use a `lookup` field for a single selection from a list such as a product catalog or vendor directory. A published revision pins the source ID and version. The respondent can search your authorized endpoint and submit the selected record's ID as a string. Use stable, case-sensitive IDs up to 128 UTF-16 code units with no surrounding whitespace.

```ts
import { createForms, defineForm, FormsError } from "@makerkit/forms";

const definition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "intake",
      fields: [
        {
          id: "vendor",
          type: "lookup",
          label: "Vendor",
          required: true,
          source: { id: "vendorCatalog", version: 1 },
        },
      ],
    },
  ],
});

const forms = createForms({
  store,
  receiptSecret,
  async verifyLookups({ tx, tenantId, collectorId, lookups }) {
    for (const { path, source, selectedId } of lookups) {
      const vendor = await vendorCatalog.findSelectableForShare(tx, {
        tenantId,
        collectorId,
        source,
        id: selectedId,
      });
      if (!vendor) {
        throw new FormsError("INVALID_ANSWERS", "A selected vendor is unavailable.", [
          { code: "invalid_lookup", path },
        ]);
      }
    }
  },
});
```

Pass the authored source from the respondent definition to your search endpoint. Resolve that source on the server using an allowlist. Check the tenant and collector's permission both on search and in the verifier. In the example, `findSelectableForShare` is an application repository method that checks a selectable row while preventing a conflicting change until the transaction finishes. Use the native transaction to batch and validate the selected IDs.

Previews check shape and evaluate rules such as presence and equality. They do not query the catalog. A checkpoint verifies selections in its captured prefix, and finalization verifies every active selection. Ordinary drafts can retain selections that need correction. If an active selection has no registered verifier, the write fails with `LOOKUP_VERIFIER_REQUIRED`. Successful retries reuse the receipt without consulting the catalog again.

The response stores the selected ID. Use the pinned definition to resolve its source in historical reads. When an exact label or catalog price must survive later changes, save that value under the submission reference inside the verifier or an acceptance policy.

### Collect several records

Use `multi_lookup` for an unordered set of distinct record IDs from the same source. Set `maxSelections` to cap the list at 1–50 records, or omit it to allow 50. An optional `minSelections` applies when completing the field. Drafts can save below that minimum.

```ts
const products = {
  id: "products",
  type: "multi_lookup",
  label: "Quote products",
  source: { id: "productCatalog", version: 1 },
  minSelections: 1,
  maxSelections: 10,
} as const;

const upgradeNotes = {
  id: "upgradeNotes",
  type: "text",
  label: "Upgrade notes",
  visibleWhen: { op: "includes", field: "products", value: "SKU:upgrade" },
} as const;

session.setAnswer(products.id, ["42", "SKU:upgrade"]);
```

The verifier receives one reference per selected ID. Entries for the same field share its stable path, including inside repeat rows. Batch catalog reads by source and version in the verifier. The SDK sorts IDs before storing them and computing the request fingerprint, so an exact retry can list the same IDs in a different order.

## Register a custom field

Register an extension when you create the service, then refer to its ID and version in a published definition. A custom field can appear in a step or inside a repeat.

```ts
import { createForms } from "@makerkit/forms";

const forms = createForms({
  store,
  receiptSecret,
  customFields: [
    {
      id: "postal-code",
      version: 1,
      validateConfig: (config) => config === "US",
      normalize({ value }) {
        if (typeof value !== "string") return { ok: false };
        const zip = value.trim();
        if (!/^[0-9]{5}$/.test(zip)) return { ok: false };
        return { ok: true, value: zip };
      },
    },
  ],
});

const field = {
  type: "custom",
  id: "shipping_zip",
  label: "Shipping ZIP code",
  extension: "postal-code",
  version: 1,
  config: "US",
} as const;

const answers = { shipping_zip: { type: "custom", value: " 90210 " } } as const;
```

Each config and value is bounded JSON. Config is visible in the respondent definition. The extension runs synchronously and must be deterministic. It must accept its own normalized output unchanged because Forms also validates retained draft answers. Keep external work in the application. The normalized value is what Forms stores. Conditions and formulas continue to reference supported built-in values.

Deploy each extension version wherever Forms publishes definitions or collects answers before referencing it. Keep versions registered while their drafts can still be edited or finalized. Historical reads and matching receipt replays can succeed without the old extension. Operations that need a missing version report `UNSUPPORTED_DEFINITION`.

## Collect exact decimal values

Declare a `decimal` field with a precision of 1–38 and a scale from zero to that precision. Send decimal answers and rule operands as strings.

```ts
const field = {
  id: "notional",
  type: "decimal",
  label: "Notional",
  precision: 24,
  scale: 4,
  required: true,
} as const;

const answers = { notional: "9007199254740993.125" };
const needsReview = { op: "gt", field: "notional", value: "9007199254740993.1" } as const;
```

The stored value has exactly the declared scale, such as `"9007199254740993.1250"`. Excess digits, exponent notation, and JavaScript numbers are rejected. Comparisons on decimal fields use exact arithmetic. The request fingerprint still identifies the submitted string, so keep its representation the same on a retry. Apply trading decisions and enforce product-specific constraints in your application.

Use `calculated_decimal` for derived decimal values. Its formula accepts decimal string literals, earlier decimal fields, sums of decimal fields in repeats, and addition, subtraction, or multiplication. Intermediate results are exact. If the output cannot fit the declared precision and scale without rounding, finalization reports `calculation_out_of_range`. The draft preview appears in `decimalCalculations`, and finalization stores the derived value in the submission. Decimal calculations can drive conditions and later decimal formulas.

### Divide and round explicitly

Use `divide` and `round` with an explicit result `scale` and `rounding` mode. This formula computes a monthly amount from an earlier exact total and annual rate.

```ts
import type { CalculatedDecimalField } from "@makerkit/forms";

const monthlyAmount = {
  id: "monthlyAmount",
  type: "calculated_decimal",
  label: "Monthly amount",
  precision: 21,
  scale: 2,
  formula: {
    op: "divide",
    left: {
      op: "multiply",
      left: { op: "field", field: "totalNotional" },
      right: { op: "field", field: "annualRate" },
    },
    right: { op: "value", value: "12" },
    scale: 2,
    rounding: "half_even",
  },
} satisfies CalculatedDecimalField;
```

Each node rounds at its own scale from zero to 38. `half_even` handles ties by rounding to an even final digit. `half_up` rounds ties away from zero. Other modes are `toward_zero`, `floor`, `ceiling`, and `exact`. Division by zero or a discarded nonzero remainder in `exact` mode reports `calculation_out_of_range`. The field's final precision and scale still apply.

## Calculate an answer

Add a `calculated` field to a version 2 step. Put it after its inputs. For example, if each item in the `tables` repeat has a numeric `seats` field, add two staff seats to the sum.

```ts
const totalSeats = {
  id: "totalSeats",
  label: "Seats including staff",
  type: "calculated",
  formula: {
    op: "add",
    left: { op: "sum", group: "tables", field: "seats" },
    right: { op: "value", value: 2 },
  },
};
```

Use `value` for a numeric constant, `field` for an earlier numeric answer or calculation, and `sum` for a numeric field across an earlier repeating group. Numeric binary operations are `add`, `subtract`, `multiply`, `divide` and `modulo`. Division and remainder by zero are out of range. Unary operations take a `value` formula. Use `abs`, `floor`, `ceiling` or `round` (nearest integer, ties toward positive infinity). Decimal formulas support exact `abs` and `modulo`, and require an explicit scale and rounding mode for division and rounding. Formulas and conditions can use the result of an earlier calculation.

### Choose a calculation with a condition

Use `if` with the same condition syntax as branching. This example applies an exact rate only when an earlier answer opts in.

```ts
import type { DecimalFormula } from "@makerkit/forms";

const rate = {
  op: "if",
  when: { field: "includeFee", equals: true },
  value: { op: "value", value: "0.025" },
  otherwise: { op: "value", value: "0" },
} satisfies DecimalFormula;
```

When previewing private scores with projected custom fields, pass the same registry used for validation to `evaluatePrivateScores(definition, answers, { customFields })`. This normalizes raw values before conditions and calculations run. Rejected projections stay out of the calculation. Use the stored scores for finalized responses.

An unresolved condition leaves the calculation incomplete. Use `present` when a missing answer should select a branch explicitly. Publication validates both branches, and evaluation runs only the selected branch. This also works in numeric formulas and private scores.

Use `{ op: "text_length", field: "notes" }` for a Unicode code point count and `{ op: "days_between", start: "arrival", end: "departure" }` for the signed number of calendar days between date fields. These numeric results are independent of host locale and time zone.

For numeric and decimal formulas, `{ op: "coalesce", values: [first, second, third] }` selects the first available value. Zero counts. Overflow stops evaluation. With `{ op: "switch", cases: [{ when, value }], otherwise }`, the first true condition wins. An unresolved condition stops evaluation and only the selected formula runs.

### Calculate per row

Place a `calculated` or `calculated_decimal` field after its operands inside `repeat.fields`. For an invoice, multiply two decimal operands with `{ op: "multiply", left: { op: "field", field: "price" }, right: { op: "field", field: "quantity" } }`. A later form-level formula can use `{ op: "sum", group: "lines", field: "subtotal" }`. A row formula reads earlier operands in its own row. Aggregates belong at form level. This ordering prevents cycles.

Row progress carries `calculations` and `decimalCalculations` at the stable item path. Drafts contain writable answers only. Finalization stores active computed values in each row. Include these fields in the expanded row budget. When reopening finalized answers, use `source: "finalized"` with `evaluateProgress`.

Use `min`, `max`, `average` or `distinct_count` with the same group, field and optional `where` as a sum. Distinct counts accept scalar fields. Empty groups yield zero distinct values and leave extrema and averages incomplete. Decimal averages are exact. For a nonterminating mean, divide the filtered sum by the matching count with a declared rounding mode.

### Sum through nested repeats

For a term sheet with `allocations` inside each row of `legs`, give `sum` the full path from the top-level group to the group containing `notional`.

```ts
import type { CalculatedDecimalField } from "@makerkit/forms";

const totalNotional = {
  id: "totalNotional",
  type: "calculated_decimal",
  label: "Total notional",
  precision: 22,
  scale: 2,
  formula: { op: "sum", group: ["legs", "allocations"], field: "notional" },
} satisfies CalculatedDecimalField;
```

Use a string for a direct group or an array for up to three levels. The sum traverses active groups in row order and skips hidden values. An empty list contributes zero. An active list or target value that is missing leaves the result incomplete. These rules apply to numbers, exact decimals, and numeric private scores.

Add `where` to total only matching rows without hiding any answers. For example, use `{ field: "book", equals: "A" }` to total Book A. The rule sees the active values in the innermost row. It can also reference the immediate parent, earlier active form answers, or trusted context. A false rule skips the row. An unresolved rule or a missing value on a matching row leaves the sum incomplete. Use an explicit `present` check if a missing selector should exclude the row.

Use `count` when the number of matching rows matters. Omit the amount field. This example counts Book A allocations across all legs.

```ts
const bookACount = {
  op: "count",
  group: ["legs", "allocations"],
  where: { field: "book", equals: "A" },
} as const;
```

The count works in numeric and exact decimal formulas and in numeric private scores. Use it to check how many entries qualify or as an exact divisor. An empty list yields zero. A missing active list or unresolved filter leaves the count incomplete.

The server computes previews in `collector.getProgress(submissionId).calculations` when the inputs are available. Drafts store the original answers. Finalization recomputes active formulas, stores their results, and rejects any active formula with missing inputs or a nonfinite result.

Keep calculated IDs out of submit payloads. Formula literals and results are visible to respondents through the definition and progress APIs, respectively. Numeric formulas use JavaScript numbers. Use a calculated decimal field for exact arithmetic and explicit rounding.

Use `{ op: "fallback", value, otherwise }` to provide an alternate formula when the primary expression has a missing or inactive input. Supply both operands as formulas. The fallback is lazy and preserves a valid zero. It does not mask overflow or a decimal result that requires rounding.

## Build a quiz with private scoring

Create and publish from a trusted server endpoint. The answer key is part of the private authoring definition.

```ts
const quiz = await forms.createForm({
  key: "orientation",
  definition: {
    formatVersion: 2,
    steps: [
      {
        id: "quiz",
        fields: [
          {
            id: "safety",
            label: "Where do you report a safety issue?",
            type: "choice",
            required: true,
            options: [
              { id: "portal", label: "Safety portal" },
              { id: "news", label: "Company newsletter" },
            ],
          },
        ],
      },
    ],
    privateScores: [{ id: "points", formula: { op: "match", field: "safety", equals: "portal" } }],
    outcomes: [
      { id: "pass", label: "Passed" },
      { id: "review", label: "Review the material" },
    ],
    defaultOutcome: "review",
    privateOutcomeRules: [{ when: { op: "gte", field: "points", value: 1 }, outcomeId: "pass" }],
  },
});

await forms.publish({ form: quiz });
```

Render using `getPublishedForm` or `getRespondentDefinition`. The publish response also uses the respondent view. Authorized authoring and review endpoints can read the full definition using `getRevisionForReview`. The collector submits the selected option ID, such as `{ safety: "portal" }`. The private `match` operation produces one point for a match and zero for a different answer. Combine it with arithmetic or refer to earlier scores.

Use `forms.getSubmissionForReview(id)` from an endpoint that authorizes the reviewer against the tenant. The acceptance policy also receives a read-only score map inside the finalization transaction. Keep application refusals and messages independent of the score unless your product deliberately reveals feedback. Respondent definitions, progress, receipts, and submission reads exclude the score. Missing inputs and nonfinite results leave the affected score unset.

When `privateOutcomeRules` are present, the first rule that matches a private score selects the final ending. If no rule matches, the public branch ending or default applies. Show the `outcomeId` returned by finalization to the respondent. The selected ending is visible feedback. Your app controls attempt limits and access to results. Respondent definitions omit the rules and evaluation thresholds. Server draft progress withholds the ending until finalization, and a local preview of the public definition can only compute the public fallback.

Private score formulas can branch on scores declared earlier in `privateScores`. For example, a bonus formula can use `{ op: "gte", field: "points", value: 5 }` as its `if.when` condition.

For an authorized editor preview, pass the full definition to `validateFinalAnswers()` for the final ending or `evaluateFinalResult()` from `@makerkit/forms-core` if the editor also needs the private score map.

## Projecting custom scalar answers

Set a custom field's `projection` to `"number"`, `"text"` or `"boolean"` to
declare the exact normalized value type. A mismatch fails validation. The
answer stays wrapped as `{ type: "custom", value }`, including in repeats and
review rows. Literal definitions narrow `AnswersFor` accordingly. Conditions
and calculations can consume the projected scalar. Without a projection the
extension remains opaque to the evaluator. Register the same extension versions
on the service and in local evaluators before using them in a publication.

The optional `domainFields` array includes version 1 extensions with null config.
`percentage` accepts numbers from 0 through 100. `phone_e164` removes spaces,
parentheses and hyphens before checking international number syntax.
`country_code` and `currency_code` uppercase two and three ASCII letters
respectively. These check syntax only. Use an authoritative lookup when
membership matters.

`exportAnswerSchema(definition, registry)` returns a checked JSON Schema
2020-12 document for normalized writable draft shapes. It omits calculations,
private scoring, context and extension configuration. Routes, requiredness,
UTF-16 length checks, cross-field validation and custom normalization still run
through Forms. Keep the definition or template as the portable source of truth.
