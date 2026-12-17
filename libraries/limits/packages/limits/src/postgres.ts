import { isStackError } from "@makerkit/stack-kit";
import {
  assertReadCommitted,
  defineMigrations,
  ident,
  sqlSession,
  validateSchemaName,
  type SqlExecutor,
} from "@makerkit/stack-kit/sql";
// Import the main entry rather than its modules, so the build keeps one module per entry.
import { LimitsError } from "./index.ts";
import type {
  LedgerEntry,
  LedgerKind,
  LedgerState,
  LedgerWriter,
  LimitsStore,
  MeterScope,
} from "./index.ts";

function invalidInput(path: string, reason: string): LimitsError {
  return new LimitsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

/** The schema Limits uses unless the consumer picks another. */
export const defaultSchema = "limits";

/**
 * The reference ledger. `reservation` holds one row per tenant, meter and request key;
 * `settled_usage` keeps the settled total per window so capacity checks never scan history.
 */
export const migrations = defineMigrations({
  namespace: "limits",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_ledger",
      sql: `
CREATE TABLE __SCHEMA__.reservation (
  tenant text NOT NULL,
  meter text NOT NULL,
  request_key text NOT NULL,
  window_start timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  reserved integer NOT NULL,
  kind text NOT NULL,
  state text NOT NULL,
  actual integer,
  late boolean NOT NULL DEFAULT false,
  CONSTRAINT reservation_pkey PRIMARY KEY (tenant, meter, request_key),
  CONSTRAINT reservation_reserved_check CHECK (reserved > 0),
  CONSTRAINT reservation_kind_check CHECK (kind IN ('reservation', 'charge')),
  CONSTRAINT reservation_state_check CHECK (state IN ('held', 'settled', 'released')),
  CONSTRAINT reservation_actual_check CHECK (actual >= 0),
  CONSTRAINT reservation_charge_settled_check CHECK (kind <> 'charge' OR state = 'settled'),
  CONSTRAINT reservation_settled_actual_check CHECK ((state = 'settled') = (actual IS NOT NULL)),
  CONSTRAINT reservation_late_check CHECK (NOT late OR (kind = 'reservation' AND state = 'settled'))
);
CREATE INDEX reservation_live ON __SCHEMA__.reservation (tenant, meter, window_start, expires_at)
  INCLUDE (reserved) WHERE state = 'held';
CREATE TABLE __SCHEMA__.settled_usage (
  tenant text NOT NULL,
  meter text NOT NULL,
  window_start timestamptz NOT NULL,
  quantity numeric NOT NULL,
  CONSTRAINT settled_usage_pkey PRIMARY KEY (tenant, meter, window_start),
  CONSTRAINT settled_usage_quantity_check CHECK (quantity >= 0)
);
`,
    },
  ],
});

export type PostgresLimitsStoreOptions = {
  /** The PostgreSQL schema the migrations were applied to. Defaults to `limits`. */
  schema?: string;
};

type EntryRow = {
  kind: LedgerKind;
  state: LedgerState;
  reserved: number;
  actual: number | null;
  late: boolean;
  expires_ms: string;
};

function epoch(value: string | number): Date {
  const instant = new Date(Number(value));
  if (!Number.isFinite(instant.getTime())) {
    throw invalidInput("database.timestamp", "not_epoch_milliseconds");
  }
  return instant;
}

/**
 * Transaction-scoped advisory locks are reentrant on one session, so two operations sharing a
 * joined transaction would both pass the lock. Wrappers share a session identity.
 */
const pendingMutations = new WeakMap<object, Promise<unknown>>();

async function serialize<Result>(session: object, work: () => Promise<Result>): Promise<Result> {
  const previous = pendingMutations.get(session) ?? Promise.resolve();
  const running = previous.then(work, work);
  pendingMutations.set(session, running);
  try {
    return await running;
  } finally {
    if (pendingMutations.get(session) === running) pendingMutations.delete(session);
  }
}

/** Transactions whose isolation level was already verified. It cannot change mid-transaction. */
const readCommitted = new WeakSet<SqlExecutor>();

/**
 * The lock is taken after the transaction's first snapshot. Under REPEATABLE READ or
 * SERIALIZABLE the capacity read would keep that stale snapshot and over-admit.
 */
async function requireReadCommitted(tx: SqlExecutor): Promise<void> {
  if (readCommitted.has(tx)) return;
  try {
    await assertReadCommitted(tx);
  } catch (error) {
    if (!isStackError(error, "UNSUPPORTED_ISOLATION")) throw error;
    throw new LimitsError("UNSUPPORTED_ISOLATION", "Limits mutations require READ COMMITTED.", {
      details: error.details,
      cause: error,
    });
  }
  readCommitted.add(tx);
}

