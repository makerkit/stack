import type { InboxScope } from "./index.ts";
import { ident, sql } from "@makerkit/stack-kit/sql";
import type { SqlFragment } from "@makerkit/stack-kit/sql";
import type { DeliveryAttemptStore, ProviderReceipt, StoredDeliveryAttempt } from "./deliveries.ts";
import { deliveryConflict } from "./errors.ts";

// Use a separate table so even pre-lease versions cannot pick up a managed job through
// delivery() or overwrite a claim with reportDelivery(). Each retry adds a new row.
export const attemptSql = (conversationsToken: string) => `
CREATE TABLE __SCHEMA__.delivery_attempt (
 tenant_id text NOT NULL, conversation_id text NOT NULL, message_id text NOT NULL,
 attempt integer NOT NULL, revision integer NOT NULL, initial_revision integer NOT NULL,
 job_key text, status text NOT NULL, token text, lease_expires_at timestamptz(3),
 mailbox text, provider_id text, error_code text, error_message text,
 receipt_status text, receipt_error_code text, receipt_error_message text,
 CONSTRAINT delivery_attempt_pkey PRIMARY KEY (tenant_id,conversation_id,message_id,attempt),
 CONSTRAINT delivery_attempt_reference UNIQUE (tenant_id,mailbox,provider_id),
 CONSTRAINT delivery_attempt_ticket_fkey FOREIGN KEY (tenant_id,conversation_id)
   REFERENCES __SCHEMA__.ticket (tenant_id,conversation_id) ON DELETE CASCADE,
 CONSTRAINT delivery_attempt_message_fkey FOREIGN KEY (tenant_id,conversation_id,message_id)
   REFERENCES ${conversationsToken}.message (tenant_id,conversation_id,id) ON DELETE CASCADE,
 CONSTRAINT delivery_attempt_revision CHECK (attempt > 0 AND initial_revision >= 0 AND revision >= initial_revision),
 CONSTRAINT delivery_attempt_status CHECK (status IN ('queued','sending','sent','failed','unknown')),
 CONSTRAINT delivery_attempt_lease CHECK ((status='sending')=(lease_expires_at IS NOT NULL)
   AND (status<>'sending' OR token IS NOT NULL)),
 CONSTRAINT delivery_attempt_job CHECK (job_key IS NOT NULL OR status='sent'),
 CONSTRAINT delivery_attempt_provider CHECK ((mailbox IS NULL)=(provider_id IS NULL)
   AND (status<>'sent' OR provider_id IS NOT NULL)
   AND (status NOT IN ('queued','sending') OR provider_id IS NULL)),
 CONSTRAINT delivery_attempt_error CHECK ((error_code IS NULL)=(error_message IS NULL)
   AND (error_code IS NULL OR status IN ('failed','unknown'))),
 CONSTRAINT delivery_attempt_receipt CHECK (receipt_status IS NULL OR
   (provider_id IS NOT NULL AND receipt_status IN ('sent','delivered','read','failed'))),
 CONSTRAINT delivery_attempt_receipt_error CHECK ((receipt_error_code IS NULL)=(receipt_error_message IS NULL)
   AND (receipt_error_code IS NULL OR receipt_status IS NOT DISTINCT FROM 'failed'))
);
CREATE INDEX command_message ON __SCHEMA__.command (tenant_id,conversation_id,message_id)
 WHERE message_id IS NOT NULL;
`;

type AttemptRow = Omit<
  StoredDeliveryAttempt,
  "revision" | "attempt" | "initialRevision" | "reference" | "receipt" | "error"
> & {
  revision: string;
  attempt: string;
  initialRevision: string;
  mailbox: string | null;
  providerId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  receiptStatus: ProviderReceipt["status"] | null;
  receiptErrorCode: string | null;
  receiptErrorMessage: string | null;
};

