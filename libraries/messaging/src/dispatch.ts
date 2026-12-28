import type { Clock } from "@makerkit/stack-kit";
import {
  assertReadCommitted,
  sql,
  type SqlExecutor,
  type SqlFragment,
} from "@makerkit/stack-kit/sql";
import type {
  FrequencyLimit,
  MessageClaim,
  MessageDelivery,
  CheckResult,
  EligibilityDecision,
  MessageSettlement,
  SettlementResult,
} from "./index.ts";
import { invalidInput, rootRequired } from "./errors.ts";
import { nowSql, run } from "./queries.ts";

type ClaimRow = Omit<MessageDelivery, "idempotencyKey" | "version"> & {
  status: "checking" | "sending" | "expired" | "unknown";
  channelIndex: number;
  remaining: string | null;
  version: string | null;
};

export async function claim(
  executor: SqlExecutor,
  table: SqlFragment,
  token: string,
  now: Date | null,
  leaseMs: number,
  check: boolean | "frequency",
): Promise<MessageClaim> {
  // Never reclaim a sending lease. Checking leases hold no permission to contact a provider.
  const [row] = await run<ClaimRow>(
    executor,
    sql`
      WITH t AS MATERIALIZED (SELECT ${nowSql(now)} AS now), candidate AS (
        SELECT tenant_id, id,
          CASE WHEN status = 'sending' THEN 'unknown'
               WHEN expires_at <= t.now THEN 'expired'
               WHEN ${!!check} THEN 'checking' ELSE 'sending' END AS next
        FROM ${table}, t
        WHERE status IN ('pending', 'checking', 'sending') AND available_at <= t.now
          AND (status <> 'checking' OR ${check === true} OR (frequency_only AND ${check === "frequency"}))
        ORDER BY available_at, tenant_id, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE ${table} m SET status = c.next, changed_at = t.now,
        frequency_only = ${check === "frequency"}, limited = false,
        admitted_at = CASE WHEN c.next = 'sending' THEN t.now ELSE m.admitted_at END,
        attempts = m.attempts + CASE WHEN c.next = 'sending' THEN 1 ELSE 0 END,
        lease = CASE WHEN c.next IN ('checking', 'sending') THEN ${token} END,
        available_at = t.now + ${leaseMs}::integer * interval '1 millisecond',
        last_error_code = CASE WHEN c.next = 'unknown' THEN 'LEASE_EXPIRED' ELSE m.last_error_code END
      FROM candidate c, t WHERE (m.tenant_id, m.id) = (c.tenant_id, c.id)
      RETURNING m.tenant_id AS "tenantId", m.id, m.recipient_id AS "recipientId", m.channel,
        m.subject, m.topic, m.payload, m.status, m.schedule_key AS "scheduleKey", m.schedule_version::text AS version,
        to_char(m.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
        (extract(epoch FROM m.expires_at - t.now) * 1000)::text AS remaining,
        m.channel_index AS "channelIndex",
        m.attempts - m.attempt_base + CASE WHEN m.status = 'checking' THEN 1 ELSE 0 END AS "channelAttempt",
        m.attempts + CASE WHEN m.status = 'checking' THEN 1 ELSE 0 END AS attempt`,
  );
  if (!row) return { status: "idle" };
  if (row.status === "unknown")
    return { status: "expired", tenantId: row.tenantId, messageId: row.id };
  if (row.status === "expired")
    return { status: "deadline", tenantId: row.tenantId, messageId: row.id };
  const { status, remaining, version, channelIndex, ...rest } = row;
  return {
    status: status === "checking" ? "checking" : "claimed",
    remainingMs: remaining === null ? null : Number(remaining),
    delivery: {
      ...rest,
      version: version === null ? null : Number(version),
      idempotencyKey:
        channelIndex === 0 ? `message/${row.id}` : `message/${row.id}/channel/${channelIndex + 1}`,
    },
  };
}

async function lockLease(
  tx: SqlExecutor,
  table: SqlFragment,
  token: string,
  status: "checking" | "sending",
) {
  const [held] = await run<{ tenantId: string; recipientId: string }>(
    tx,
    sql`
      SELECT tenant_id AS "tenantId", recipient_id AS "recipientId" FROM ${table}
      WHERE lease = ${token} AND status = ${status} FOR UPDATE`,
  );
  return held;
}

