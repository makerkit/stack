# @makerkit/forms

![MakerKit Forms · @makerkit/forms](../../../../docs/artwork/forms/forms-wide.svg)

The server API for publishing revisions, saving drafts, and finalizing submissions. Applications resolve authorized tenant and collector identities before constructing a scoped client. See the [workspace guide](../../README.md) for setup, and its section on [committing application writes with a submission](../../README.md#commit-application-writes-with-a-submission) for transaction composition.

```ts
import { createForms, defineForm } from "@makerkit/forms";
import type { FormsStore } from "@makerkit/forms";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

const contact = defineForm({
  formatVersion: 1,
  fields: [{ id: "email", label: "Work email", type: "email", required: true }],
});

// `store` comes from postgresFormsStore in @makerkit/forms-postgres or drizzleFormsStore in
// @makerkit/forms-drizzle. Resolve both IDs from your authenticated session.
export async function publishAndSubmit(
  store: FormsStore<SqlExecutor>,
  tenantId: string,
  collectorId: string,
) {
  const service = createForms({ store, receiptSecret: process.env.FORMS_RECEIPT_SECRET ?? "" });
  const forms = service.forTenant(tenantId);

  const form = await forms.createForm({ key: "contact", definition: contact });
  const published = await forms.publish({ form });

  const receipt = await forms.forCollector(collectorId).submit({
    form: published.ref,
    intent: "finalize",
    answers: { email: "alex@example.com" },
    idempotencyKey: crypto.randomUUID(),
  });
  return receipt.status; // "finalized"
}
```

`@makerkit/forms/http` exports `createSubmitHandler`, a Fetch API handler for the submit endpoint the browser client calls. `@makerkit/forms/errors` exports `FormsError` and `isFormsError` without the service, so browser code such as `@makerkit/forms-client` can throw and test the same error class.
