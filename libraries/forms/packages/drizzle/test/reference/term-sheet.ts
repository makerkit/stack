import { AcceptanceRefused, createForms, defineForm, validateFinalAnswers } from "@makerkit/forms";
import type { AcceptancePolicy, Answers, PublishedForm } from "@makerkit/forms";
import { sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-postgres";
import { drizzleFormsStore } from "../../src/index.ts";
import { schema, schemaSql } from "../schema.ts";

type Db = ReturnType<typeof drizzle>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const calculationVersion = "monthly-half-even-v1";

export const termSheetDefinition = defineForm({
  formatVersion: 2,
  outcomes: [
    { id: "standard", label: "Standard review" },
    { id: "enhanced", label: "Enhanced review" },
  ],
  defaultOutcome: "standard",
  context: [{ type: "text", id: "owner", label: "Application account", required: true }],
  steps: [
    {
      id: "terms",
      fields: [
        {
          type: "decimal",
          id: "annualRate",
          label: "Annual rate",
          precision: 7,
          scale: 6,
          constraints: { min: "0", max: "1" },
          required: true,
        },
        {
          type: "repeat",
          id: "legs",
          label: "Legs",
          minItems: 1,
          maxItems: 10,
          fields: [
            {
              type: "repeat",
              id: "allocations",
              label: "Allocations",
              minItems: 1,
              maxItems: 10,
              fields: [
                { type: "text", id: "book", label: "Book", required: true },
                {
                  type: "decimal",
                  id: "notional",
                  label: "Notional",
                  precision: 20,
                  scale: 2,
                  constraints: { min: "0" },
                  required: true,
                },
              ],
              uniqueKeys: [{ id: "one_allocation_per_book", fields: ["book"] }],
            },
          ],
        },
        {
          type: "calculated_decimal",
          id: "totalNotional",
          label: "Total notional",
          precision: 21,
          scale: 2,
          formula: { op: "sum", group: ["legs", "allocations"], field: "notional" },
        },
        {
          type: "calculated_decimal",
          id: "bookANotional",
          label: "Book A notional",
          precision: 21,
          scale: 2,
          formula: {
            op: "sum",
            group: ["legs", "allocations"],
            field: "notional",
            where: { field: "book", equals: "A" },
          },
        },
        {
          type: "calculated",
          id: "bookACount",
          label: "Book A allocations",
          formula: {
            op: "count",
            group: ["legs", "allocations"],
            where: { field: "book", equals: "A" },
          },
        },
        {
          type: "calculated_decimal",
          id: "monthlyAmount",
          label: "Indicative monthly amount",
          precision: 21,
          scale: 2,
          formula: {
            op: "divide",
            scale: 2,
            rounding: "half_even",
            left: {
              op: "multiply",
              left: { op: "field", field: "totalNotional" },
              right: { op: "field", field: "annualRate" },
            },
            right: { op: "value", value: "12" },
          },
        },
        {
          type: "calculated_decimal",
          id: "bookARate",
          label: "Indicative rate for Book A",
          precision: 7,
          scale: 6,
          formula: {
            op: "if",
            when: { op: "gt", field: "bookACount", value: 0 },
            value: { op: "field", field: "annualRate" },
            otherwise: { op: "value", value: "0" },
          },
        },
      ],
      branches: [
        {
          when: { op: "gt", field: "totalNotional", value: "1000000.00" },
          to: { outcome: "enhanced" },
        },
      ],
    },
  ],
});

export async function installTermSheetLedger(db: Db) {
  await db.execute(sql`
    CREATE TABLE ${schemaSql}.reference_terms (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      calculation_version text NOT NULL,
      monthly_amount text NOT NULL,
      recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, submission_id),
      FOREIGN KEY (tenant_id, submission_id)
        REFERENCES ${schemaSql}.submission (tenant_id, id) ON DELETE CASCADE
    )
  `);
}

const termsPolicy: AcceptancePolicy<Tx> = {
  id: "term-sheet",
  version: 1,
  async accept({ tenantId, tx, submission }) {
    const monthlyAmount = submission.answers.monthlyAmount;
    if (typeof monthlyAmount !== "string") throw new AcceptanceRefused("MONTHLY_AMOUNT_REQUIRED");

    await tx.execute(sql`
      INSERT INTO ${schemaSql}.reference_terms (
        tenant_id, submission_id, calculation_version, monthly_amount
      )
      VALUES (${tenantId}, ${submission.ref.id}, ${calculationVersion}, ${monthlyAmount})
    `);
  },
};

export function termSheet(db: Db, receiptSecret: string, tenantId: string) {
  const service = createForms({
    store: drizzleFormsStore(db, { tenantIdType: "text", schema }),
    receiptSecret,
    policies: [termsPolicy],
  });
  const forms = service.forTenant(tenantId);

  return {
    forms,
    policy: { id: termsPolicy.id, version: termsPolicy.version },

    preview(publication: PublishedForm, owner: string, answers: Answers) {
      return validateFinalAnswers(publication.definition, answers, undefined, {
        context: { owner },
      });
    },

    async record(
      publication: PublishedForm,
      owner: string,
      answers: Answers,
      requestId: string,
      previous?: string,
    ) {
      return forms.forCollector(owner).submit(
        {
          form: publication.ref,
          intent: "finalize",
          answers,
          idempotencyKey: requestId,
          ...(previous !== undefined && { amendsSubmissionId: previous }),
        },
        { context: { owner } },
      );
    },

    async review(id: string) {
      const submission = await forms.getSubmissionForReview(id);
      if (!submission) return null;

      const lineage = await forms.getSubmissionLineageForReview(id);
      if (!lineage) return null;

      const ledger = await db.execute<{
        calculation_version: string;
        monthly_amount: string;
        recorded_at: string;
      }>(sql`
        SELECT calculation_version, monthly_amount,
               to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at
        FROM ${schemaSql}.reference_terms
        WHERE tenant_id = ${tenantId} AND submission_id = ${submission.ref.id}
      `);
      const row = ledger.rows[0];
      if (!row) return null;

      return {
        submission,
        previousId: lineage.previousSubmissionId,
        nextId: lineage.nextSubmissionId,
        calculationVersion: row.calculation_version,
        monthlyAmount: row.monthly_amount,
        recordedAt: row.recorded_at,
      };
    },
  };
}
