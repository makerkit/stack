import {
  defineMigrations,
  ident,
  validateSchemaName,
  type SqlExecutor,
} from "@makerkit/stack-kit/sql";
// Import the main entry rather than its modules, so the build keeps one module per entry.
import type { AppendResult, DailyUsage, StoredUsageWindow, UsageStore } from "./index.ts";
import { UsageMeteringError } from "./index.ts";
import { invariant } from "./invariant.internal-assert.ts";

/** The schema Usage Metering uses unless the consumer picks another. */
export const defaultSchema = "usage_metering";

/** The append-only ledger, daily rollups and the triggers that keep them in sync. */
export const migrations = defineMigrations({
  namespace: "usage_metering",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_ledger",
      sql: `
CREATE TABLE __SCHEMA__.event (
  tenant_id text NOT NULL,
  meter text NOT NULL,
  idempotency_key text NOT NULL,
  quantity bigint NOT NULL,
  occurred_at timestamptz(3) NOT NULL,
  adjustment_of text,
  is_original boolean GENERATED ALWAYS AS (adjustment_of IS NULL) STORED,
  adjustment_requires_original boolean GENERATED ALWAYS AS (true) STORED,
  CONSTRAINT event_quantity_check CHECK (quantity <> 0),
  CONSTRAINT event_original_positive_check CHECK (adjustment_of IS NOT NULL OR quantity > 0),
  CONSTRAINT event_not_self_adjustment_check CHECK (adjustment_of IS DISTINCT FROM idempotency_key),
  CONSTRAINT event_pkey PRIMARY KEY (tenant_id, meter, idempotency_key),
  CONSTRAINT event_original_key UNIQUE (tenant_id, meter, idempotency_key, occurred_at, is_original),
  -- A correction must reference an original event of the same scope at the same instant.
  CONSTRAINT event_adjustment_of_fkey
    FOREIGN KEY (tenant_id, meter, adjustment_of, occurred_at, adjustment_requires_original)
    REFERENCES __SCHEMA__.event (tenant_id, meter, idempotency_key, occurred_at, is_original)
);
CREATE INDEX event_window ON __SCHEMA__.event (tenant_id, meter, occurred_at);

CREATE TABLE __SCHEMA__.daily_usage (
  tenant_id text NOT NULL,
  meter text NOT NULL,
  day_start timestamptz NOT NULL,
  shard smallint NOT NULL,
  quantity numeric NOT NULL,
  events bigint NOT NULL,
  CONSTRAINT daily_usage_pkey PRIMARY KEY (tenant_id, meter, day_start, shard),
  CONSTRAINT daily_usage_shard_check CHECK (shard BETWEEN 0 AND 31),
  CONSTRAINT daily_usage_events_check CHECK (events > 0)
);

-- Runs as the owner so the runtime role needs only SELECT and INSERT on the ledger. It refuses
-- to run for any table but the installed ledger, so nobody can attach it elsewhere.
CREATE FUNCTION __SCHEMA__.accumulate_events() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_RELID IS DISTINCT FROM '__SCHEMA__.event'::regclass THEN
    RAISE EXCEPTION 'Usage rollup trigger requires the installed event table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Shards spread concurrent writers of one tenant, meter and day over 32 rows.
  INSERT INTO __SCHEMA__.daily_usage AS daily
    (tenant_id, meter, day_start, shard, quantity, events)
  SELECT tenant_id, meter, date_trunc('day', occurred_at, 'UTC'),
         hashtext(idempotency_key) & 31, sum(quantity), count(*)
  FROM inserted_events
  GROUP BY tenant_id, meter, date_trunc('day', occurred_at, 'UTC'), hashtext(idempotency_key) & 31
  ORDER BY tenant_id, meter, date_trunc('day', occurred_at, 'UTC'), hashtext(idempotency_key) & 31
  ON CONFLICT (tenant_id, meter, day_start, shard) DO UPDATE
  SET quantity = daily.quantity + EXCLUDED.quantity,
      events = daily.events + EXCLUDED.events;
  RETURN NULL;
END
$$;

CREATE TRIGGER accumulate_events
AFTER INSERT ON __SCHEMA__.event
REFERENCING NEW TABLE AS inserted_events
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.accumulate_events();

REVOKE ALL ON FUNCTION __SCHEMA__.accumulate_events() FROM PUBLIC;

DO $grants$
DECLARE
  grantee text;
BEGIN
  -- Named default grants must not authorize other roles to attach the owner trigger.
  FOR grantee IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
    JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
    WHERE p.oid = '__SCHEMA__.accumulate_events()'::regprocedure
      AND a.grantee <> p.proowner
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION %s FROM %I CASCADE',
      '__SCHEMA__.accumulate_events()'::regprocedure, grantee
    );
  END LOOP;
END
$grants$;

CREATE FUNCTION __SCHEMA__.reject_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Usage events are append-only' USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER reject_event_mutation
BEFORE UPDATE OR DELETE OR TRUNCATE ON __SCHEMA__.event
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_event_mutation();
`,
    },
  ],
});

