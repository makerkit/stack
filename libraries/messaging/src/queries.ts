import type { Clock } from "@makerkit/stack-kit";
import { sql, type SqlExecutor, type SqlFragment } from "@makerkit/stack-kit/sql";
import { MessagingError } from "./errors.ts";
import type {
  ScheduledMessage,
  ScheduleManyResult,
  ScheduleRequest,
  ReportResult,
  ReceiptInput,
  ReconcileInput,
  ReceiptStatus,
} from "./index.ts";

export function nowSql(now: Date | null): SqlFragment {
  return sql`COALESCE(${now?.toISOString() ?? null}::timestamptz, date_trunc('milliseconds', clock_timestamp()))`;
}

export async function run<Row>(executor: SqlExecutor, query: SqlFragment): Promise<Row[]> {
  return (await executor.query<Row>(query.text, query.values)).rows;
}

export function isReferenceConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, constraint, constraint_name } = error as Record<string, unknown>;
  return code === "23505" && (constraint ?? constraint_name) === "message_reference_key";
}

interface Current {
  id: string;
  key: string;
  version: number;
  same: boolean;
}

// A subject cancellation may cover every recipient. Take its lock in a
// separate statement so the next READ COMMITTED snapshot sees any replacement
// committed while waiting, even when the subject previously had no messages.
export async function lockSubject(
  tx: SqlExecutor,
  table: SqlFragment,
  tenantId: string,
  subject: string,
) {
  const scope = JSON.stringify([table.text, tenantId, subject]);
  await run(tx, sql`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`);
}

// A joined caller can mutate a message by ID or provider reference and then
// reschedule it. Always acquire its immutable subject before the row lock.
export async function lockMessageSubject(
  tx: SqlExecutor,
  table: SqlFragment,
  tenantId: string,
  filter: SqlFragment,
) {
  const [row] = await run<{ subject: string }>(
    tx,
    sql`
    SELECT subject FROM ${table} WHERE tenant_id = ${tenantId} AND ${filter}`,
  );
  if (!row) return false;
  await lockSubject(tx, table, tenantId, row.subject);
  return true;
}

/** Lock every affected row in ID order before comparing the batch. */
export async function schedule(
  tx: SqlExecutor,
  table: SqlFragment,
  tenantId: string,
  input: ScheduleRequest,
  clock?: Clock,
): Promise<ScheduleManyResult> {
  const { recipientId, subject, version, messages } = input;
  await lockSubject(tx, table, tenantId, subject);
  const current = await run<Current>(
    tx,
    sql`
      SELECT m.id, m.schedule_key AS key, to_json(m.schedule_version) AS version,
        (coalesce(m.channels, jsonb_build_array(m.channel)) = b.channels AND m.topic = b.topic AND m.payload = b.payload
          AND m.requested_at IS NOT DISTINCT FROM b."sendAt"
          AND m.expires_at IS NOT DISTINCT FROM b."expiresAt") AS same
      FROM ${table} m
      JOIN jsonb_to_recordset(${JSON.stringify(messages)}::text::jsonb) AS b(
        "scheduleKey" text, topic text, channels jsonb, payload jsonb,
        "sendAt" timestamptz, "expiresAt" timestamptz
      ) ON m.schedule_key = b."scheduleKey"
      WHERE m.tenant_id = ${tenantId} AND m.recipient_id = ${recipientId}
        AND m.subject = ${subject} AND m.replaced_by_id IS NULL AND m.schedule_key IS NOT NULL
      ORDER BY m.id FOR UPDATE OF m`,
  );
  const newer = current.find((row) => row.version > version);
  if (newer) return { status: "stale", id: newer.id };
  const heads = new Map(current.map((row) => [row.key, row]));
  const results: ScheduledMessage[] = [];
  const changes = [];
  for (const item of messages) {
    const previous = heads.get(item.scheduleKey);
    if (previous?.version === version) {
      if (!previous.same) {
        throw new MessagingError(
          "CONFLICT",
          "The schedule version is already bound to another message.",
        );
      }
      results.push({ status: "duplicate", id: previous.id });
      continue;
    }
    results.push({ status: previous ? "replaced" : "scheduled", id: item.id });
    changes.push({ ...item, previousId: previous?.id ?? null });
  }
  if (changes.length === 0) return { status: "duplicate", messages: results };

  // Retain prior attempts and provider references. The supersession link also
  // prevents a concurrent submission from requeueing its old schedule.
  await run(
    tx,
    sql`
      WITH t AS MATERIALIZED (SELECT ${nowSql(clock?.now() ?? null)} AS now),
      incoming AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(changes)}::text::jsonb) AS b(
          id text, "previousId" text, "scheduleKey" text, topic text, channel text, channels jsonb,
          payload jsonb, "sendAt" timestamptz, "expiresAt" timestamptz
        )
      ), replaced AS (
        UPDATE ${table} m
        SET replaced_by_id = b.id, changed_at = t.now,
          status = CASE WHEN m.status IN ('pending','checking') THEN 'cancelled' ELSE m.status END,
          lease = CASE WHEN m.status = 'checking' THEN NULL ELSE m.lease END
        FROM incoming b, t
        WHERE m.tenant_id = ${tenantId} AND m.id = b."previousId"
      )
      INSERT INTO ${table} (
        tenant_id, id, recipient_id, subject, schedule_key, schedule_version,
        topic, channel, channels, payload, requested_at, send_at, available_at, expires_at, changed_at
      )
      SELECT ${tenantId}, b.id, ${recipientId}, ${subject}, b."scheduleKey", ${version},
        b.topic, b.channel, b.channels, b.payload, b."sendAt", coalesce(b."sendAt", t.now),
        coalesce(b."sendAt", t.now), b."expiresAt", t.now
      FROM incoming b, t`,
  );
  return { status: "applied", messages: results };
}

