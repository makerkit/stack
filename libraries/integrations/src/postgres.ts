import {
  defineMigrations,
  ident,
  joinSql,
  sql,
  unsafeRawSql,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { IntegrationError } from "./errors.ts";
import type {
  Delivery,
  DeliveryClaim,
  DeliveryPosition,
  DeliverySettlement,
  IntegrationStore,
  ReplayResult,
  Subscription,
} from "./index.ts";

/** The schema used when the consumer passes none. */
export const defaultSchema = "integrations";

/**
 * The Integrations migrations. Apply them with `migrate` from `@makerkit/stack-kit/sql`, or
 * render them for another migration tool with `renderSql`.
 */
export const migrations = defineMigrations({
  namespace: "integrations",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.receipt (
  tenant text NOT NULL,
  source text NOT NULL,
  delivery_id text NOT NULL,
  digest bytea NOT NULL,
  received timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT receipt_pkey PRIMARY KEY (tenant, source, delivery_id)
);
CREATE INDEX receipt_retention ON __SCHEMA__.receipt (received, tenant, source, delivery_id);

CREATE TABLE __SCHEMA__.subscription (
  tenant text NOT NULL,
  id text NOT NULL,
  endpoint text NOT NULL,
  topics text[] NOT NULL,
  key_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  disabled_at timestamptz,
  CONSTRAINT subscription_pkey PRIMARY KEY (tenant, id)
);

CREATE TABLE __SCHEMA__.event (
  tenant text NOT NULL,
  id text NOT NULL,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivery_count integer NOT NULL,
  CONSTRAINT event_pkey PRIMARY KEY (tenant, id)
);

CREATE TABLE __SCHEMA__.delivery (
  tenant text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subscription text NOT NULL,
  event text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  body text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  total_attempts bigint NOT NULL DEFAULT 0,
  last_status integer,
  last_failure text,
  available timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease uuid,
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  final_attempt boolean NOT NULL DEFAULT false,
  replay_requested boolean NOT NULL DEFAULT false,
  CONSTRAINT delivery_pkey PRIMARY KEY (tenant, id),
  CONSTRAINT delivery_event_subscription_key UNIQUE (tenant, event, subscription),
  CONSTRAINT delivery_event_fkey FOREIGN KEY (tenant, event)
    REFERENCES __SCHEMA__.event (tenant, id),
  CONSTRAINT delivery_subscription_fkey FOREIGN KEY (tenant, subscription)
    REFERENCES __SCHEMA__.subscription (tenant, id) ON DELETE CASCADE,
  CONSTRAINT delivery_status_check
    CHECK (status IN ('pending','sending','delivered','failed')),
  CONSTRAINT delivery_body_check CHECK (octet_length(body) <= 1048576),
  CONSTRAINT delivery_lease_check CHECK ((status = 'sending') = (lease IS NOT NULL)),
  CONSTRAINT delivery_attempts_check CHECK (attempts >= 0 AND total_attempts >= attempts),
  CONSTRAINT delivery_final_attempt_check CHECK (NOT final_attempt OR status = 'sending'),
  -- Only an in-flight attempt can carry a replay request; settling or reaping it consumes it.
  CONSTRAINT delivery_replay_requested_check CHECK (NOT replay_requested OR status = 'sending'),
  CONSTRAINT delivery_last_failure_check CHECK (last_failure IN
    ('deadline','canceled','key_lookup','transport','http','gone','permanent','lease_expired'))
);
CREATE INDEX delivery_ready ON __SCHEMA__.delivery (tenant, available, id)
  WHERE status IN ('pending','sending');
CREATE INDEX delivery_history ON __SCHEMA__.delivery (tenant, created DESC, id DESC);
CREATE INDEX delivery_history_status
  ON __SCHEMA__.delivery (tenant, status, created DESC, id DESC);
CREATE INDEX delivery_subscription_ready ON __SCHEMA__.delivery (tenant, subscription, available)
  WHERE status IN ('pending','sending') AND NOT final_attempt;
CREATE INDEX delivery_final_attempt ON __SCHEMA__.delivery (tenant, available, id)
  WHERE status = 'sending' AND final_attempt;

CREATE TABLE __SCHEMA__.tenant_ready (
  tenant text NOT NULL,
  available timestamptz,
  CONSTRAINT tenant_ready_pkey PRIMARY KEY (tenant)
);
CREATE INDEX tenant_ready_due ON __SCHEMA__.tenant_ready (available, tenant)
  WHERE available IS NOT NULL;

-- Keeps tenant_ready.available at the earliest time a worker has something to do for the
-- tenant: the head of each enabled subscription's queue, or an expired final attempt.
CREATE FUNCTION __SCHEMA__.refresh_ready(target_tenant text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  next_available timestamptz;
BEGIN
  INSERT INTO __SCHEMA__.tenant_ready (tenant) VALUES (target_tenant) ON CONFLICT DO NOTHING;
  -- Read the candidates after serializing with other writers for this tenant.
  PERFORM 1 FROM __SCHEMA__.tenant_ready WHERE tenant = target_tenant FOR UPDATE;
  SELECT LEAST(
    (SELECT min(head.available)
     FROM __SCHEMA__.subscription s
     CROSS JOIN LATERAL (
       SELECT d.available FROM __SCHEMA__.delivery d
       WHERE (d.tenant, d.subscription) = (s.tenant, s.id)
         AND d.status IN ('pending','sending') AND NOT d.final_attempt
       ORDER BY d.available LIMIT 1
     ) head
     WHERE s.tenant = target_tenant AND s.enabled),
    (SELECT available FROM __SCHEMA__.delivery
     WHERE tenant = target_tenant AND status = 'sending' AND final_attempt
     ORDER BY available LIMIT 1)
  ) INTO next_available;
  -- Version the row even when the minimum stays put. A concurrent writer using a fixed
  -- transaction snapshot must retry rather than overwrite a newer head.
  UPDATE __SCHEMA__.tenant_ready SET available = next_available WHERE tenant = target_tenant;
END;
$function$;

CREATE FUNCTION __SCHEMA__.delivery_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  scope record;
BEGIN
  -- Visit tenants in a fixed order so concurrent multi-tenant writers lock alike.
  IF TG_OP = 'INSERT' THEN
    FOR scope IN SELECT DISTINCT tenant FROM new_deliveries ORDER BY tenant LOOP
      PERFORM __SCHEMA__.refresh_ready(scope.tenant);
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR scope IN SELECT DISTINCT tenant FROM old_deliveries ORDER BY tenant LOOP
      PERFORM __SCHEMA__.refresh_ready(scope.tenant);
    END LOOP;
  ELSE
    FOR scope IN SELECT tenant FROM new_deliveries
                 UNION SELECT tenant FROM old_deliveries ORDER BY tenant LOOP
      PERFORM __SCHEMA__.refresh_ready(scope.tenant);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$function$;

CREATE TRIGGER delivery_inserted AFTER INSERT ON __SCHEMA__.delivery
  REFERENCING NEW TABLE AS new_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.delivery_changed();
CREATE TRIGGER delivery_updated AFTER UPDATE ON __SCHEMA__.delivery
  REFERENCING NEW TABLE AS new_deliveries OLD TABLE AS old_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.delivery_changed();
CREATE TRIGGER delivery_deleted AFTER DELETE ON __SCHEMA__.delivery
  REFERENCING OLD TABLE AS old_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.delivery_changed();

CREATE FUNCTION __SCHEMA__.subscription_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  scope record;
BEGIN
  FOR scope IN
    SELECT DISTINCT n.tenant FROM new_subscriptions n JOIN old_subscriptions o USING (tenant, id)
    WHERE n.enabled IS DISTINCT FROM o.enabled ORDER BY n.tenant
  LOOP
    PERFORM __SCHEMA__.refresh_ready(scope.tenant);
  END LOOP;
  RETURN NULL;
END;
$function$;

CREATE TRIGGER subscription_updated AFTER UPDATE ON __SCHEMA__.subscription
  REFERENCING NEW TABLE AS new_subscriptions OLD TABLE AS old_subscriptions
  FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.subscription_changed();
`,
    },
  ],
});

/** Options for {@link postgresIntegrationStore}. */
export interface PostgresIntegrationStoreOptions {
  /** PostgreSQL schema holding the tables; defaults to `integrations`. */
  readonly schema?: string;
}

interface Tables {
  readonly receipt: SqlFragment;
  readonly subscription: SqlFragment;
  readonly event: SqlFragment;
  readonly delivery: SqlFragment;
  readonly tenantReady: SqlFragment;
}

const utc = (column: string, format: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.${format}"Z"')`;

const subscriptionColumns = unsafeRawSql(
  `id, endpoint, topics AS "eventTypes", enabled, ${utc("disabled_at", "MS")} AS "disabledAt"`,
);
const deliveryColumns =
  unsafeRawSql(`d.id::text AS id, d.event AS "eventId", e.topic AS "eventType",
  d.subscription AS "subscriptionId", d.status, d.attempts, d.total_attempts AS "totalAttempts",
  d.last_status AS "lastStatus", d.last_failure AS "lastFailure", ${utc("d.created", "MS")} AS "createdAt",
  CASE WHEN d.status IN ('pending','sending') THEN ${utc("d.available", "MS")} END AS "nextAttemptAt"`);
/** Microsecond-precision text used in cursors, so rows with close timestamps never skip. */
const deliveryPosition = unsafeRawSql(
  `json_build_object('at', ${utc("d.created", "US")}, 'id', d.id::text) AS position`,
);

/** `now` from the injected clock, or the database clock when none was injected. */
function nowSql(now: Date | null): SqlFragment {
  return sql`COALESCE(${now?.toISOString() ?? null}::timestamptz, clock_timestamp())`;
}

// PostgreSQL drivers can return integer columns as decimal text.
function normalizeDelivery<T extends Delivery>(row: T): T {
  return {
    ...row,
    attempts: Number(row.attempts),
    totalAttempts: Number(row.totalAttempts),
    lastStatus: row.lastStatus === null ? null : Number(row.lastStatus),
  };
}

function createStore(executor: SqlExecutor, tables: Tables, root = executor): IntegrationStore {
  const { receipt, subscription, event, delivery, tenantReady } = tables;
  const run = async <Row>(query: SqlFragment) =>
    (await executor.query<Row>(query.text, query.values)).rows;
  const fromDeliveries = sql`FROM ${delivery} d
    JOIN ${event} e ON (e.tenant, e.id) = (d.tenant, d.event)`;

  return {
    bound: executor !== root || typeof executor.savepoint === "function",
    async receive(tenantId, { source, id, digest }) {
      const created = await run(sql`
        INSERT INTO ${receipt} (tenant, source, delivery_id, digest)
        VALUES (${tenantId}, ${source}, ${id}, ${digest})
        ON CONFLICT DO NOTHING RETURNING delivery_id`);
      if (created.length > 0) return "new";
      // A redelivery must carry the same bytes as the receipt it repeats.
      const matching = await run(sql`
        SELECT delivery_id FROM ${receipt}
        WHERE tenant = ${tenantId} AND source = ${source} AND delivery_id = ${id}
          AND digest = ${digest}`);
      return matching.length > 0 ? "duplicate" : "conflict";
    },

    async dueTenants(limit, now) {
      const rows = await run<{ tenant: string }>(sql`
        SELECT tenant FROM ${tenantReady}
        WHERE available <= ${nowSql(now)} ORDER BY available, tenant LIMIT ${limit}`);
      return rows.map((row) => row.tenant);
    },

    async createSubscription(tenantId, input) {
      const [row] = await run<Subscription>(sql`
        INSERT INTO ${subscription} (tenant, id, endpoint, topics, key_id)
        VALUES (${tenantId}, ${input.id}, ${input.endpoint}, ${input.eventTypes}, ${input.keyId})
        ON CONFLICT DO NOTHING RETURNING ${subscriptionColumns}`);
      return row ?? null;
    },

    async updateSubscription(tenantId, id, update) {
      const assignments: SqlFragment[] = [];
      if (update.endpoint !== undefined) assignments.push(sql`endpoint = ${update.endpoint}`);
      if (update.eventTypes !== undefined) assignments.push(sql`topics = ${update.eventTypes}`);
      if (update.keyId !== undefined) assignments.push(sql`key_id = ${update.keyId}`);
      if (update.enabled !== undefined) {
        // Re-enabling clears the 410 marker; pausing keeps it.
        assignments.push(sql`enabled = ${update.enabled}`);
        if (update.enabled) assignments.push(sql`disabled_at = NULL`);
      }
      // An empty update still reports the current subscription.
      if (assignments.length === 0) assignments.push(sql`id = id`);
      const [row] = await run<Subscription>(sql`
        UPDATE ${subscription} SET ${joinSql(assignments)}
        WHERE tenant = ${tenantId} AND id = ${id}
        RETURNING ${subscriptionColumns}`);
      return row ?? null;
    },

    async deleteSubscription(tenantId, id) {
      // The foreign key cascades to the subscription's deliveries.
      const rows = await run(sql`
        DELETE FROM ${subscription} WHERE tenant = ${tenantId} AND id = ${id} RETURNING id`);
      return rows.length > 0;
    },

    listSubscriptions(tenantId) {
      return run<Subscription>(sql`
        SELECT ${subscriptionColumns} FROM ${subscription} WHERE tenant = ${tenantId} ORDER BY id`);
    },

    async enqueue(tenantId, stored, now) {
      const [created] = await run<{ deliveries: number }>(sql`
        WITH candidates AS MATERIALIZED (
          -- FOR KEY SHARE, the lock the delivery foreign key check would take, is taken here
          -- so a concurrent deleteSubscription either waits for this insert (and then cascades
          -- to its delivery) or commits first, which drops the subscription from the candidates
          -- instead of failing the insert with a foreign key violation.
          SELECT s.id AS subscription, gen_random_uuid() AS id
          FROM ${subscription} s
          WHERE s.tenant = ${tenantId} AND ${stored.type} = ANY (s.topics) AND s.enabled
            AND NOT EXISTS (SELECT 1 FROM ${event} WHERE tenant = ${tenantId} AND id = ${stored.id})
          FOR KEY SHARE OF s
        ), added AS (
          -- Count exactly the locked candidates used below. Subscription deletion can
          -- later remove deliveries, but must never change this publication receipt.
          INSERT INTO ${event} (tenant, id, topic, payload, created, delivery_count)
          SELECT ${tenantId}, ${stored.id}, ${stored.type}, ${stored.payload}::text::jsonb,
            ${nowSql(now)}, (SELECT count(*)::integer FROM candidates)
          ON CONFLICT DO NOTHING RETURNING tenant, id, created, delivery_count
        ), deliveries AS (
          INSERT INTO ${delivery} (tenant, event, subscription, id, body, available, created)
          SELECT a.tenant, a.id, c.subscription, c.id,
            ${stored.bodyPrefix}::text || c.id::text || ${stored.bodySuffix}::text, a.created, a.created
          FROM added a CROSS JOIN candidates c
        )
        SELECT delivery_count AS deliveries FROM added`);
      if (created) return { deliveries: Number(created.deliveries) };

      // The event exists. Republishing the same content is idempotent; other content conflicts.
      const [existing] = await run<{ deliveries: number }>(sql`
        SELECT e.delivery_count AS deliveries
        FROM ${event} e
        WHERE e.tenant = ${tenantId} AND e.id = ${stored.id} AND e.topic = ${stored.type}
          AND e.payload = ${stored.payload}::text::jsonb`);
      return existing ? { deliveries: Number(existing.deliveries) } : null;
    },

    async listDeliveries(tenantId, { limit, after, status }) {
      const statusFilter = status === null ? sql`` : sql`AND d.status = ${status}`;
      const positionFilter = after
        ? sql`AND (d.created, d.id) < (${after.at}::timestamptz, ${after.id}::uuid)`
        : sql``;
      const rows = await run<Delivery & { position: DeliveryPosition }>(sql`
        SELECT ${deliveryColumns}, ${deliveryPosition} ${fromDeliveries}
        WHERE d.tenant = ${tenantId} ${statusFilter} ${positionFilter}
        ORDER BY d.created DESC, d.id DESC LIMIT ${limit}`);
      return rows.map(normalizeDelivery);
    },

    async getDelivery(tenantId, id) {
      const [row] = await run<Delivery>(sql`
        SELECT ${deliveryColumns} ${fromDeliveries} WHERE d.tenant = ${tenantId} AND d.id = ${id}::uuid`);
      return row ? normalizeDelivery(row) : null;
    },

    async replay(tenantId, id, now) {
      // Lock the row in its own CTE and decide from that locked version. A replay that waited
      // for a concurrent writer (a claim, another replay, settle or the reaper) then sees what
      // the writer committed, not the snapshot taken before the wait. The update targets the
      // row only through the locked status: gating on its own scan would test the stale
      // snapshot, which is still `pending` behind an uncommitted claim, and skip the row
      // without rechecking it. A pending row is left alone, so replaying queued work creates
      // no row version; the lock still marks the row until the transaction ends.
      //
      // FOR NO KEY UPDATE is the lock the update takes anyway. It conflicts with claim's
      // FOR UPDATE and with settle's and the reaper's updates, so all of them serialize with
      // a replay, while nothing that only needs the key (FOR KEY SHARE) is blocked.
      const [row] = await run<ReplayResult>(sql`
        WITH locked AS MATERIALIZED (
          SELECT id, status FROM ${delivery}
          WHERE tenant = ${tenantId} AND id = ${id}::uuid FOR NO KEY UPDATE
        ), changed AS (
          UPDATE ${delivery} d SET
            status = CASE WHEN d.status = 'sending' THEN d.status ELSE 'pending' END,
            available = CASE WHEN d.status = 'sending' THEN d.available ELSE ${nowSql(now)} END,
            attempts = CASE WHEN d.status = 'sending' THEN d.attempts ELSE 0 END,
            replay_requested = d.status = 'sending'
          WHERE d.tenant = ${tenantId}
            AND d.id = (SELECT id FROM locked WHERE status <> 'pending')
          RETURNING CASE WHEN d.replay_requested THEN 'already_queued' ELSE 'queued' END AS status
        )
        SELECT COALESCE((SELECT status FROM changed), 'already_queued') AS status FROM locked`);
      return row ? { status: row.status } : null;
    },

    async reapExpiredFinalAttempts(tenantId, now) {
      // A replay requested during the lost attempt requeues the delivery with a fresh budget.
      await run(sql`
        WITH t AS (SELECT ${nowSql(now)} AS now),
        expired AS (
          SELECT id FROM ${delivery}
          WHERE tenant = ${tenantId} AND status = 'sending' AND final_attempt
            AND available <= (SELECT now FROM t)
          ORDER BY available, id LIMIT 25 FOR UPDATE SKIP LOCKED
        )
        UPDATE ${delivery} d SET
          status = CASE WHEN d.replay_requested THEN 'pending' ELSE 'failed' END,
          attempts = CASE WHEN d.replay_requested THEN 0 ELSE d.attempts END,
          available = CASE WHEN d.replay_requested THEN (SELECT now FROM t) ELSE d.available END,
          lease = NULL, final_attempt = false, replay_requested = false,
          last_failure = 'lease_expired'
        FROM expired x WHERE d.tenant = ${tenantId} AND d.id = x.id`);
    },

    async claim(tenantId, { now, leaseMs, maxAttempts }) {
      // An expired lease that is not a final attempt is claimable again.
      const [row] = await run<DeliveryClaim>(sql`
        WITH t AS (SELECT ${nowSql(now)} AS now),
        next AS (
          SELECT d.id, s.endpoint, s.key_id FROM ${delivery} d
          JOIN ${subscription} s ON (s.tenant, s.id) = (d.tenant, d.subscription)
          WHERE d.tenant = ${tenantId} AND s.enabled AND d.status IN ('pending','sending')
            AND NOT d.final_attempt AND d.available <= (SELECT now FROM t)
          ORDER BY d.available, d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
        )
        UPDATE ${delivery} d SET status = 'sending', attempts = d.attempts + 1,
          total_attempts = d.total_attempts + 1, lease = gen_random_uuid(),
          final_attempt = d.attempts + 1 >= ${maxAttempts}::integer,
          available = (SELECT now FROM t) + ${leaseMs}::integer * interval '1 millisecond'
        FROM next n WHERE d.tenant = ${tenantId} AND d.id = n.id
        RETURNING d.id::text AS id, d.lease::text AS lease, d.attempts, n.endpoint,
          n.key_id AS "keyId", d.subscription AS "subscriptionId", d.body`);
      return row ? { ...row, attempts: Number(row.attempts) } : null;
    },

    async isClaimLive(tenantId, claim, clock) {
      // The readiness trigger can block after claim assigns the expiry. Read the
      // committed lease again, using database time unless the host supplied a clock.
      const [row] = await run<{ expires: string }>(sql`
        SELECT (extract(epoch FROM available) * 1000)::text AS expires FROM ${delivery}
        WHERE tenant = ${tenantId} AND id = ${claim.id}::uuid AND lease = ${claim.lease}::uuid
          AND (${clock !== undefined} OR available > clock_timestamp())`);
      return !!row && (!clock || clock.now().getTime() < Number(row.expires));
    },

    async settle(tenantId, claim, settlement, now, clock) {
      // An operator replayed the delivery while this attempt was in flight. Success satisfies
      // the request; any failure requeues the delivery as a fresh replay would.
      const requeue = sql`replay_requested AND ${settlement.status}::text <> 'delivered'`;
      const identity = sql`tenant = ${tenantId} AND id = ${claim.id}::uuid AND lease = ${claim.lease}::uuid`;
      // Sample the injected clock only after acquiring the connection and row lock.
      // Database time can be sampled directly in the statement that holds the row.
      const finish = async (db: SqlExecutor) => {
        let instant = now;
        if (clock) {
          const lockRow = sql`SELECT id FROM ${delivery} WHERE ${identity} FOR UPDATE`;
          const held = await db.query(lockRow.text, lockRow.values);
          if (!held.rows.length) return { status: "lease_lost" } as const;
          instant = clock.now();
        }
        // A query-only root releases the preflight lock at statement end. Avoid
        // waiting a second time with the sampled instant in that case.
        const lock = clock ? sql`FOR UPDATE SKIP LOCKED` : sql`FOR UPDATE`;
        const write = sql`
        WITH held AS MATERIALIZED (
          SELECT available FROM ${delivery} WHERE ${identity} ${lock}
        ), checked AS MATERIALIZED (
          SELECT available AS expires_at, ${nowSql(instant)} AS settled_at FROM held
        ), settled AS (
          UPDATE ${delivery} SET
            status = CASE WHEN ${requeue} THEN 'pending' ELSE ${settlement.status}::text END,
            attempts = CASE WHEN ${requeue} THEN 0 ELSE attempts END,
            available = checked.settled_at + CASE WHEN ${requeue} THEN interval '0'
              ELSE ${settlement.delayMs}::bigint * interval '1 millisecond' END,
            last_status = ${settlement.httpStatus}, last_failure = ${settlement.failure},
            lease = NULL, final_attempt = false, replay_requested = false
          FROM checked
          WHERE ${identity} AND checked.expires_at > checked.settled_at
          RETURNING status, checked.settled_at
        ), disabled AS (
          UPDATE ${subscription} SET enabled = false, disabled_at = settled.settled_at
          FROM settled
          WHERE ${settlement.disableSubscription} AND tenant = ${tenantId}
            AND id = ${claim.subscriptionId} AND endpoint = ${claim.endpoint} AND enabled
        )
        SELECT status FROM settled`;
        const {
          rows: [row],
        } = await db.query<{ status: DeliverySettlement["status"] }>(write.text, write.values);
        if (!row) return { status: "lease_lost" } as const;
        return { status: "settled", deliveryStatus: row.status } as const;
      };
      return clock && executor.transaction ? executor.transaction(finish) : finish(executor);
    },

    inTransaction(tx) {
      if (typeof tx.transaction === "function" || tx === root) {
        throw new IntegrationError(
          "TRANSACTION_REQUIRED",
          "Pass the executor from the host transaction callback.",
        );
      }
      return createStore(tx, tables, root);
    },
  };
}

/**
 * The PostgreSQL store for `createIntegrations`. Apply {@link migrations} to the same schema
 * first.
 *
 * @example
 * ```ts
 * const integrations = createIntegrations({ store: postgresIntegrationStore(fromPg(pool)) });
 * ```
 */
export function postgresIntegrationStore(
  executor: SqlExecutor,
  options: PostgresIntegrationStoreOptions = {},
): IntegrationStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  return createStore(executor, {
    receipt: ident(schema, "receipt"),
    subscription: ident(schema, "subscription"),
    event: ident(schema, "event"),
    delivery: ident(schema, "delivery"),
    tenantReady: ident(schema, "tenant_ready"),
  });
}