export async function decide(
  executor: SqlExecutor,
  table: SqlFragment,
  token: string,
  decision: EligibilityDecision,
  clock?: Clock,
  limit?: FrequencyLimit,
): Promise<CheckResult> {
  if (typeof executor.transaction !== "function") throw rootRequired();
  return executor.transaction(async (tx) => {
    const recipient = await lockLease(tx, table, token, "checking");
    if (!recipient) return { status: "lease_lost" };
    let until = sql`${decision.action === "defer" ? decision.until : null}::timestamptz`;
    const limited = decision.action === "send" && limit !== undefined;
    if (limited) {
      // Serialize admissions, not provider calls. Read the window in the next
      // statement so it includes the winner even after waiting for its commit.
      await assertReadCommitted(tx);
      const { tenantId, recipientId } = recipient;
      const scope = JSON.stringify(["frequency", table.text, tenantId, recipientId]);
      await run(tx, sql`SELECT pg_advisory_xact_lock(hashtextextended(${scope},0))`);
      until = sql`(
        SELECT admitted_at + ${limit.windowMs}::bigint * interval '1 millisecond'
        FROM ${table}
        WHERE tenant_id = ${tenantId} AND recipient_id = ${recipientId}
          AND status IN ('sending','sent','unknown')
          AND admitted_at > instant.now - ${limit.windowMs}::bigint * interval '1 millisecond'
        ORDER BY admitted_at DESC LIMIT 1 OFFSET ${limit.maxMessages - 1}
      )`;
    }
    const [row] = await run<{
      status: "sending" | "skipped" | "pending" | "expired";
      remaining: string | null;
    }>(
      tx,
      sql`
        WITH instant AS MATERIALIZED (SELECT ${nowSql(clock?.now() ?? null)} AS now),
        t AS MATERIALIZED (SELECT now, ${until} AS until FROM instant),
        decision AS (
          SELECT CASE WHEN expires_at <= t.now OR expires_at <= t.until THEN 'expired'
                      WHEN t.until <= t.now THEN 'invalid'
                      WHEN t.until IS NOT NULL THEN 'pending'
                      WHEN ${decision.action === "skip"} THEN 'skipped' ELSE 'sending' END AS next
          FROM ${table}, t WHERE lease = ${token} AND available_at > t.now
        )
        UPDATE ${table} SET status = d.next, changed_at = t.now,
          limited = ${limited} AND t.until IS NOT NULL,
          admitted_at = CASE WHEN d.next = 'sending' THEN t.now ELSE admitted_at END,
          skip_reason = CASE WHEN d.next = 'skipped' THEN ${decision.action === "skip" ? decision.reason : null} END,
          attempts = attempts + CASE WHEN d.next = 'sending' THEN 1 ELSE 0 END,
          lease = CASE WHEN d.next = 'sending' THEN lease END,
          available_at = CASE WHEN d.next = 'pending' THEN t.until ELSE available_at END
        FROM decision d, t WHERE lease = ${token} AND d.next <> 'invalid'
        RETURNING status, (extract(epoch FROM expires_at - t.now) * 1000)::text AS remaining`,
    );
    if (!row) {
      if (decision.action === "defer") {
        const [live] = await run(
          tx,
          sql`SELECT id FROM ${table} WHERE lease=${token} AND available_at>${nowSql(clock?.now() ?? null)}`,
        );
        if (live) throw invalidInput("until", "not_future");
      }
      return { status: "lease_lost" };
    }
    if (row.status === "sending")
      return {
        status: "sending",
        remainingMs: row.remaining === null ? null : Number(row.remaining),
      };
    return { status: row.status === "pending" ? "deferred" : row.status };
  });
}

export async function settle(
  executor: SqlExecutor,
  table: SqlFragment,
  token: string,
  settlement: MessageSettlement,
  clock?: Clock,
): Promise<SettlementResult> {
  if (typeof executor.transaction !== "function") throw rootRequired();
  return executor.transaction(async (tx) => {
    if (!(await lockLease(tx, table, token, "sending"))) return { status: "lease_lost" };
    const reference = settlement.state === "sent" ? settlement.reference : null;
    const fallback = settlement.state === "fallback";
    const requeue = fallback || settlement.state === "pending";
    const delay = settlement.state === "pending" ? settlement.delayMs : 0;
    const [row] = await run<{ status: string }>(
      tx,
      sql`
        WITH t AS MATERIALIZED (SELECT ${nowSql(clock?.now() ?? null)} AS now,
          ${delay}::bigint * interval '1 millisecond' AS delay)
        , outcome AS (
          SELECT CASE
            WHEN ${requeue} AND replaced_by_id IS NOT NULL THEN 'cancelled'
            WHEN ${fallback} AND coalesce(jsonb_array_length(channels), 1) <= channel_index + 1 THEN 'failed'
            WHEN ${requeue} AND expires_at <= t.now + t.delay THEN 'expired'
            WHEN ${fallback} THEN 'pending'
            ELSE ${settlement.state} END AS next
          FROM ${table}, t WHERE lease = ${token} AND status = 'sending' AND available_at > t.now
        )
        UPDATE ${table}
        SET status = o.next,
          channel = CASE WHEN ${fallback} AND o.next = 'pending' THEN channels ->> (channel_index+1) ELSE channel END,
          channel_index = channel_index + CASE WHEN ${fallback} AND o.next = 'pending' THEN 1 ELSE 0 END,
          attempt_base = CASE WHEN ${fallback} AND o.next = 'pending' THEN attempts ELSE attempt_base END,
          attempts = attempts - CASE WHEN ${settlement.state === "expired"} THEN 1 ELSE 0 END,
          lease = NULL, last_error_code = ${"errorCode" in settlement ? settlement.errorCode : null},
          mailbox = ${reference?.mailbox ?? null}, provider_id = ${reference?.providerId ?? null},
          changed_at = t.now, available_at = t.now + t.delay
        FROM t, outcome o WHERE lease = ${token} RETURNING status`,
    );
    if (!row) return { status: "lease_lost" };
    if (row.status === "expired" || row.status === "cancelled") return { status: row.status };
    if (fallback) return { status: row.status === "pending" ? "fallback" : "failed" };
    return { status: "settled" };
  });
}
