# Makerkit Forms

![MakerKit Forms · @makerkit/forms](../../docs/artwork/forms/forms-wide.svg)

A TypeScript backend for publishing form definitions and collecting submissions in a customer-owned PostgreSQL database. Field types are `text`, `number`, `boolean`, `choice`, `multi_choice`, `decimal`, `email`, `url`, `date`, `time`, `rating`, `attachment`, `lookup`, `multi_lookup`, `calculated`, `calculated_decimal`, `repeat` groups, and registered `custom` fields. The library also supports conditional steps, draft saves, and atomic finalization.

**Requirements.** PostgreSQL 16 or later; the integration suite is verified on PostgreSQL 16 and CI runs it on PostgreSQL 18. Finalization under the single-response or collector-capacity policy must run at `READ COMMITTED`, the PostgreSQL default. Under any other isolation level those policies throw `UNSUPPORTED_TRANSACTION_ISOLATION`.

## Application workflow

Use `@makerkit/forms` for server-side authoring, publishing and collection. Store data through `@makerkit/forms-postgres` with node-postgres or postgres.js, or through `@makerkit/forms-drizzle` when your application uses Drizzle. Both can [join your application's transactions](#commit-application-writes-with-a-submission). Use `@makerkit/forms-client` to build a renderer from a published definition.

| Package                                                               | Use it for                                                                                                                                        |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@makerkit/forms`](packages/forms/README.md)                         | The service: authoring, publication, collection, review, and erasure. `@makerkit/forms/http` adds the submit handler.                             |
| [`@makerkit/forms-postgres`](packages/postgres/README.md)             | Migrations and the PostgreSQL store over node-postgres or postgres.js.                                                                            |
| [`@makerkit/forms-drizzle`](packages/drizzle/README.md)               | The same store over your Drizzle database and its transactions.                                                                                   |
| [`@makerkit/forms-client`](packages/client/README.md)                 | Headless browser sessions for a respondent renderer, and an authoring entry point for a form builder.                                             |
| [`@makerkit/forms-core`](packages/core/README.md)                     | Definition and answer validation with no storage. `@makerkit/forms` re-exports `defineForm`, `formatIssue`, and the definition editing functions. |
| [`@makerkit/forms-yjs`](packages/yjs/README.md)                       | Shared editing of a form definition in a Yjs document.                                                                                            |
| [`@makerkit/forms-yjs-cloudflare`](packages/yjs-cloudflare/README.md) | A Cloudflare Durable Object room for that Yjs draft.                                                                                              |
| [`@makerkit/forms-testing`](packages/testing/README.md)               | `createTestForms()` on in-process PGlite for unit tests.                                                                                          |

Publish before collecting answers. Resolve tenant and collector identity on the server, keep the receipt secret there, and reuse the same idempotency key when retrying a submission. The [reference workflows](docs/reference-workflows.md) show policies, permissions, and post-submission jobs.

## First 10 minutes

This path takes a fresh PostgreSQL database to a finalized submission with node-postgres. The [recipes](#recipes) cover Drizzle, drafts, policies, and everything else.

### 1. Install

```sh
pnpm add @makerkit/forms @makerkit/forms-postgres @makerkit/stack-kit pg
```

### 2. Migrate

Forms owns its tables in one PostgreSQL schema, `forms` by default. `migrateForms` creates the schema, applies the pending migrations once under a lock, and records them. Choose the tenant ID column type, `uuid`, `text`, or `bigint`, to match your tenant table and keep it for the lifetime of the installation.

<!-- snippet:reset -->

```ts
import { createForms } from "@makerkit/forms";
import { migrateForms, postgresFormsStore } from "@makerkit/forms-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const executor = fromPg(pool);
await migrateForms({ executor, tenantIdType: "uuid" });

const store = postgresFormsStore(executor, { tenantIdType: "uuid" });
await store.checkSchema();

const service = createForms({
  store,
  // A high-entropy secret of at least 32 bytes, the same on every instance.
  receiptSecret: process.env.FORMS_RECEIPT_SECRET ?? "",
});
```

`migrateForms` applies `formsMigrations(tenantIdType)` with `migrate` from `@makerkit/stack-kit/sql` (the kit), which records applied versions and checksums in its ledger. Run it as a step of your existing migration tool rather than copying the SQL. It refuses with `SCHEMA_MISMATCH` to change the tenant type of an existing installation. Pass `schema` to both `migrateForms` and the store to install somewhere other than `forms`.

`store.checkSchema()` reads that ledger and throws when the installation is missing, was installed for another tenant type, or has pending migrations, so a misconfigured service fails at startup.

`receiptSecret` signs idempotency receipts, pagination cursors, and finalization preview tokens. `createForms` throws when it is shorter than 32 bytes. The [setup recipe](docs/recipes/setup.md#connect-a-store) covers rotation.

### 3. Define

`defineForm` validates the definition when the module loads and keeps its field and option IDs as literal types, so a typo in a condition or an answer fails to compile. A reference must name a field (or, with `source: "context"`, a context field), not a step or option, and a reference typed as plain `string` fails to compile because it cannot be checked.

<!-- snippet:preamble -->

```ts
import { defineForm } from "@makerkit/forms";

export const contact = defineForm({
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
```

The remaining examples run in your request handlers. They use `contact` from this step, the `executor`, `store`, and `service` from step 2, and IDs your application resolved on the server:

<!-- snippet:preamble -->

```ts
import type { FormsService } from "@makerkit/forms";
import type { PostgresFormsStore } from "@makerkit/forms-postgres";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

declare const executor: TransactionalSqlExecutor;
declare const store: PostgresFormsStore<SqlExecutor>;
declare const service: FormsService<SqlExecutor>;
declare const tenantId: string, collectorId: string;
```

### 4. Publish

Authorize the administrator for the tenant, then create the form and publish a revision. Respondents always submit against a pinned revision.

```ts
const forms = service.forTenant(tenantId);
const form = await forms.createForm({ key: "contact", definition: contact });
const published = await forms.publish({ form });
console.log(published.ref); // { id, revisionId }
```

`published.ref` is a `PublishedRef`. Its `id` identifies the form and its `revisionId` identifies this published revision. When a service method takes a `formId` argument, pass `ref.id`. Keep both values when sending a published reference back to the SDK. Publishing an edited definition creates a new revision, and drafts stay on the revision they started with.

### 5. Submit

Resolve the tenant and collector from your authenticated session, never from the request body. `SubmitRequestFor<typeof contact>` checks the field and option IDs in `answers` at compile time, and `submit` validates them again against the published revision.

```ts
import type { SubmitRequestFor } from "@makerkit/forms";

const forms = service.forTenant(tenantId);
const published = await forms.getPublishedForm("contact");
if (!published) throw new Error("Publish the contact form first");

const request = {
  form: published.ref,
  intent: "finalize",
  answers: { email: "alex@example.com", topic: "sales" },
  // One key per command. Keep it and send the same key when you retry.
  idempotencyKey: crypto.randomUUID(),
} satisfies SubmitRequestFor<typeof contact>;

const receipt = await forms.forCollector(collectorId).submit(request);
console.log(receipt.status, receipt.replayed); // "finalized" false
console.log(receipt.submission); // { id, version }
```

A retry of the same request with the same key returns the original receipt with `replayed: true` and writes nothing. A different request under the same key throws `IDEMPOTENCY_CONFLICT`. Receipts are kept for 24 hours unless you set `receiptSeconds`.

Use `intent: "save"` to store a draft that may still miss required answers. The [collecting recipe](docs/recipes/collecting.md#save-resume-and-finalize-a-draft) shows saving, resuming, and finalizing a draft.

## Accept submissions over HTTP

`createSubmitHandler` from `@makerkit/forms/http` returns a `(request: Request) => Promise<Response>` function, so it mounts as a `POST` route in any framework that uses the Fetch API. It authenticates through `resolveContext`, bounds and parses the JSON body, calls `submit`, and answers in the shape [`@makerkit/forms-client`](packages/client/README.md) expects.

```ts
import { createSubmitHandler } from "@makerkit/forms/http";

declare function authenticate(request: Request): Promise<{ orgId: string; userId: string } | null>;

export const handleSubmit = createSubmitHandler({
  forms: service,
  resolveContext: async (request) => {
    const user = await authenticate(request);
    return user ? { tenantId: user.orgId, collectorId: user.userId } : null;
  },
  onError: (error) => console.error("Form submission failed", error),
});
```

| Option                    | Purpose                                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `forms`                   | The service from `createForms`.                                                                                                                                                                                          |
| `resolveContext(request)` | Returns `{ tenantId, collectorId }` from the authenticated request, or `null` to answer 401. Add `start: { context }` to supply server context when a submission starts. Throw a `Response` to answer with it unchanged. |
| `submit(call)`            | Optional. Replaces the default `forTenant(tenantId).forCollector(collectorId).submit(command)`, for example to submit inside your own transaction.                                                                       |
| `maxBodyBytes`            | Optional. Largest accepted body. Defaults to 256 KiB.                                                                                                                                                                    |
| `onError(error)`          | Optional. Receives every error that becomes a 500, for logging. The response never includes the error.                                                                                                                   |

The response body is `{ kind: "committed", receipt }` or `{ kind: "rejected", problem: { code, issues?, reason? } }`.

| Status | `problem.code`                                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | None. The body carries the receipt.                                                                                                               |
| 400    | `INVALID_REQUEST`, `UNSUPPORTED_DEFINITION`                                                                                                       |
| 401    | `UNAUTHENTICATED`                                                                                                                                 |
| 404    | `NOT_FOUND`                                                                                                                                       |
| 405    | `METHOD_NOT_ALLOWED`                                                                                                                              |
| 409    | `STALE_REVISION`, `PREVIEW_MISMATCH`, `SUBMISSION_FINALIZED`, `CHECKPOINT_ALREADY_CAPTURED`, `SUBMISSION_ALREADY_AMENDED`, `IDEMPOTENCY_CONFLICT` |
| 410    | `COLLECTION_CLOSED`, `SUBMISSION_ERASED`, `SUBMISSION_WINDOW_EXPIRED`                                                                             |
| 413    | `PAYLOAD_TOO_LARGE`                                                                                                                               |
| 415    | `UNSUPPORTED_MEDIA_TYPE`                                                                                                                          |
| 422    | `INVALID_ANSWERS`, `INVALID_CONTEXT`, `ACCEPTANCE_REFUSED`                                                                                        |
| 500    | None. Every other error, including a database failure. The client retries with the same idempotency key.                                          |

## Commit application writes with a submission

Each service call runs in its own transaction unless you join one of yours. Forms offers two ways to make application writes commit or roll back together with a submission.

### Join a host transaction

Call `inTransaction(tx)` with the executor your `executor.transaction` callback receives. It returns the same tenant client bound to that transaction. This example enqueues follow-up work only when the finalization is new, because a replay already committed its job.

```ts
const receipt = await executor.transaction(async (tx) => {
  const forms = service.forTenant(tenantId).inTransaction(tx);
  const published = await forms.getPublishedForm("contact");
  if (!published) throw new Error("Publish the contact form first");

  const receipt = await forms.forCollector(collectorId).submit({
    form: published.ref,
    intent: "finalize",
    answers: { email: "alex@example.com", topic: "support" },
    idempotencyKey: crypto.randomUUID(),
  });

  if (receipt.status === "finalized" && !receipt.replayed) {
    await tx.query("INSERT INTO follow_up (tenant_id, submission_id) VALUES ($1, $2)", [
      tenantId,
      receipt.submission.id,
    ]);
  }
  return receipt;
});
```

- Use the bound client only while the transaction is open, and await each Forms call before starting the next. Overlapping calls throw `TRANSACTION_BUSY`.
- A joined `submit` runs in a savepoint. When it throws, its own writes roll back and your transaction stays usable. Let the error escape the callback to roll back everything.
- Passing the root executor instead of `tx` throws `INVALID_REQUEST` with `details: { path: "tx", reason: "not_a_transaction" }`.
- With [`@makerkit/forms-drizzle`](packages/drizzle/README.md), `tx` is the transaction Drizzle passes to `db.transaction`.

### Run an acceptance policy during finalization

An acceptance policy is an object with an `id`, a `version`, and an `accept` callback. Register it with `createForms` and bind it to a form. Forms calls `accept` inside the finalization transaction, after it has validated and written the answers and before it writes the receipt. Draft saves do not call it. Throw `AcceptanceRefused` to refuse with a reason the respondent's client can read. Any error thrown from `accept` rolls the finalization back.

```ts
import { AcceptanceRefused, createForms } from "@makerkit/forms";
import type { AcceptancePolicy } from "@makerkit/forms";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

const reviewPolicy: AcceptancePolicy<SqlExecutor> = {
  id: "contact-review",
  version: 1,
  async accept({ tx, tenantId, submission }) {
    const blocked = await tx.query(
      "SELECT 1 FROM blocked_sender WHERE tenant_id = $1 AND email = $2",
      [tenantId, submission.answers.email],
    );
    if (blocked.rows.length > 0) throw new AcceptanceRefused("SENDER_BLOCKED");

    await tx.query("INSERT INTO review_task (tenant_id, submission_id) VALUES ($1, $2)", [
      tenantId,
      submission.ref.id,
    ]);
  },
};

const service = createForms({
  store,
  receiptSecret: process.env.FORMS_RECEIPT_SECRET ?? "",
  policies: [reviewPolicy],
});

const forms = service.forTenant(tenantId);
const form = await forms.createForm({
  key: "contact",
  definition: contact,
  policy: { id: reviewPolicy.id, version: reviewPolicy.version },
});
await forms.publish({ form });
```

A refusal reaches the caller as `FormsError` with code `ACCEPTANCE_REFUSED`; `error instanceof AcceptanceRefused` exposes its `reason`. Finalizing a form whose policy is not registered throws `UNSUPPORTED_POLICY`, so deploy a policy everywhere before binding it. The built-in [single-response](docs/recipes/collecting.md#allow-one-response-per-collector) and [collector-capacity](docs/recipes/collecting.md#limit-collection-to-a-fixed-number-of-people) policies cover the common limits.

## Errors

Expected refusals throw `FormsError` with a stable `code`. Test them with `isFormsError(error, code?)`, which also recognizes an error from another loaded copy of the package. For `INVALID_ANSWERS`, `INVALID_DEFINITION`, and `INVALID_CONTEXT`, `error.issues` lists each problem by `path` and `code`, never by value. `formatIssue(issue)` words an issue for people, in English unless you pass your own messages.

```ts
import { formatIssue, isFormsError } from "@makerkit/forms";
import { isPostgresStorageError } from "@makerkit/forms-postgres";

const forms = service.forTenant(tenantId);
const published = await forms.getPublishedForm("contact");
if (!published) throw new Error("Publish the contact form first");

try {
  await forms.forCollector(collectorId).submit({
    form: published.ref,
    intent: "finalize",
    answers: { topic: "sales" }, // The required email is missing.
    idempotencyKey: crypto.randomUUID(),
  });
} catch (error) {
  if (isFormsError(error, "INVALID_ANSWERS")) {
    for (const issue of error.issues) {
      console.log(issue.path, issue.code, formatIssue(issue));
      // ["email"] "required" "This field is required."
    }
  } else if (isFormsError(error, "STALE_REVISION")) {
    // Another write changed the draft. Reload it and ask the respondent to review.
  } else if (isPostgresStorageError(error) && error.retryable) {
    // A serialization failure or deadlock. Retry with the same idempotency key.
  } else {
    throw error;
  }
}
```

A PostgreSQL failure throws `PostgresStorageError` from `@makerkit/forms-postgres` with code `STORAGE_FAILURE`. Its `details` hold the `operation` and, when PostgreSQL reported one, the `sqlState`, and `retryable` is true for serialization failures and deadlocks. The driver's error is kept as `cause` for server logs and left out of `toJSON()`.

| `FormsError` code                                          | Thrown when                                                                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `INVALID_REQUEST`                                          | A command, ID, option, or tenant ID has the wrong shape.                                                                 |
| `INVALID_DEFINITION`                                       | A definition passed to the service fails validation.                                                                     |
| `INVALID_ANSWERS`                                          | Answers fail validation against the pinned revision.                                                                     |
| `INVALID_CONTEXT`                                          | Server context is malformed, fails validation, or is supplied after a submission has started.                            |
| `NOT_FOUND`                                                | The form, revision, or submission does not exist in this tenant and collector scope.                                     |
| `FORM_KEY_TAKEN`                                           | `createForm` reuses a key that exists in the tenant.                                                                     |
| `STALE_REVISION`                                           | A draft, editable definition, or live revision changed since the reference you sent.                                     |
| `PUBLICATION_CONFLICT`                                     | A publication is retried with different settings or a different definition, or its ID is in use.                         |
| `COLLECTION_CLOSED`                                        | The revision no longer accepts this write.                                                                               |
| `SUBMISSION_FINALIZED`                                     | A write targets a submission that is already finalized.                                                                  |
| `IDEMPOTENCY_CONFLICT`                                     | An idempotency key is reused for a different request.                                                                    |
| `SUBMISSION_ERASED`                                        | A retry would recreate a submission that was erased or discarded.                                                        |
| `SUBMISSION_WINDOW_EXPIRED`                                | `requestExpiresAt` has passed and no receipt exists, so the outcome is unknown.                                          |
| `PREVIEW_MISMATCH`                                         | The final answers differ from those bound to `expectedPreviewToken`.                                                     |
| `CHECKPOINT_ALREADY_CAPTURED`                              | Another request already captured this checkpoint step on the submission.                                                 |
| `SUBMISSION_ALREADY_AMENDED`                               | The submission named by `amendsSubmissionId` already has a successor.                                                    |
| `ACCEPTANCE_REFUSED`                                       | An acceptance policy or a verifier threw `AcceptanceRefused`.                                                            |
| `UNSUPPORTED_POLICY`                                       | A form is bound to a policy that this service did not register.                                                          |
| `ATTACHMENT_VERIFIER_REQUIRED`, `LOOKUP_VERIFIER_REQUIRED` | Answers reference files or live lookup records and `createForms` has no `verifyAttachments` or `verifyLookups`.          |
| `UNSUPPORTED_DEFINITION`                                   | A stored definition fails validation in this deployment, for example because a custom field extension is not registered. |
| `EXTENSION_FAILED`                                         | A custom field extension threw.                                                                                          |
| `TRANSACTION_BUSY`                                         | Two Forms calls overlap on one joined transaction.                                                                       |
| `UNSUPPORTED_TRANSACTION_ISOLATION`                        | A single-response or collector-capacity policy runs outside `READ COMMITTED`.                                            |
| `UNSUPPORTED_STORE_FEATURE`                                | A custom store lacks an optional method the operation needs.                                                             |
| `SCHEMA_MISMATCH`                                          | `migrateForms` or `checkSchema()` finds a missing installation or another tenant type; see `details.reason`.             |

## Testing

Test helpers ship as a separate package, `@makerkit/forms-testing`, because they need `@electric-sql/pglite` as a peer dependency, which production installs should not pull in. Its `createTestForms()` runs the real migrations on an in-process PGlite database, so your unit tests need no Docker. The [package README](packages/testing/README.md) has a complete test and the options.

```ts
import { createTestForms } from "@makerkit/forms-testing";

const testForms = await createTestForms();
const forms = testForms.forms.forTenant("org_1");
await testForms.close();
```

## Recipes

| Recipe                                                           | Covers                                                                                                                                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Set up the store and receipt keys](docs/recipes/setup.md)       | Connect Forms to your PostgreSQL database, check the installed schema, and rotate the receipt secret.                                                                         |
| [Author, edit, and restore forms](docs/recipes/authoring.md)     | Type-check forms defined in code, read the catalog, edit definitions with version checks, and restore earlier revisions.                                                      |
| [Publish and collect submissions](docs/recipes/collecting.md)    | Publish revisions, submit with idempotency, save and resume drafts, limit responses, capture checkpoints, and amend finalized submissions.                                    |
| [Collect one question at a time](docs/recipes/conversational.md) | Group and shuffle questions, resume a route, recall earlier answers, translate copy and measure visits.                                                                       |
| [Branch, end, and edit definitions](docs/recipes/definitions.md) | Route between steps, end with named outcomes, and run the pure editor operations a visual builder needs.                                                                      |
| [Fields, rules, and calculations](docs/recipes/fields.md)        | Server context, hidden fields, formatted answers, constraints, repeat groups, attachments, catalog lookups, custom fields, exact decimals, calculations, and private scoring. |
| [Review, export, and erase submissions](docs/recipes/review.md)  | List and filter submissions for review, measure a revision's funnel, export responses, and erase submissions and receipts.                                                    |

The [reference workflows](docs/reference-workflows.md) show policies, permissions, and post-submission jobs end to end.

## Development

See the [headless release checks](docs/release-checks.md) for the package contracts, compatibility policy, and repeatable load measurements.

Use Node 24 and the pnpm version pinned in Stack’s root manifest. Run these commands from the Forms directory inside Stack.

```sh
pnpm install --frozen-lockfile
pnpm ready
docker compose up -d
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms pnpm --filter @makerkit/forms-drizzle test:integration
```

Run the packed consumer smoke test against the same disposable database.

```sh
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms pnpm test:consumer
```

This builds and installs the Forms npm tarballs, including `@makerkit/forms-testing` with its peers, in a temporary project, compiles a strict ESM TypeScript consumer, and runs it with both Drizzle and node-postgres and once with `createTestForms` on PGlite. Pass `--offline` when the pnpm cache already contains the peers. CI runs this separately from the workspace integration tests.

Run integration tests against a disposable database. The tests install Forms into a schema unique to each run, `forms_it_<random>`, and drop it afterwards. Run `pnpm api-report` after intentional public API changes.
