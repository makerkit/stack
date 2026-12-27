import { isStackError } from "@makerkit/stack-kit";
import { copySettlement, parseCancellation, parseListFilter } from "./validation.ts";
import { routingMigration } from "./routing-migration.ts";
import { lifecycleMigration } from "./migration.ts";
import { claim, decide, settle } from "./dispatch.ts";
import {
  run,
  nowSql,
  isReferenceConflict,
  lockSubject,
  lockMessageSubject,
  schedule,
  receipt,
  reconcile,
} from "./queries.ts";
import {
  assertReadCommitted,
  defineMigrations,
  ident,
  joinSql,
  runOnSession,
  sql,
  validateSchemaName,
  withSerializedSavepoint,
} from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { MessagingError, rootRequired } from "./errors.ts";
import type { MessageEvent, MessageListFilter, MessageSummary, MessagingStore } from "./index.ts";

export const defaultSchema = "messaging";

/** Independent of the Notifications schema. */
export const migrations = defineMigrations({
  namespace: "messaging",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.message (
  tenant_id text NOT NULL,
  id text NOT NULL,
  recipient_id text NOT NULL,
  event_key text NOT NULL,
  subject text NOT NULL,
  topic text NOT NULL,
  channel text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  requested_at timestamptz,
  send_at timestamptz NOT NULL,
  available_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  last_error_code text,
  lease text,
  mailbox text,
  provider_id text,
  CONSTRAINT message_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT message_event_key UNIQUE (tenant_id, recipient_id, event_key),
  CONSTRAINT message_reference_key UNIQUE (tenant_id, mailbox, provider_id),
  CONSTRAINT message_lease_key UNIQUE (lease),
  CONSTRAINT message_status_check CHECK (status IN ('pending','sending','sent','failed','unknown','cancelled')),
  CONSTRAINT message_schedule_check CHECK (requested_at IS NULL OR requested_at = send_at),
  CONSTRAINT message_attempt_check CHECK (attempts >= 0 AND (attempts > 0 OR status IN ('pending','cancelled'))),
  CONSTRAINT message_lease_check CHECK ((status = 'sending') = (lease IS NOT NULL)),
  CONSTRAINT message_reference_check CHECK (
    (status = 'sent') = (mailbox IS NOT NULL) AND
    (status = 'sent') = (provider_id IS NOT NULL)
  ),
  CONSTRAINT message_error_check CHECK (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
);
CREATE INDEX message_history ON __SCHEMA__.message (tenant_id, subject, send_at DESC, id DESC);
CREATE INDEX message_ready ON __SCHEMA__.message (available_at, tenant_id, id)
  WHERE status IN ('pending','sending');
`,
    },
    lifecycleMigration,
    routingMigration,
    {
      version: 4,
      name: "0004_delivery_recovery",
      sql: `
ALTER TABLE __SCHEMA__.message DROP CONSTRAINT message_error_check,
  ADD CONSTRAINT message_error_check CHECK (last_error_code COLLATE "C" ~ '^[A-Z][A-Z0-9_]{0,63}$'
    OR (status='failed' AND last_error_code COLLATE "C" ~ '^PROVIDER_[A-Za-z0-9][A-Za-z0-9_.-]{0,54}$'));
CREATE INDEX message_issues ON __SCHEMA__.message (tenant_id, send_at DESC, id DESC)
  WHERE status IN ('failed','unknown','sending') OR receipt_status='failed';
`,
    },
  ],
});

export interface PostgresMessagingStoreOptions {
  /** PostgreSQL schema, defaulting to messaging. */
  readonly schema?: string;
}

function selection(filter: MessageListFilter): SqlFragment {
  const recipient =
    filter.recipientId === undefined ? sql`` : sql`AND recipient_id = ${filter.recipientId}`;
  const topics =
    filter.topics === undefined
      ? sql``
      : sql`AND topic IN (${joinSql(filter.topics.map((topic) => sql`${topic}`))})`;
  const subject = filter.subject === undefined ? sql`TRUE` : sql`subject=${filter.subject}`;
  return sql`${subject} ${recipient} ${topics}`;
}

// A later poll or reconciliation persists the expired lease.
const expiredSend = sql`(status='sending' AND available_at<=t.now)`;
const summary = sql`
  id, recipient_id AS "recipientId", coalesce(event_key,schedule_key) AS key, subject, topic, channel, CASE WHEN ${expiredSend} THEN 'unknown' ELSE status END AS status,
  coalesce(channels, jsonb_build_array(channel)) AS channels,
  to_char(send_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "sendAt",
  schedule_key AS "scheduleKey",to_json(schedule_version) AS version,
  replaced_by_id AS "replacedById",skip_reason AS "skipReason",
  to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
  CASE WHEN status='pending' THEN to_char(available_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS "nextAttemptAt",
  CASE WHEN receipt_status IS NOT NULL THEN json_build_object('status',receipt_status,
    'at',to_char(receipt_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS receipt,
  attempts, CASE WHEN ${expiredSend} THEN 'LEASE_EXPIRED' ELSE last_error_code END AS "lastErrorCode",
  CASE WHEN mailbox IS NOT NULL
    THEN json_build_object('mailbox', mailbox, 'providerId', provider_id)
  END AS reference`;

function transactionRequired(): MessagingError {
  return new MessagingError(
    "TRANSACTION_REQUIRED",
    "Pass the executor from the transaction callback.",
  );
}

async function checkTransaction(tx: SqlExecutor) {
  try {
    await assertReadCommitted(tx);
  } catch (error) {
    if (!isStackError(error, "UNSUPPORTED_ISOLATION")) throw error;
    if (error.details["reason"] === "no_transaction") throw transactionRequired();
    throw new MessagingError("UNSUPPORTED_ISOLATION", "Join a READ COMMITTED transaction.");
  }
}

function createStore(executor: SqlExecutor, schema: string, bound: boolean): MessagingStore {
  const table = ident(schema, "message");
  const events = ident(schema, "message_event");

  // Reserve the session until any rollback has finished, even if a caller
  // catches a conflicting batch or provider ID and commits its own changes.
  async function atomic<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const checked = async (tx: SqlExecutor) => {
      await checkTransaction(tx);
      return work(tx);
    };
    if (!bound) {
      if (typeof executor.transaction !== "function") throw transactionRequired();
      return executor.transaction(checked);
    }
    try {
      return await withSerializedSavepoint(executor, checked);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "25P01")
        throw transactionRequired();
      throw error;
    }
  }

  // Reserve the connection across the isolation probe and every statement of
  // a joined operation. A sibling rollback must never undo an acknowledged write.
  function onSession<T>(work: () => Promise<T>): Promise<T> {
    if (!bound && typeof executor.transaction === "function") return work();
    return runOnSession(executor, async () => {
      if (bound) await checkTransaction(executor);
      return work();
    });
  }

  return {
    bound,
    inTransaction(tx) {
      if (!tx || typeof tx.query !== "function" || tx.transaction || (!bound && tx === executor)) {
        throw transactionRequired();
      }
      return createStore(tx, schema, true);
    },
    schedule(tenantId, input, clock) {
      return atomic((tx) => schedule(tx, table, tenantId, input, clock));
    },
    receipt(tenantId, input, clock) {
      return atomic((tx) => receipt(tx, table, tenantId, input, clock));
    },
    async reconcile(tenantId, input, clock) {
      try {
        return await atomic((tx) => reconcile(tx, table, tenantId, input, clock));
      } catch (error) {
        if (!isReferenceConflict(error)) throw error;
        throw new MessagingError("CONFLICT", "The provider reference belongs to another message.");
      }
    },
    get(tenantId, id, clock) {
      return onSession(async () => {
        const [row] = await run<MessageSummary>(
          executor,
          sql`
            SELECT ${summary} FROM ${table},(SELECT ${nowSql(clock?.now() ?? null)} AS now) t
            WHERE tenant_id = ${tenantId} AND id = ${id}`,
        );
        return row ?? null;
      });
    },
    history(tenantId, id, limit, after) {
      return onSession(() =>
        run<MessageEvent & { seq: string }>(
          executor,
          sql`
            SELECT e.seq::text, kind AS type, status, attempts, channel, channel_attempt AS "channelAttempt", reason, receipt, replaced_by_id AS "replacedById",
              to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "at",
              to_char(next_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "nextAttemptAt"
            FROM ${events} e WHERE tenant_id = ${tenantId} AND message_id = ${id} AND e.seq > ${after}::bigint
            ORDER BY e.seq LIMIT ${limit}`,
        ),
      );
    },
    publish(tenantId, input, id, now) {
      return onSession(async () => {
        const payload = JSON.stringify(input.payload);
        const [inserted] = await run<{ id: string }>(
          executor,
          sql`
            INSERT INTO ${table} (
              tenant_id, recipient_id, event_key, id, subject, topic, channel, channels, payload,
              requested_at, send_at, available_at, expires_at, changed_at
            ) SELECT ${tenantId}, ${input.recipientId}, ${input.key}, ${id}, ${input.subject},
              ${input.topic}, ${input.channel}, ${JSON.stringify(input.channels)}::text::jsonb, ${payload}::text::jsonb, ${input.sendAt}::timestamptz,
              coalesce(${input.sendAt}::timestamptz, t.now), coalesce(${input.sendAt}::timestamptz, t.now),
              ${input.expiresAt}::timestamptz, t.now
            FROM (SELECT ${nowSql(now)} AS now) t
            ON CONFLICT (tenant_id, recipient_id, event_key) DO NOTHING RETURNING id`,
        );
        if (inserted) return { status: "published", id: inserted.id };

        // A new snapshot sees the concurrent winner after waiting on its key.
        // Compare immutable request fields, including omission of the schedule.
        const [existing] = await run<{ id: string }>(
          executor,
          sql`
            SELECT id FROM ${table}
            WHERE tenant_id = ${tenantId} AND recipient_id = ${input.recipientId} AND event_key = ${input.key}
              AND subject = ${input.subject} AND topic = ${input.topic} AND coalesce(channels, jsonb_build_array(channel)) = ${JSON.stringify(input.channels)}::text::jsonb
              AND expires_at IS NOT DISTINCT FROM ${input.expiresAt}::timestamptz
              AND payload = ${payload}::text::jsonb AND requested_at IS NOT DISTINCT FROM ${input.sendAt}::timestamptz`,
        );
        if (!existing)
          throw new MessagingError("CONFLICT", "The key is already bound to another message.");
        return { status: "duplicate", id: existing.id };
      });
    },
    async cancel(tenantId, request, clock) {
      // Capture the complete selector before waiting for a transaction or subject lock.
      const input = parseCancellation(request);
      const cancel = async (tx: SqlExecutor, filter: SqlFragment) => {
        const [result] = await run<{ count: string | number }>(
          tx,
          sql`
            WITH targets AS MATERIALIZED (
              SELECT id FROM ${table}
              WHERE tenant_id = ${tenantId} AND status IN ('pending', 'checking') AND ${filter}
              ORDER BY id FOR UPDATE
            ), cancelled AS (
              UPDATE ${table} m
              SET status = 'cancelled', lease = NULL, changed_at = ${nowSql(clock?.now() ?? null)}
              FROM targets t WHERE m.tenant_id = ${tenantId} AND m.id = t.id RETURNING 1
            )
            SELECT count(*) AS count FROM cancelled`,
        );
        return { cancelled: Number(result?.count ?? 0) };
      };
      if (input.id !== undefined) {
        const filter = sql`id = ${input.id}`;
        if (!bound) return onSession(() => cancel(executor, filter));
        return atomic(async (tx) => {
          if (!(await lockMessageSubject(tx, table, tenantId, filter))) return { cancelled: 0 };
          return cancel(tx, filter);
        });
      }
      return atomic(async (tx) => {
        await lockSubject(tx, table, tenantId, input.subject);
        return cancel(tx, selection(input));
      });
    },
    async list(tenantId, request, limit, after, clock) {
      const filter = parseListFilter(request);
      const older = after
        ? sql`AND (send_at, id) < (${after.sendAt}::timestamptz, ${after.id})`
        : sql``;
      return onSession(async () => {
        let issue = sql``;
        if (filter.status === "unknown") issue = sql`AND (status='unknown' OR ${expiredSend})`;
        if (filter.status === "failed")
          issue = sql`AND (status='failed' OR receipt_status='failed')`;
        return run<MessageSummary>(
          executor,
          sql`
            SELECT ${summary} FROM ${table},(SELECT ${nowSql(clock?.now() ?? null)} AS now) t
            WHERE tenant_id = ${tenantId} AND ${selection(filter)} ${issue} ${older}
            ORDER BY send_at DESC, id DESC LIMIT ${limit}`,
        );
      });
    },
    getByReference(tenantId, reference) {
      return onSession(async () => {
        const [row] = await run<MessageSummary>(
          executor,
          sql`
            SELECT ${summary} FROM ${table},(SELECT statement_timestamp() AS now) t
            WHERE tenant_id = ${tenantId} AND mailbox = ${reference.mailbox} AND provider_id = ${reference.providerId}`,
        );
        return row ?? null;
      });
    },
    async decide(token, decision, clock, limit) {
      if (bound) throw rootRequired();
      return decide(executor, table, token, decision, clock, limit);
    },
    async claim(token, now, leaseMs, check = false) {
      // An executor supplied directly from a transaction must never expose
      // uncommitted messages to a provider, even if it bypassed inTransaction.
      if (bound || typeof executor.transaction !== "function") throw rootRequired();
      return claim(executor, table, token, now, leaseMs, check);
    },
    async settle(token, input, clock) {
      if (bound) throw rootRequired();
      const settlement = copySettlement(input);
      try {
        return await settle(executor, table, token, settlement, clock);
      } catch (error) {
        // Provider IDs belong to one message per tenant and mailbox. Preserve
        // the original binding and never retry an ambiguous acceptance.
        if (settlement.state !== "sent" || !isReferenceConflict(error)) throw error;
        const ambiguous = await settle(
          executor,
          table,
          token,
          { state: "unknown", errorCode: "REFERENCE_CONFLICT" },
          clock,
        );
        if (ambiguous.status === "lease_lost") return ambiguous;
        return { status: "reference_conflict" };
      }
    },
  };
}

/** Use a transactional root executor for delivery and join host writes via inTransaction. */
export function postgresMessagingStore(
  executor: SqlExecutor,
  options: PostgresMessagingStoreOptions = {},
): MessagingStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  // A Stack Kit transaction callback can also be passed straight to the factory.
  const bound =
    typeof executor.transaction !== "function" && typeof executor.savepoint === "function";
  return createStore(executor, schema, bound);
}
