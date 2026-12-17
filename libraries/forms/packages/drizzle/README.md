# @makerkit/forms-drizzle

The Drizzle adapter for [`@makerkit/forms`](../../README.md). Use `drizzleFormsStore(db, { tenantIdType, schema? })` to pass an application-owned PostgreSQL Drizzle database to the forms service. Install the schema first with `migrateForms` from [`@makerkit/forms-postgres`](../postgres/README.md). The integration tests use node-postgres and postgres.js on PostgreSQL 16 and 18.

```sh
pnpm add @makerkit/forms @makerkit/forms-drizzle @makerkit/forms-postgres @makerkit/stack-kit drizzle-orm pg
```

```ts
import { createForms } from "@makerkit/forms";
import { drizzleFormsStore } from "@makerkit/forms-drizzle";
import { migrateForms } from "@makerkit/forms-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await migrateForms({ executor: fromPg(pool), tenantIdType: "uuid" });

const db = drizzle(pool);
const store = drizzleFormsStore(db, { tenantIdType: "uuid" });
await store.checkSchema();

const service = createForms({
  store,
  // A high-entropy secret of at least 32 bytes, the same on every instance.
  receiptSecret: process.env.FORMS_RECEIPT_SECRET ?? "",
});

// Submit and enqueue follow-up work in one Drizzle transaction. Resolve both IDs from
// your authenticated session.
export async function submitContact(tenantId: string, collectorId: string) {
  return db.transaction(async (tx) => {
    const forms = service.forTenant(tenantId).inTransaction(tx);
    const published = await forms.getPublishedForm("contact");
    if (!published) throw new Error("Publish the contact form first");

    const receipt = await forms.forCollector(collectorId).submit({
      form: published.ref,
      intent: "finalize",
      answers: { email: "alex@example.com" },
      idempotencyKey: crypto.randomUUID(),
    });

    // A replay already committed its job.
    if (receipt.status === "finalized" && !receipt.replayed) {
      await tx.execute(
        sql`INSERT INTO follow_up (tenant_id, submission_id) VALUES (${tenantId}, ${receipt.submission.id})`,
      );
    }
    return receipt;
  });
}
```

The [workspace guide](../../README.md#first-10-minutes) shows how to define and publish the `contact` form.

Inside an application transaction, call `forms.inTransaction(tx)` with the transaction supplied by Drizzle. Use the bound client only while the transaction is active. Joined writes use Drizzle nested transactions when available. In a policy, run queries on the transaction passed to that policy so a refusal rolls back its work. Await each Forms operation before starting another. Let errors escape when the whole transaction must roll back. Passing the database itself instead of a transaction throws `FormsError` `INVALID_REQUEST` with `details: { path: "tx", reason: "not_a_transaction" }`. The workspace guide covers [acceptance policies and transactions](../../README.md#commit-application-writes-with-a-submission).