// Match Shared Inbox. Read/delivered outweigh failures, and failures outweigh sent.
const precedence = { sent: 1, failed: 2, delivered: 3, read: 4 } as const;

export async function receipt(
  tx: SqlExecutor,
  table: SqlFragment,
  tenantId: string,
  input: ReceiptInput,
  clock?: Clock,
): Promise<ReportResult> {
  const { reference, status } = input;
  const filter = sql`mailbox = ${reference.mailbox} AND provider_id = ${reference.providerId}`;
  if (!(await lockMessageSubject(tx, table, tenantId, filter))) return { status: "unmatched" };
  const [row] = await run<{ id: string; receipt: ReceiptStatus | null }>(
    tx,
    sql`
      SELECT id, receipt_status AS receipt FROM ${table} WHERE tenant_id = ${tenantId}
        AND ${filter} FOR UPDATE`,
  );
  if (!row) return { status: "unmatched" };
  if (row.receipt === status) return { status: "duplicate" };
  if (row.receipt && precedence[row.receipt] > precedence[status]) return { status: "stale" };
  await run(
    tx,
    sql`
      WITH t AS MATERIALIZED (SELECT ${nowSql(clock?.now() ?? null)} AS now)
      UPDATE ${table} SET receipt_status = ${status}, receipt_at = t.now, changed_at = t.now
      FROM t WHERE tenant_id = ${tenantId} AND id = ${row.id}`,
  );
  return { status: "recorded" };
}

export async function reconcile(
  tx: SqlExecutor,
  table: SqlFragment,
  tenantId: string,
  input: ReconcileInput,
  clock?: Clock,
): Promise<ReportResult> {
  const { id, status, reference } = input;
  if (!(await lockMessageSubject(tx, table, tenantId, sql`id = ${id}`)))
    return { status: "unmatched" };
  const [row] = await run<{
    status: string;
    mailbox: string | null;
    providerId: string | null;
    code: string | null;
  }>(
    tx,
    sql`
      SELECT status, mailbox, provider_id AS "providerId", last_error_code AS code FROM ${table}
      WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`,
  );
  if (!row) return { status: "unmatched" };
  if (row.status === "sending") {
    // The row lock fences a settlement. Keep expiry and resolution as distinct history events.
    const expired = await run(
      tx,
      sql`WITH t AS MATERIALIZED (SELECT ${nowSql(clock?.now() ?? null)} AS now)
      UPDATE ${table} SET status='unknown',lease=NULL,last_error_code='LEASE_EXPIRED',changed_at=t.now
      FROM t WHERE tenant_id=${tenantId} AND id=${id} AND status='sending' AND available_at<=t.now
      RETURNING id`,
    );
    if (!expired.length) return { status: "stale" };
  } else if (row.status !== "unknown") {
    const same =
      status === "sent"
        ? row.mailbox === reference.mailbox && row.providerId === reference.providerId
        : row.code === "RECONCILED_FAILED";
    return { status: row.status === status && same ? "duplicate" : "stale" };
  }
  await run(
    tx,
    sql`
      UPDATE ${table} SET status = ${status}, mailbox = ${reference?.mailbox ?? null},
      provider_id = ${reference?.providerId ?? null}, last_error_code = ${status === "sent" ? null : "RECONCILED_FAILED"},
      changed_at = ${nowSql(clock?.now() ?? null)}
      WHERE tenant_id = ${tenantId} AND id = ${id}`,
  );
  return { status: "recorded" };
}
