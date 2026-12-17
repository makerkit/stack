import { createForms, defineForm, readHiddenFields, validateFinalAnswers } from "@makerkit/forms";
import type { Answers, PublishedForm, SubmitRequestFor } from "@makerkit/forms";
import { sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-postgres";
import { drizzleFormsStore } from "../../src/index.ts";
import { schema, schemaSql } from "../schema.ts";

type Db = ReturnType<typeof drizzle>;

export const leadDefinition = defineForm({
  formatVersion: 2,
  context: [
    {
      type: "text",
      id: "campaign",
      label: "Campaign",
      queryParameter: "utm_campaign",
      defaultValue: "direct",
    },
  ],
  outcomes: [
    { id: "demo", label: "Book a demo" },
    { id: "followup", label: "Follow up" },
  ],
  defaultOutcome: "followup",
  steps: [
    {
      id: "welcome",
      fields: [],
      layout: [
        { type: "heading", text: "Talk to our sales team" },
        { type: "paragraph", text: "Tell us about your team so we can route your request." },
      ],
    },
    {
      id: "contact",
      checkpoint: true,
      fields: [{ type: "email", id: "email", label: "Work email", required: true }],
    },
    {
      id: "qualification",
      fields: [
        {
          type: "choice",
          id: "market",
          label: "Market",
          required: true,
          options: [
            { id: "us", label: "United States" },
            { id: "eu", label: "Europe" },
          ],
        },
        {
          type: "choice",
          id: "region",
          label: "Region",
          required: true,
          options: [
            { id: "east", label: "East", visibleWhen: { field: "market", equals: "us" } },
            { id: "west", label: "West", visibleWhen: { field: "market", equals: "us" } },
            { id: "central", label: "Central", visibleWhen: { field: "market", equals: "eu" } },
            { id: "north", label: "North", visibleWhen: { field: "market", equals: "eu" } },
          ],
        },
      ],
      branches: [
        {
          when: { source: "context", field: "campaign", equals: "partner" },
          to: { outcome: "demo" },
        },
      ],
    },
  ],
});

export async function installLeadResumeTokens(db: Db) {
  // The host owns resume credentials. Forms stores the checkpoint itself.
  await db.execute(sql`
    CREATE TABLE ${schemaSql}.reference_lead_resume_token (
      tenant_id text NOT NULL,
      collector_id text NOT NULL,
      submission_id uuid NOT NULL,
      token uuid NOT NULL UNIQUE,
      PRIMARY KEY (tenant_id, collector_id, submission_id)
    )
  `);
}

export function leadQualifier(db: Db, receiptSecret: string, tenantId: string) {
  const service = createForms({
    store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    receiptSecret,
  });
  const forms = service.forTenant(tenantId);

  return {
    forms,

    previewDefinition(
      publication: PublishedForm,
      answers: Answers,
      context: { readonly campaign: string },
    ) {
      return validateFinalAnswers(publication.definition, answers, undefined, { context });
    },

    async captureAtCheckpoint(
      publication: PublishedForm,
      collectorId: string,
      email: string,
      parameters: URLSearchParams,
      idempotencyKey: string,
    ) {
      const captured = readHiddenFields(publication.definition, parameters);
      if (!captured.ok) return captured;

      return db.transaction(async (tx) => {
        const collector = forms.inTransaction(tx).forCollector(collectorId);
        const receipt = await collector.submit(
          {
            form: publication.ref,
            intent: "save",
            checkpointStepId: "contact",
            answers: { email },
            idempotencyKey,
          } satisfies SubmitRequestFor<typeof leadDefinition>,
          { context: captured.value },
        );

        await tx.execute(sql`
          INSERT INTO ${schemaSql}.reference_lead_resume_token (tenant_id, collector_id, submission_id, token)
          VALUES (${tenantId}, ${collectorId}, ${receipt.submission.id}, ${crypto.randomUUID()})
          ON CONFLICT (tenant_id, collector_id, submission_id) DO NOTHING
        `);
        const result = await tx.execute<{ token: string }>(sql`
          SELECT token FROM ${schemaSql}.reference_lead_resume_token
          WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId}
            AND submission_id = ${receipt.submission.id}
        `);
        const checkpoint = result.rows[0];
        if (!checkpoint) throw new Error("The contact checkpoint was not stored.");

        return { ok: true as const, value: { receipt, token: checkpoint.token } };
      });
    },

    async resume(collectorId: string, token: string) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(token)) return null;

      const result = await db.execute<{ submission_id: string }>(sql`
        SELECT submission_id FROM ${schemaSql}.reference_lead_resume_token
        WHERE tenant_id = ${tenantId} AND collector_id = ${collectorId} AND token = ${token}::uuid
      `);
      const checkpoint = result.rows[0];
      if (!checkpoint) return null;

      return forms.forCollector(collectorId).getSubmissionView(checkpoint.submission_id);
    },
  };
}
