import { AcceptanceRefused, createForms, defineForm } from "@makerkit/forms";
import { sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-postgres";
import { drizzleFormsStore } from "../../src/index.ts";
import { schema, schemaSql } from "../schema.ts";

type Db = ReturnType<typeof drizzle>;
type Decision = "approved" | "rejected" | "correction_requested";

export const vendorDefinition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "company",
      fields: [
        { id: "name", type: "text", label: "Legal company name", required: true },
        { id: "international", type: "boolean", label: "International vendor", required: true },
      ],
    },
    {
      id: "due_diligence",
      fields: [
        {
          id: "contacts",
          type: "repeat",
          label: "Company contacts",
          minItems: 1,
          maxItems: 5,
          fields: [{ id: "email", type: "email", label: "Work email", required: true }],
        },
        {
          id: "certificate",
          type: "attachment",
          label: "Registration certificate",
          minFiles: 1,
          maxFiles: 1,
          visibleWhen: { field: "international", equals: true },
        },
      ],
    },
  ],
});

export async function installVendorWorkflow(db: Db) {
  await db.execute(sql`
    CREATE TABLE ${schemaSql}.reference_vendor_upload (
      tenant_id text NOT NULL,
      id text NOT NULL,
      collector_id text NOT NULL,
      ready boolean NOT NULL,
      PRIMARY KEY (tenant_id, id)
    )
  `);
  await db.execute(sql`
    CREATE TABLE ${schemaSql}.reference_vendor_review (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      assignee text NOT NULL,
      decision text CHECK (decision IN ('approved', 'rejected', 'correction_requested')),
      decided_at timestamptz,
      PRIMARY KEY (tenant_id, submission_id),
      FOREIGN KEY (tenant_id, submission_id) REFERENCES ${schemaSql}.submission (tenant_id, id)
        ON DELETE CASCADE
    )
  `);
  await db.execute(sql`
    CREATE TABLE ${schemaSql}.reference_vendor_delivery (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      decision text NOT NULL,
      PRIMARY KEY (tenant_id, submission_id),
      FOREIGN KEY (tenant_id, submission_id)
        REFERENCES ${schemaSql}.reference_vendor_review (tenant_id, submission_id) ON DELETE CASCADE
    )
  `);
}

export function vendorOnboarding(db: Db, receiptSecret: string, tenant: string) {
  const store = drizzleFormsStore(db, { tenantIdType: "text", schema });
  const policy = { id: "vendor-review", version: 1 };
  const service = createForms({
    store,
    receiptSecret,
    async verifyAttachments({ tx, tenantId, collectorId, attachments }) {
      const fileIds = new Set(attachments.flatMap((attachment) => attachment.fileIds));
      for (const fileId of fileIds) {
        const upload = await tx.execute(sql`
          SELECT 1 FROM ${schemaSql}.reference_vendor_upload
          WHERE tenant_id = ${tenantId} AND id = ${fileId}
            AND collector_id = ${collectorId} AND ready
          FOR SHARE
        `);
        if (upload.rows.length === 0) throw new AcceptanceRefused("UPLOAD_UNAVAILABLE");
      }
    },
    policies: [
      {
        ...policy,
        async accept({ tx, tenantId, submission, previousSubmission }) {
          if (previousSubmission) {
            const predecessor = await tx.execute(sql`
              SELECT 1 FROM ${schemaSql}.reference_vendor_review
              WHERE tenant_id = ${tenantId} AND submission_id = ${previousSubmission.ref.id}
                AND decision = 'correction_requested'
              FOR SHARE
            `);
            if (predecessor.rows.length === 0) {
              throw new AcceptanceRefused("CORRECTION_NOT_REQUESTED");
            }
          }

          const assignee = submission.answers.international === true ? "compliance" : "procurement";
          await tx.execute(sql`
            INSERT INTO ${schemaSql}.reference_vendor_review (tenant_id, submission_id, assignee)
            VALUES (${tenantId}, ${submission.ref.id}, ${assignee})
          `);
        },
      },
    ],
  });
  const forms = service.forTenant(tenant);

  return {
    forms,
    policy,

    // The app resolves reviewer identity and role before calling this method.
    async decide(submissionId: string, reviewer: string, decision: Decision): Promise<boolean> {
      return db.transaction(async (tx) => {
        const updated = await tx.execute(sql`
          UPDATE ${schemaSql}.reference_vendor_review
          SET decision = ${decision}, decided_at = clock_timestamp()
          WHERE tenant_id = ${tenant} AND submission_id = ${submissionId}
            AND assignee = ${reviewer} AND decision IS NULL
          RETURNING submission_id
        `);
        if (updated.rows.length === 0) return false;

        // In Void, enqueue the decision with the transactional outbox here.
        await tx.execute(sql`
          INSERT INTO ${schemaSql}.reference_vendor_delivery (tenant_id, submission_id, decision)
          VALUES (${tenant}, ${submissionId}, ${decision})
        `);
        return true;
      });
    },
  };
}