/**
 * The reference PostgreSQL ledger. Pass a root executor with `transaction` (from `fromPg`,
 * `fromPostgresJs` or `fromPGlite`); mutations then open their own READ COMMITTED
 * transactions, or join a host transaction through `inTransaction(tx)`.
 *
 * @throws `StackError` `INVALID_SCHEMA` for a malformed or reserved schema name.
 */
export function postgresLimitsStore(
  executor: SqlExecutor,
  options: PostgresLimitsStoreOptions = {},
): LimitsStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  const reservation = ident(schema, "reservation").text;
  const settledUsage = ident(schema, "settled_usage").text;

  function ledger(db: SqlExecutor, { tenantId, meter }: MeterScope): LedgerWriter {
    const scope = [tenantId, meter];
    return {
      executor: db,

      async now() {
        const { rows } = await db.query<{ at_ms: string }>(
          "SELECT (extract(epoch FROM clock_timestamp()) * 1000)::text AS at_ms",
          [],
        );
        return epoch(rows[0]!.at_ms);
      },

      async entry(key) {
        const { rows } = await db.query<EntryRow>(
          `SELECT kind, state, reserved, actual, late,
                  (extract(epoch FROM expires_at) * 1000)::text AS expires_ms
             FROM ${reservation}
            WHERE tenant = $1 AND meter = $2 AND request_key = $3`,
          [...scope, key],
        );
        const row = rows[0];
        if (!row) return undefined;
        return {
          kind: row.kind,
          state: row.state,
          reserved: Number(row.reserved),
          actual: row.actual === null ? null : Number(row.actual),
          late: row.late,
          expiresAt: epoch(row.expires_ms),
        } satisfies LedgerEntry;
      },

      async used(windowStart, at) {
        const { rows } = await db.query<{ used: string }>(
          `SELECT (coalesce((
             SELECT quantity FROM ${settledUsage}
              WHERE tenant = $1 AND meter = $2 AND window_start = $3
           ), 0) + coalesce((
             SELECT sum(reserved) FROM ${reservation}
              WHERE tenant = $1 AND meter = $2 AND window_start = $3
                AND state = 'held' AND expires_at > $4
           ), 0))::text AS used`,
          [...scope, windowStart, at],
        );
        return Number(rows[0]?.used ?? 0);
      },

      async insert({ key, kind, windowStart, expiresAt, quantity }) {
        const state = kind === "charge" ? "settled" : "held";
        const actual = kind === "charge" ? quantity : null;
        await db.query(
          `WITH recorded AS (
             INSERT INTO ${reservation}
               (tenant, meter, request_key, window_start, expires_at, reserved, kind, state, actual)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING tenant, meter, window_start, actual
           )
           INSERT INTO ${settledUsage} AS usage (tenant, meter, window_start, quantity)
             SELECT tenant, meter, window_start, actual FROM recorded WHERE actual IS NOT NULL
           ON CONFLICT (tenant, meter, window_start) DO UPDATE
             SET quantity = usage.quantity + excluded.quantity`,
          [...scope, key, windowStart, expiresAt, quantity, kind, state, actual],
        );
      },

      async settle(key, actual, late) {
        await db.query(
          `WITH settled AS (
             UPDATE ${reservation} SET state = 'settled', actual = $4, late = $5
              WHERE tenant = $1 AND meter = $2 AND request_key = $3 AND state = 'held'
             RETURNING tenant, meter, window_start, actual
           )
           INSERT INTO ${settledUsage} AS usage (tenant, meter, window_start, quantity)
             SELECT tenant, meter, window_start, actual FROM settled
           ON CONFLICT (tenant, meter, window_start) DO UPDATE
             SET quantity = usage.quantity + excluded.quantity`,
          [...scope, key, actual, late],
        );
      },

      async release(key) {
        await db.query(
          `UPDATE ${reservation} SET state = 'released'
            WHERE tenant = $1 AND meter = $2 AND request_key = $3 AND state = 'held'`,
          [...scope, key],
        );
      },
    };
  }

  function bind(joined: SqlExecutor | null): LimitsStore {
    function transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      if (joined) return work(joined);
      if (!executor.transaction) throw invalidInput("executor", "transaction_required");
      return executor.transaction(work);
    }

    return {
      mutate(scope, work) {
        return transaction(async (tx) => {
          // Only a transaction opened here is exclusive without a shared token.
          const session = tx[sqlSession] ?? (joined ? undefined : tx);
          if (typeof session !== "object" && typeof session !== "function") {
            throw new LimitsError(
              "UNIDENTIFIED_SESSION",
              "Pass a transaction executor that identifies its session with [sqlSession].",
            );
          }
          return serialize(session, async () => {
            await requireReadCommitted(tx);
            await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
              JSON.stringify(["limits", schema, scope.tenantId, scope.meter]),
            ]);
            return work(ledger(tx, scope));
          });
        });
      },
      read(scope, work) {
        return work(ledger(joined ?? executor, scope));
      },
      inTransaction(tx) {
        return bind(tx);
      },
    };
  }

  return bind(null);
}
