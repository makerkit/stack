import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";
import { demoSchema } from "./demo-schema.ts";

export type Decision = "approved" | "rejected" | "correction_requested";

export interface ReviewTask {
  readonly submissionId: string;
  readonly company: string;
  readonly decision: Decision | null;
  readonly decidedAt: string | null;
}

export const vendorTenant = "vendor-example";
const reviewer = "local-reviewer";

export async function installReviewTables(db: Pool, formsSchema: string): Promise<void> {
  await db.query(`
    CREATE SCHEMA IF NOT EXISTS ${demoSchema};
    CREATE TABLE IF NOT EXISTS ${demoSchema}.review (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      reviewer_id text NOT NULL,
      company text NOT NULL,
      decision text,
      decided_at timestamptz,
      PRIMARY KEY (tenant_id, submission_id),
      FOREIGN KEY (tenant_id, submission_id) REFERENCES "${formsSchema}".submission (tenant_id, id)
        ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS review_inbox_order
      ON ${demoSchema}.review (tenant_id, reviewer_id, decided_at DESC NULLS FIRST, submission_id);
    CREATE TABLE IF NOT EXISTS ${demoSchema}.delivery (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      decision text NOT NULL,
      PRIMARY KEY (tenant_id, submission_id),
      FOREIGN KEY (tenant_id, submission_id) REFERENCES ${demoSchema}.review (tenant_id, submission_id)
        ON DELETE CASCADE
    );
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = '${demoSchema}.review'::regclass
          AND conname = 'review_decision_v2_check'
      ) THEN
        ALTER TABLE ${demoSchema}.review DROP CONSTRAINT IF EXISTS review_decision_check;
        ALTER TABLE ${demoSchema}.review ADD CONSTRAINT review_decision_v2_check
          CHECK (decision IN ('approved', 'rejected', 'correction_requested'));
        ALTER TABLE ${demoSchema}.delivery DROP CONSTRAINT IF EXISTS delivery_decision_check;
        ALTER TABLE ${demoSchema}.delivery ADD CONSTRAINT delivery_decision_v2_check
          CHECK (decision IN ('approved', 'rejected', 'correction_requested'));
      END IF;
    END
    $$;
  `);
}

export async function enqueueReview(
  tx: SqlExecutor,
  submissionId: string,
  company: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO ${demoSchema}.review (tenant_id, submission_id, reviewer_id, company)
     VALUES ($1, $2, $3, $4)`,
    [vendorTenant, submissionId, reviewer, company],
  );
}

export async function listReviewTasks(db: Pool): Promise<readonly ReviewTask[]> {
  const result = await db.query<ReviewTask>(
    `SELECT submission_id AS "submissionId", company, decision, decided_at::text AS "decidedAt"
     FROM ${demoSchema}.review
     WHERE tenant_id = $1 AND reviewer_id = $2
     ORDER BY decided_at DESC NULLS FIRST, submission_id
     LIMIT 25`,
    [vendorTenant, reviewer],
  );
  return result.rows;
}

export async function getReviewTask(
  db: SqlExecutor,
  submissionId: string,
): Promise<ReviewTask | null> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(submissionId)) return null;
  const result = await db.query<ReviewTask>(
    `SELECT submission_id AS "submissionId", company, decision, decided_at::text AS "decidedAt"
     FROM ${demoSchema}.review
     WHERE tenant_id = $1 AND reviewer_id = $2 AND submission_id = $3`,
    [vendorTenant, reviewer, submissionId],
  );
  return result.rows[0] ?? null;
}

export async function decideReview(
  db: Pool,
  submissionId: string,
  decision: Decision,
): Promise<boolean> {
  // Only the first decision can change the task and queue follow-up.
  const result = await db.query(
    `WITH decided AS (
       UPDATE ${demoSchema}.review
       SET decision = $4, decided_at = clock_timestamp()
       WHERE tenant_id = $1 AND submission_id = $2
         AND reviewer_id = $3 AND decision IS NULL
       RETURNING tenant_id, submission_id, decision
     )
     INSERT INTO ${demoSchema}.delivery (tenant_id, submission_id, decision)
     SELECT tenant_id, submission_id, decision FROM decided
     RETURNING submission_id`,
    [vendorTenant, submissionId, reviewer, decision],
  );
  return result.rowCount === 1;
}