export type PostgresUsageStoreOptions = {
  /** The PostgreSQL schema the migrations were applied to. Defaults to `usage_metering`. */
  schema?: string;
};

/** The SQL text of a UTC-day window: `first_day` is the first whole day, `last_day` the last bound. */
const bounds = `bounds AS (
  SELECT CASE WHEN $3::timestamptz = date_trunc('day', $3::timestamptz, 'UTC')
           THEN $3::timestamptz
           ELSE date_trunc('day', $3::timestamptz, 'UTC') + interval '24 hours'
         END AS first_day,
         date_trunc('day', $4::timestamptz, 'UTC') AS last_day
)`;

function windowParams(window: StoredUsageWindow) {
  return [window.tenantId, window.meter, window.from.toISOString(), window.to.toISOString()];
}

/**
 * The reference PostgreSQL ledger. Each call is one statement or a replay-safe pair, so any
 * executor works; join a host transaction through the service's `inTransaction(tx)`.
 *
 * @throws `StackError` `INVALID_SCHEMA` for a malformed or reserved schema name.
 */
export function postgresUsageStore(
  executor: SqlExecutor,
  options: PostgresUsageStoreOptions = {},
): UsageStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  const event = ident(schema, "event").text;
  const dailyUsage = ident(schema, "daily_usage").text;

  // Whole UTC days come from the daily rollup; partial days at either edge from raw events.
  const fullDays = `SELECT day_start, sum(quantity) AS quantity, sum(events) AS events
    FROM ${dailyUsage}, bounds
    WHERE tenant_id = $1 AND meter = $2 AND day_start >= first_day AND day_start < last_day
    GROUP BY day_start`;
  const edgeDays = `SELECT date_trunc('day', occurred_at, 'UTC') AS day_start,
           sum(quantity) AS quantity, count(*) AS events
    FROM ${event}, bounds
    WHERE tenant_id = $1 AND meter = $2
      AND ((occurred_at >= $3::timestamptz AND occurred_at < LEAST($4::timestamptz, first_day))
        OR (occurred_at >= GREATEST(first_day, last_day) AND occurred_at < $4::timestamptz))
    GROUP BY 1`;

  function bind(db: SqlExecutor): UsageStore {
    return {
      async append(input): Promise<AppendResult> {
        const params = [
          input.tenantId,
          input.meter,
          input.key,
          input.quantity.toString(),
          input.occurredAt?.toISOString() ?? null,
          input.adjustmentOf,
          input.defaultOccurredAt?.toISOString() ?? null,
        ];
        // A correction is inserted only if its original exists in this scope at the same time.
        const { rows: inserted } = await db.query<{ inserted: boolean }>(
          `INSERT INTO ${event}
             (tenant_id, meter, idempotency_key, quantity, occurred_at, adjustment_of)
           SELECT $1, $2, $3, $4::bigint,
                  COALESCE(original.occurred_at, $5::timestamptz, $7::timestamptz, clock_timestamp()),
                  $6
           FROM (SELECT 1) input LEFT JOIN ${event} original
             ON original.tenant_id = $1 AND original.meter = $2 AND original.idempotency_key = $6
               AND original.adjustment_of IS NULL
               AND ($5::timestamptz IS NULL OR original.occurred_at = $5::timestamptz)
           WHERE $6::text IS NULL OR original.idempotency_key IS NOT NULL
           ON CONFLICT DO NOTHING
           RETURNING true AS inserted`,
          params,
        );
        if (inserted[0]?.inserted) return { status: "recorded" };

        // Nothing was inserted: the key exists, or the correction's original does not match.
        // READ COMMITTED can reveal an original that was missing during the insert.
        // Only an actual difference in the supplied instant makes a retry pointless.
        const { rows } = await db.query<{ unchanged: boolean | null; mismatched: boolean }>(
          `SELECT (SELECT quantity = $4::bigint
                          AND ($5::timestamptz IS NULL OR occurred_at = $5::timestamptz)
                          AND adjustment_of IS NOT DISTINCT FROM $6
                     FROM ${event}
                    WHERE tenant_id = $1 AND meter = $2 AND idempotency_key = $3) AS unchanged,
                  EXISTS (SELECT 1 FROM ${event}
                           WHERE tenant_id = $1 AND meter = $2 AND idempotency_key = $6
                             AND adjustment_of IS NULL AND occurred_at <> $5::timestamptz) AS mismatched`,
          params.slice(0, 6),
        );
        const prior = rows[0];
        invariant(prior, "the replay check returned no row");
        if (prior.unchanged !== null) {
          return { status: prior.unchanged ? "duplicate" : "key_conflict" };
        }
        invariant(input.adjustmentOf !== null, "an original event was neither inserted nor found");
        return { status: prior.mismatched ? "occurred_at_mismatch" : "original_missing" };
      },

      async sum(window) {
        const { rows } = await db.query<{ quantity: string; events: string }>(
          `WITH ${bounds}, totals AS (${fullDays} UNION ALL ${edgeDays})
           SELECT coalesce(sum(quantity), 0)::text AS quantity,
                  coalesce(sum(events), 0)::text AS events
           FROM totals`,
          windowParams(window),
        );
        const row = rows[0];
        invariant(row, "the aggregate returned no row");
        return { quantity: BigInt(row.quantity), events: BigInt(row.events) };
      },

      async daily(window) {
        // Step by 24 hours, not '1 day', so the session time zone cannot shift UTC midnights.
        const { rows } = await db.query<{ day_ms: string; quantity: string; events: string }>(
          `WITH ${bounds},
           days AS (
             SELECT day_start FROM generate_series(
               date_trunc('day', $3::timestamptz, 'UTC'), $4::timestamptz, interval '24 hours'
             ) AS day_start
             WHERE day_start < $4::timestamptz
           ),
           totals AS (${fullDays} UNION ALL ${edgeDays})
           SELECT (extract(epoch FROM days.day_start) * 1000)::bigint::text AS day_ms,
                  coalesce(sum(totals.quantity), 0)::text AS quantity,
                  coalesce(sum(totals.events), 0)::text AS events
           FROM days LEFT JOIN totals ON totals.day_start = days.day_start
           GROUP BY days.day_start
           ORDER BY days.day_start`,
          windowParams(window),
        );
        return rows.map((row): DailyUsage => ({
          day: new Date(Number(row.day_ms)).toISOString(),
          quantity: BigInt(row.quantity),
          events: BigInt(row.events),
        }));
      },

      inTransaction(tx) {
        if (typeof tx.transaction === "function" || tx === executor) {
          throw new UsageMeteringError(
            "TRANSACTION_REQUIRED",
            "Pass the executor from the host transaction callback.",
          );
        }
        return bind(tx);
      },
    };
  }

  return bind(executor);
}