function toAttempt(row: AttemptRow): StoredDeliveryAttempt {
  const {
    revision,
    attempt,
    initialRevision,
    mailbox,
    providerId,
    errorCode,
    errorMessage,
    receiptStatus,
    receiptErrorCode,
    receiptErrorMessage,
    ...rest
  } = row;
  const reference = mailbox && providerId ? { mailbox, providerId } : null;
  let receipt: ProviderReceipt | null = null;
  if (receiptStatus && reference) {
    receipt =
      receiptStatus === "failed" && receiptErrorCode
        ? {
            status: "failed",
            reference,
            error: {
              code: receiptErrorCode,
              ...(receiptErrorMessage ? { message: receiptErrorMessage } : {}),
            },
          }
        : { status: receiptStatus, reference };
  }
  return {
    ...rest,
    reference,
    receipt,
    revision: Number(revision),
    attempt: Number(attempt),
    initialRevision: Number(initialRevision),
    error: errorCode
      ? { code: errorCode, ...(errorMessage ? { message: errorMessage } : {}) }
      : null,
  };
}

export function bindAttempts(
  schema: string,
  rows: <Row>(sql: SqlFragment) => Promise<Row[]>,
): DeliveryAttemptStore {
  const table = ident(schema, "delivery_attempt");
  const command = ident(schema, "command");

  // A unique reference must survive concurrent submissions on different conversations.
  // Translate the duplicate and let the surrounding transaction/savepoint roll back.
  async function write(query: SqlFragment) {
    try {
      const changed = await rows(query);
      if (changed.length !== 1) throw deliveryConflict();
    } catch (error) {
      if (typeof error === "object" && error && "code" in error && error.code === "23505") {
        throw deliveryConflict();
      }
      throw error;
    }
  }

  const projection = sql`tenant_id AS "tenantId", conversation_id AS "conversationId", message_id AS "messageId",
          attempt::text, revision::text, initial_revision::text AS "initialRevision",
          job_key AS "jobKey", status, token,
          to_char(lease_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "leaseExpiresAt",
          mailbox, provider_id AS "providerId", error_code AS "errorCode", error_message AS "errorMessage",
          receipt_status AS "receiptStatus", receipt_error_code AS "receiptErrorCode",
          receipt_error_message AS "receiptErrorMessage",
          (SELECT earlier.receipt_status FROM ${table} earlier
           WHERE earlier.tenant_id=d.tenant_id AND earlier.conversation_id=d.conversation_id
             AND earlier.message_id=d.message_id AND earlier.attempt<d.attempt AND earlier.receipt_status IS NOT NULL
           ORDER BY CASE earlier.receipt_status WHEN 'read' THEN 1 WHEN 'delivered' THEN 2
             WHEN 'sent' THEN 3 ELSE 4 END LIMIT 1) AS "priorReceiptStatus"`;
  async function find(scope: InboxScope, messageId: string, attempt?: number) {
    const exact = attempt === undefined ? sql`` : sql`AND attempt=${attempt}`;
    const [row] = await rows<AttemptRow>(sql`SELECT ${projection} FROM ${table} d
      WHERE tenant_id=${scope.tenantId} AND conversation_id=${scope.conversationId}
      AND message_id=${messageId} ${exact} ORDER BY d.attempt DESC LIMIT 1`);
    return row ? toAttempt(row) : null;
  }

  return {
    async now() {
      const [row] = await rows<{ epoch: string }>(
        sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS epoch`,
      );
      return new Date(Number(row?.epoch));
    },
    latest(scope, messageId) {
      return find(scope, messageId);
    },
    attempt(scope, messageId, attempt) {
      return find(scope, messageId, attempt);
    },
    async issues(tenantId, status, now, after, limit) {
      const filter =
        status === "unknown"
          ? sql`(status='unknown' OR (status='sending' AND lease_expires_at<=${now.toISOString()}::timestamptz))`
          : sql`(status='failed' OR receipt_status='failed')`;
      const cursor = after
        ? sql`AND (conversation_id COLLATE "C",message_id COLLATE "C") > (${after.conversationId},${after.messageId})`
        : sql``;
      // A cancelled successor never submitted. The original failure can become
      // actionable again, so keep its ID as a candidate and recheck the latest row.
      return rows<{ conversationId: string; messageId: string }>(sql`
        SELECT conversation_id AS "conversationId", message_id AS "messageId" FROM ${table} d
        WHERE tenant_id=${tenantId} AND ${filter} ${cursor}
        AND NOT EXISTS (SELECT 1 FROM ${table} newer
          WHERE newer.tenant_id=d.tenant_id AND newer.conversation_id=d.conversation_id
          AND newer.message_id=d.message_id AND newer.attempt>d.attempt AND newer.status<>'cancelled')
        ORDER BY conversation_id COLLATE "C",message_id COLLATE "C" LIMIT ${limit}`);
    },
    async resolve(tenantId, reference) {
      const [row] = await rows<{ conversationId: string; messageId: string; attempt: string }>(sql`
        SELECT conversation_id AS "conversationId", message_id AS "messageId", attempt::text FROM ${table}
        WHERE tenant_id=${tenantId} AND mailbox=${reference.mailbox} AND provider_id=${reference.providerId}`);
      return row ? { ...row, attempt: Number(row.attempt) } : null;
    },
    async hasCommand(scope, messageId) {
      const found = await rows(sql`SELECT 1 FROM ${command}
        WHERE tenant_id=${scope.tenantId} AND conversation_id=${scope.conversationId} AND message_id=${messageId} LIMIT 1`);
      return found.length > 0;
    },
    async insert(next) {
      await write(sql`INSERT INTO ${table}
        (tenant_id,conversation_id,message_id,attempt,revision,initial_revision,job_key,status,mailbox,provider_id)
        VALUES (${next.tenantId},${next.conversationId},${next.messageId},${next.attempt},
          ${next.revision},${next.initialRevision},${next.jobKey},${next.status},
          ${next.reference?.mailbox ?? null},${next.reference?.providerId ?? null}) RETURNING attempt`);
    },
    async update(next) {
      await write(sql`UPDATE ${table}
        SET revision=${next.revision},status=${next.status},token=${next.token},
          lease_expires_at=${next.leaseExpiresAt}::timestamptz,
          mailbox=${next.reference?.mailbox ?? null},provider_id=${next.reference?.providerId ?? null},
          error_code=${next.error?.code ?? null},error_message=${next.error?.message ?? null},
          receipt_status=${next.receipt?.status ?? null},receipt_error_code=${next.receipt?.error?.code ?? null},
          receipt_error_message=${next.receipt?.error?.message ?? null}
        WHERE tenant_id=${next.tenantId} AND conversation_id=${next.conversationId}
          AND message_id=${next.messageId} AND attempt=${next.attempt} AND revision=${next.revision - 1}
        RETURNING attempt`);
    },
  };
}

export const recoverySql = `
ALTER TABLE __SCHEMA__.delivery_attempt
  DROP CONSTRAINT delivery_attempt_status,
  ADD CONSTRAINT delivery_attempt_status CHECK (status IN ('queued','sending','sent','failed','unknown','cancelled')),
  DROP CONSTRAINT delivery_attempt_error,
  ADD CONSTRAINT delivery_attempt_error CHECK ((error_code IS NOT NULL OR error_message IS NULL)
    AND (error_code IS NULL OR status IN ('failed','unknown'))),
  DROP CONSTRAINT delivery_attempt_receipt_error,
  ADD CONSTRAINT delivery_attempt_receipt_error CHECK ((receipt_error_code IS NOT NULL OR receipt_error_message IS NULL)
    AND (receipt_error_code IS NULL OR receipt_status IS NOT DISTINCT FROM 'failed'));
CREATE INDEX delivery_attempt_issues ON __SCHEMA__.delivery_attempt
  (tenant_id, conversation_id COLLATE "C", message_id COLLATE "C")
  WHERE status IN ('sending','unknown','failed') OR receipt_status='failed';
`;
