import {
  defineMigrations,
  ident,
  sql,
  unsafeRawSql,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { NotificationsError } from "./errors.ts";
import type {
  ClaimedDelivery,
  DeliveryState,
  InboxPosition,
  Notification,
  NotificationsStore,
  Preferences,
  Publication,
} from "./index.ts";

/** The schema used when the consumer passes none. */
export const defaultSchema = "notifications";

/**
 * The Notifications migrations. Apply them with `migrate` from `@makerkit/stack-kit/sql`,
 * or render them for another migration tool with `renderSql`.
 */
export const migrations = defineMigrations({
  namespace: "notifications",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.preference (
  tenant_id text NOT NULL,
  recipient_id text NOT NULL,
  topic text NOT NULL,
  inbox boolean NOT NULL,
  email boolean NOT NULL,
  CONSTRAINT preference_pkey PRIMARY KEY (tenant_id, recipient_id, topic)
);
CREATE TABLE __SCHEMA__.notification (
  id text NOT NULL,
  tenant_id text NOT NULL,
  recipient_id text NOT NULL,
  event_key text NOT NULL,
  topic text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  defaults jsonb NOT NULL,
  inbox boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  email_state text NOT NULL,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease text,
  attempt integer NOT NULL DEFAULT 0,
  last_error_code text,
  CONSTRAINT notification_pkey PRIMARY KEY (id),
  CONSTRAINT notification_event_key UNIQUE (tenant_id, recipient_id, event_key),
  CONSTRAINT notification_lease_key UNIQUE (lease),
  CONSTRAINT notification_email_state_check
    CHECK (email_state IN ('suppressed','pending','sending','sent','failed')),
  CONSTRAINT notification_attempt_check CHECK (CASE email_state
    WHEN 'suppressed' THEN attempt = 0
    WHEN 'pending' THEN attempt >= 0
    ELSE attempt >= 1
  END),
  CONSTRAINT notification_lease_check CHECK ((email_state = 'sending') = (lease IS NOT NULL)),
  CONSTRAINT notification_last_error_code_check
    CHECK (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
);
CREATE INDEX notification_inbox
  ON __SCHEMA__.notification (tenant_id, recipient_id, created_at DESC, id DESC) WHERE inbox;
CREATE INDEX notification_unread
  ON __SCHEMA__.notification (tenant_id, recipient_id) WHERE inbox AND read_at IS NULL;
CREATE INDEX notification_ready
  ON __SCHEMA__.notification (available_at, id) WHERE email_state IN ('pending','sending');
`,
    },
  ],
});

/** Options for {@link postgresNotificationsStore}. */
export interface PostgresNotificationsStoreOptions {
  /** PostgreSQL schema holding the tables; defaults to `notifications`. */
  readonly schema?: string;
}

/** Microsecond-precision text used in cursors, so rows with close timestamps never skip. */
const createdAtPosition = unsafeRawSql(
  `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
);
/** ISO 8601 UTC text with millisecond precision, as `Date.prototype.toISOString` writes it. */
const createdAtIso = unsafeRawSql(
  `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
);
const readAtIso = unsafeRawSql(
  `to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
);

interface Tables {
  readonly notification: SqlFragment;
  readonly preference: SqlFragment;
}

interface ClaimedRow {
  id: string;
  topic: string;
  title: string;
  body: string;
  createdAt: string;
  tenantId: string;
  recipientId: string;
  attempt: number | string;
  finalLeaseExpired: boolean;
}

/** `now` from the injected clock, or the database clock when none was injected. */
function nowSql(now: Date | null): SqlFragment {
  return sql`COALESCE(${now?.toISOString() ?? null}::timestamptz, clock_timestamp())`;
}

function createStore(executor: SqlExecutor, tables: Tables, bound = false): NotificationsStore {
  const { notification, preference } = tables;
  const run = async <Row>(query: SqlFragment) =>
    (await executor.query<Row>(query.text, query.values)).rows;
  const publicationColumns = sql`id, inbox, email_state <> 'suppressed' AS email`;

  return {
    bound,
    async publish(scope, input, id, now) {
      const defaults = JSON.stringify({ inbox: input.defaults.inbox, email: input.defaults.email });
      const [created] = await run<Omit<Publication, "status">>(sql`
        INSERT INTO ${notification}
          (tenant_id, recipient_id, event_key, topic, title, body, defaults, id, inbox,
           email_state, created_at, available_at)
        SELECT ${scope.tenantId}, ${scope.recipientId}, ${input.key}, ${input.topic},
          ${input.title}, ${input.body}, ${defaults}::text::jsonb, ${id},
          COALESCE(p.inbox, ${input.defaults.inbox}),
          CASE WHEN COALESCE(p.email, ${input.defaults.email}) THEN 'pending' ELSE 'suppressed' END,
          t.now, t.now
        FROM (SELECT ${nowSql(now)} AS now) AS t
        LEFT JOIN ${preference} p
          ON p.tenant_id = ${scope.tenantId} AND p.recipient_id = ${scope.recipientId}
          AND p.topic = ${input.topic}
        ON CONFLICT (tenant_id, recipient_id, event_key) DO NOTHING
        RETURNING ${publicationColumns}`);
      if (created) return { status: "published", ...created };

      // Older postgres.js clients encoded the serialized defaults a second time.
      // Compare the original string as well so those receipts remain replayable.
      const [existing] = await run<Omit<Publication, "status">>(sql`
        SELECT ${publicationColumns} FROM ${notification}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId}
          AND event_key = ${input.key} AND topic = ${input.topic} AND title = ${input.title}
          AND body = ${input.body}
          AND defaults IN (${defaults}::text::jsonb, to_jsonb(${defaults}::text))`);
      if (!existing) {
        throw new NotificationsError(
          "CONFLICT",
          "The notification key is already bound to different content.",
        );
      }
      return { status: "duplicate", ...existing };
    },

    inbox(scope, { limit, after }) {
      const position = after
        ? sql`AND (created_at, id) < (${after.at}::timestamptz, ${after.id}::text)`
        : sql``;
      return run<Notification & { position: InboxPosition }>(sql`
        SELECT id, topic, title, body,
          ${createdAtIso} AS "createdAt",
          ${readAtIso} AS "readAt",
          json_build_object('at', ${createdAtPosition}, 'id', id) AS position
        FROM ${notification}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId} AND inbox
          ${position}
        ORDER BY created_at DESC, id DESC LIMIT ${limit}`);
    },

    async unreadCount(scope) {
      const [row] = await run<{ count: number | string }>(sql`
        SELECT count(*)::int AS count FROM ${notification}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId}
          AND inbox AND read_at IS NULL`);
      return Number(row?.count ?? 0);
    },

    async markRead(scope, id, now) {
      const updated = await run(sql`
        UPDATE ${notification} SET read_at = ${nowSql(now)}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId}
          AND id = ${id} AND inbox AND read_at IS NULL
        RETURNING id`);
      if (updated.length > 0) return { status: "read" };
      // A separate statement takes a fresh snapshot. When the update waited for a concurrent
      // markRead, its own snapshot still shows the row unread. read_at is only ever set, so a
      // row that exists now and was not updated above is already read. An already-read
      // notification is reported without rewriting its row.
      const [existing] = await run(sql`
        SELECT id FROM ${notification}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId}
          AND id = ${id} AND inbox AND read_at IS NOT NULL`);
      return existing ? { status: "already_read" } : null;
    },

    async preferences(scope, topic) {
      const [row] = await run<Preferences>(sql`
        SELECT inbox, email FROM ${preference}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId}
          AND topic = ${topic}`);
      return row ? { inbox: row.inbox, email: row.email } : null;
    },

    async setPreferences(scope, topic, preferences) {
      await run(sql`
        INSERT INTO ${preference} (tenant_id, recipient_id, topic, inbox, email)
        VALUES (${scope.tenantId}, ${scope.recipientId}, ${topic}, ${preferences.inbox},
          ${preferences.email})
        ON CONFLICT (tenant_id, recipient_id, topic) DO UPDATE
        SET inbox = excluded.inbox, email = excluded.email`);
    },

    async deliveryStatus(scope, id) {
      const [row] = await run<{
        status: DeliveryState;
        attempts: number | string;
        lastErrorCode: string | null;
      }>(sql`
        SELECT email_state AS status, attempt AS attempts, last_error_code AS "lastErrorCode"
        FROM ${notification}
        WHERE tenant_id = ${scope.tenantId} AND recipient_id = ${scope.recipientId}
          AND id = ${id}`);
      return row ? { ...row, attempts: Number(row.attempts) } : null;
    },

    async claim(token, now, leaseMs, maxAttempts): Promise<ClaimedDelivery | null> {
      // The lease lets another worker reclaim the delivery if this one stalls. A due `sending`
      // row is such an expired lease; when it held the last allowed attempt it is leased
      // without counting another attempt, so the service can fail it without resending. A
      // `pending` row always gets its attempt, whatever its count.
      const [row] = await run<ClaimedRow>(sql`
        WITH t AS (SELECT ${nowSql(now)} AS now),
        next AS (
          SELECT id, email_state = 'sending' AND attempt >= ${maxAttempts}::integer AS expired
          FROM ${notification}
          WHERE email_state IN ('pending','sending') AND available_at <= (SELECT now FROM t)
          ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE ${notification} n
        SET email_state = 'sending', lease = ${token},
          attempt = CASE WHEN next.expired THEN n.attempt ELSE n.attempt + 1 END,
          available_at = (SELECT now FROM t) + ${leaseMs}::integer * interval '1 millisecond'
        FROM next WHERE n.id = next.id
        RETURNING n.id, n.topic, n.title, n.body,
          ${createdAtIso} AS "createdAt",
          n.tenant_id AS "tenantId", n.recipient_id AS "recipientId", n.attempt,
          next.expired AS "finalLeaseExpired"`);
      if (!row) return null;
      const { tenantId, recipientId, attempt, finalLeaseExpired, ...content } = row;
      return {
        scope: { tenantId, recipientId },
        notification: content,
        attempt: Number(attempt),
        finalLeaseExpired,
        idempotencyKey: `notification-email/${content.id}`,
      };
    },

    async settle(token, settlement, now, clock) {
      // PostgreSQL can sample its clock after taking the row lock. An injected
      // instant was sampled before the query, so never apply it across a lock wait.
      const lock = clock ? sql`FOR UPDATE SKIP LOCKED` : sql`FOR UPDATE`;
      let instant = now;
      for (;;) {
        const rows = await run(sql`
          WITH held AS (
            SELECT id, available_at FROM ${notification}
            WHERE lease = ${token} AND email_state = 'sending' ${lock}
          ), checked AS MATERIALIZED (
            SELECT id, available_at, ${nowSql(instant)} AS settled_at FROM held
          )
          UPDATE ${notification} AS n
          SET email_state = ${settlement.state}, lease = NULL,
            last_error_code = ${settlement.errorCode},
            available_at = checked.settled_at + ${settlement.delayMs}::bigint * interval '1 millisecond'
          FROM checked
          WHERE n.id = checked.id AND checked.available_at > checked.settled_at
          RETURNING n.id`);
        if (rows.length > 0) return { status: "settled" };
        if (!clock) return { status: "lease_lost" };

        // A read receipt may have locked a still-live claim. Wait without writing,
        // then recheck the token and expiry with fresh time before settling.
        const held = await run(sql`
          SELECT id FROM ${notification}
          WHERE lease = ${token} AND email_state = 'sending'
            AND available_at > ${nowSql(instant)} FOR UPDATE`);
        if (held.length === 0) return { status: "lease_lost" };
        instant = clock.now();
      }
    },

    inTransaction(tx) {
      if (typeof tx.transaction === "function" || (!bound && tx === executor)) {
        throw new NotificationsError(
          "TRANSACTION_REQUIRED",
          "Pass the executor from the host transaction callback.",
        );
      }
      return createStore(tx, tables, true);
    },
  };
}

/**
 * The PostgreSQL store for `createNotifications`. Apply {@link migrations} to the same schema
 * first.
 *
 * @example
 * ```ts
 * const notifications = createNotifications({ store: postgresNotificationsStore(fromPg(pool)) });
 * ```
 */
export function postgresNotificationsStore(
  executor: SqlExecutor,
  options: PostgresNotificationsStoreOptions = {},
): NotificationsStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  return createStore(executor, {
    notification: ident(schema, "notification"),
    preference: ident(schema, "preference"),
  });
}
