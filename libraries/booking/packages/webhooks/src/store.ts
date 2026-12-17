import { WebhookError } from "./types.ts";
import type { WebhookEvent, WebhookExecutor } from "./types.ts";

type Claim =
  | { status: "drained" | "busy" | "retry_scheduled" }
  | { status: "claimed"; event: WebhookEvent };

function decodeClaim(rows: Record<string, unknown>[], tenantId: string): Claim {
  const row = rows[0];
  if (!row)
    throw new WebhookError("cursor_missing", "Initialize the webhook consumer before dispatching.");
  switch (row.status) {
    case "drained":
    case "busy":
    case "retry_scheduled":
      return { status: row.status };
    case "gap":
      throw new WebhookError("outbox_gap", "The next booking outbox position is missing.");
    case "claimed":
      if (
        typeof row.event_id === "string" &&
        typeof row.booking_id === "string" &&
        typeof row.sequence === "number" &&
        Number.isSafeInteger(row.sequence) &&
        row.sequence > 0 &&
        typeof row.outbox_position === "string" &&
        /^[1-9]\d{0,18}$/.test(row.outbox_position) &&
        typeof row.occurred_at === "string" &&
        typeof row.type === "string" &&
        row.payload !== null &&
        typeof row.payload === "object" &&
        !Array.isArray(row.payload)
      ) {
        return {
          status: "claimed",
          event: {
            version: 1,
            tenantId,
            eventId: row.event_id,
            bookingId: row.booking_id,
            sequence: row.sequence,
            position: row.outbox_position,
            occurredAt: row.occurred_at,
            type: row.type,
            payload: row.payload as Record<string, unknown>,
          },
        };
      }
  }
  throw new WebhookError("storage_failed", "The booking outbox returned an invalid claim.");
}

export function createStore(executor: WebhookExecutor, schema: string) {
  const cursors = `"${schema}".booking_webhook_cursors`;
  const heads = `"${schema}".booking_event_heads`;
  const events = `"${schema}".booking_events`;

  async function query(sql: string, params: unknown[]) {
    try {
      return (await executor.query(sql, params)).rows;
    } catch {
      throw new WebhookError("storage_failed", "Booking outbox storage operation failed.");
    }
  }

  return {
    async initialize(tenantId: string, consumerId: string, latest: boolean) {
      await query(
        `
        INSERT INTO ${cursors} (tenant_id, consumer_id, position)
        VALUES ($1, $2, CASE WHEN $3::boolean THEN
          COALESCE((SELECT last_position FROM ${heads} WHERE tenant_id = $1), 0) ELSE 0 END)
        ON CONFLICT (tenant_id, consumer_id) DO NOTHING
      `,
        [tenantId, consumerId, latest],
      );
    },

    async claim(
      tenantId: string,
      consumerId: string,
      token: string,
      leaseMs: number,
    ): Promise<Claim> {
      const rows = await query(
        `
        WITH locked AS MATERIALIZED (
          SELECT position, lease_until, retry_at FROM ${cursors}
          WHERE tenant_id = $1 AND consumer_id = $2 FOR UPDATE
        ), decision AS MATERIALIZED (
          SELECT locked.*, date_trunc('milliseconds', clock_timestamp()) AS decision_time,
            COALESCE((SELECT last_position FROM ${heads} WHERE tenant_id = $1), 0) AS head
          FROM locked
        ), candidate AS MATERIALIZED (
          SELECT e.id AS event_id, e.booking_id, e.sequence, e.outbox_position::text,
            to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
            e.type, e.payload
          FROM decision d JOIN ${events} e ON e.tenant_id = $1
            AND e.outbox_position = CASE WHEN d.position < d.head THEN d.position + 1 END
          WHERE (d.lease_until IS NULL OR d.lease_until <= d.decision_time)
            AND (d.retry_at IS NULL OR d.retry_at <= d.decision_time)
        ), claimed AS (
          UPDATE ${cursors} c
          SET lease_token = $3, lease_until = d.decision_time + $4::integer * interval '1 millisecond',
            retry_at = NULL
          FROM decision d CROSS JOIN candidate e
          WHERE c.tenant_id = $1 AND c.consumer_id = $2
          RETURNING e.*
        )
        SELECT CASE
          WHEN d.lease_until > d.decision_time THEN 'busy'
          WHEN d.retry_at > d.decision_time THEN 'retry_scheduled'
          WHEN d.head <= d.position THEN 'drained'
          WHEN e.event_id IS NULL THEN 'gap'
          ELSE 'claimed'
        END AS status, e.* FROM decision d LEFT JOIN claimed e ON true
      `,
        [tenantId, consumerId, token, leaseMs],
      );
      return decodeClaim(rows, tenantId);
    },

    async settle(
      tenantId: string,
      consumerId: string,
      token: string,
      position: string,
      retryDelayMs: number | null,
    ): Promise<boolean> {
      const rows = await query(
        `
        WITH locked AS MATERIALIZED (
          SELECT position, lease_token, lease_until FROM ${cursors}
          WHERE tenant_id = $1 AND consumer_id = $2 FOR UPDATE
        ), decision AS MATERIALIZED (
          SELECT locked.*, date_trunc('milliseconds', clock_timestamp()) AS decision_time FROM locked
        )
        UPDATE ${cursors} c
        SET position = CASE WHEN $5::integer IS NULL THEN $4::bigint ELSE c.position END,
          lease_token = NULL, lease_until = NULL,
          retry_at = d.decision_time + $5::integer * interval '1 millisecond'
        FROM decision d
        WHERE c.tenant_id = $1 AND c.consumer_id = $2
          AND d.lease_token = $3 AND d.lease_until > d.decision_time
          AND d.position = $4::bigint - 1
        RETURNING true AS settled
      `,
        [tenantId, consumerId, token, position, retryDelayMs],
      );
      return rows[0]?.settled === true;
    },
  };
}
