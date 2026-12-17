import { AcceptanceRefused, createForms, defineForm } from "@makerkit/forms";
import type { AcceptancePolicy, DraftRef } from "@makerkit/forms";
import { sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-postgres";
import { drizzleFormsStore } from "../../src/index.ts";
import { schema, schemaSql } from "../schema.ts";

type Db = ReturnType<typeof drizzle>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const currency = "USD";

export const paidRegistrationDefinition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "registration",
      fields: [
        {
          id: "tickets",
          type: "decimal",
          label: "Tickets",
          precision: 3,
          scale: 0,
          required: true,
          constraints: { min: "1", max: "100" },
        },
        {
          id: "quote",
          type: "calculated_decimal",
          label: "Registration total in USD",
          precision: 8,
          scale: 2,
          formula: {
            op: "multiply",
            left: { op: "field", field: "tickets" },
            right: { op: "value", value: "19.95" },
          },
        },
      ],
    },
  ],
});

export async function installRegistrationCheckout(db: Db): Promise<void> {
  await db.execute(sql`
    CREATE TABLE ${schemaSql}.reference_checkout (
      tenant_id text NOT NULL,
      collector_id text NOT NULL,
      checkout_id text NOT NULL,
      submission_id uuid NOT NULL,
      draft_version bigint NOT NULL,
      revision_id uuid NOT NULL,
      preview_token text NOT NULL,
      amount_minor bigint NOT NULL CHECK (amount_minor > 0),
      currency text NOT NULL,
      confirmed_at timestamptz,
      consumed_at timestamptz,
      PRIMARY KEY (tenant_id, checkout_id),
      UNIQUE (tenant_id, submission_id, draft_version)
    )
  `);
}

function usdMinorUnits(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d+\.\d{2}$/.test(value)) return null;
  return BigInt(value.replace(".", "")).toString();
}

export const paidRegistrationPolicy: AcceptancePolicy<Tx> = {
  id: "paid-registration",
  version: 1,
  async accept({ tenantId, collectorId, tx, submission }) {
    const amount = usdMinorUnits(submission.answers.quote);
    if (!amount) throw new AcceptanceRefused("CHECKOUT_QUOTE_UNAVAILABLE");

    // The current write moves the draft from version N to N+1.
    const updated = await tx.execute(sql`
      UPDATE ${schemaSql}.reference_checkout
      SET consumed_at = clock_timestamp()
      WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId}
        AND submission_id = ${submission.ref.id}
        AND draft_version = ${submission.ref.version - 1}
        AND revision_id = ${submission.form.revisionId}
        AND amount_minor = ${amount}::bigint AND currency = ${currency}
        AND confirmed_at IS NOT NULL AND consumed_at IS NULL
      RETURNING checkout_id
    `);
    if (updated.rows.length !== 1) throw new AcceptanceRefused("CHECKOUT_NOT_CONFIRMED_FOR_DRAFT");
  },
};

export function paidRegistration(
  db: Db,
  receiptSecret: string,
  tenantId: string,
  collectorId: string,
) {
  const forms = createForms({
    store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    receiptSecret,
    policies: [paidRegistrationPolicy],
  }).forTenant(tenantId);
  const collector = forms.forCollector(collectorId);

  async function beginCheckout(draft: DraftRef, checkoutId: string) {
    const preview = await collector.previewFinalization({ submission: draft });
    const amountMinor = usdMinorUnits(preview.answers.quote);
    if (!amountMinor) throw new Error("Registration quote is incomplete.");

    const inserted = await db.execute<{ checkout_id: string }>(sql`
      INSERT INTO ${schemaSql}.reference_checkout (
        tenant_id, collector_id, checkout_id, submission_id, draft_version,
        revision_id, preview_token, amount_minor, currency
      ) VALUES (
        ${tenantId}, ${collectorId}, ${checkoutId}, ${draft.id}, ${draft.version},
        ${preview.form.revisionId}, ${preview.token}, ${amountMinor}::bigint, ${currency}
      )
      ON CONFLICT (tenant_id, submission_id, draft_version) DO NOTHING
      RETURNING checkout_id
    `);
    const [created] = inserted.rows;
    if (created) return { checkoutId: created.checkout_id, amountMinor, currency };

    const existing = await db.execute<{ checkout_id: string }>(sql`
      SELECT checkout_id FROM ${schemaSql}.reference_checkout
      WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId}
        AND submission_id = ${draft.id} AND draft_version = ${draft.version}
    `);
    const [saved] = existing.rows;
    if (!saved) throw new Error("Checkout is unavailable.");
    return { checkoutId: saved.checkout_id, amountMinor, currency };
  }

  // Called with data already authenticated and matched to the provider's checkout.
  async function recordVerifiedPayment(
    checkoutId: string,
    amountMinor: bigint,
    paidCurrency: string,
  ) {
    const updated = await db.execute(sql`
      UPDATE ${schemaSql}.reference_checkout
      SET confirmed_at = coalesce(confirmed_at, clock_timestamp())
      WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId} AND checkout_id = ${checkoutId}
        AND amount_minor = ${amountMinor.toString()}::bigint AND currency = ${paidCurrency}
      RETURNING checkout_id
    `);
    return updated.rows.length === 1;
  }

  async function finalizePayment(checkoutId: string) {
    const payment = await db.execute<{ id: string; version: string; preview_token: string }>(sql`
      SELECT submission_id AS id, draft_version::text AS version, preview_token
      FROM ${schemaSql}.reference_checkout
      WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId} AND checkout_id = ${checkoutId}
        AND confirmed_at IS NOT NULL
    `);
    const [confirmed] = payment.rows;
    if (!confirmed) throw new Error("The payment is not confirmed.");

    return collector.submit({
      intent: "finalize",
      submission: { id: confirmed.id, version: Number(confirmed.version) },
      idempotencyKey: `paid-registration:${checkoutId}`,
      expectedPreviewToken: confirmed.preview_token,
    });
  }

  return { forms, collector, beginCheckout, recordVerifiedPayment, finalizePayment };
}
