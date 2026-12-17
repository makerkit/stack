import { defineMigrations, ident, sql, validateSchemaName } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { BulkOperationsError } from "./index.ts";
import { savepoint } from "./savepoint.ts";
import type {
  BatchStore,
  BulkOperationsStore,
  Candidate,
  ItemOutcome,
  ItemRow,
  NewRun,
  Run,
  RunReport,
  RunScope,
  Settlement,
  StoredRun,
} from "./index.ts";

/** The schema used when none is given. */
export const defaultSchema = "bulk_operations";

/**
 * The library's migrations. Apply them with `migrate({ executor, migrations, schema? })` from
 * `@makerkit/stack-kit/sql`.
 */
export const migrations = defineMigrations({
  namespace: "bulk_operations",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.run (
  tenant_id text NOT NULL,
  run_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  action_version text NOT NULL,
  selection_mode text NOT NULL CHECK (selection_mode IN ('queue', 'preview')),
  status text NOT NULL CONSTRAINT run_status_check
    CHECK (status IN ('preview', 'running', 'done', 'stopped')),
  total integer NOT NULL CHECK (total >= 0),
  done integer NOT NULL DEFAULT 0 CHECK (done BETWEEN 0 AND total),
  changed integer NOT NULL DEFAULT 0 CHECK (changed >= 0),
  unchanged integer NOT NULL DEFAULT 0 CHECK (unchanged >= 0),
  refused integer NOT NULL DEFAULT 0 CHECK (refused >= 0),
  stale integer NOT NULL DEFAULT 0 CHECK (stale >= 0),
  stop_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  CONSTRAINT run_outcomes_check CHECK (changed + unchanged + refused + stale = done),
  CONSTRAINT run_completion_check CHECK (status <> 'done' OR done = total),
  CONSTRAINT run_stop_code_check CHECK ((status = 'stopped') = (stop_code IS NOT NULL))
);

CREATE TABLE __SCHEMA__.item (
  tenant_id text NOT NULL,
  run_id text NOT NULL,
  record_id text NOT NULL,
  expected_version text,
  outcome text CHECK (outcome IN ('changed', 'unchanged', 'refused', 'stale')),
  code text,
  PRIMARY KEY (tenant_id, run_id, record_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES __SCHEMA__.run,
  CONSTRAINT item_code_check CHECK (code IS NULL OR outcome IS NOT DISTINCT FROM 'refused')
);

CREATE INDEX item_pending_idx ON __SCHEMA__.item (tenant_id, run_id, record_id)
  WHERE outcome IS NULL;
`,
    },
  ],
});

/** Options for {@link postgresBulkOperationsStore}. */
export interface PostgresBulkOperationsStoreOptions {
  /** Defaults to `bulk_operations`. Must match the schema the migrations ran in. */
  schema?: string;
}

interface Tables {
  readonly run: SqlFragment;
  readonly item: SqlFragment;
}

/**
 * The PostgreSQL {@link BulkOperationsStore}. Run `migrations` in the same schema first.
 *
 * @example
 * ```ts
 * const store = postgresBulkOperationsStore(fromPg(pool), { schema: "bulk_operations" });
 * ```
 */
export function postgresBulkOperationsStore(
  executor: SqlExecutor,
  options: PostgresBulkOperationsStoreOptions = {},
): BulkOperationsStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  return bind(executor, false, { run: ident(schema, "run"), item: ident(schema, "item") });
}

async function rows<R>(executor: SqlExecutor, query: SqlFragment): Promise<R[]> {
  return (await executor.query<R>(query.text, query.values)).rows;
}

/** The caller's instant, or the database clock when no clock is injected. */
function timestamp(now: Date | null): SqlFragment {
  return now === null ? sql`statement_timestamp()` : sql`${now.toISOString()}::timestamptz`;
}

function countOutcomes(items: Settlement["items"]): Record<ItemOutcome, number> {
  const counts: Record<ItemOutcome, number> = { changed: 0, unchanged: 0, refused: 0, stale: 0 };
  for (const item of items) counts[item.outcome]++;
  return counts;
}

// A custom int4 parser can return text, including "0" for the first checkpoint.
type DriverRow<Row> = {
  [K in keyof Row]: Row[K] extends number ? number | string : Row[K];
};

function count(value: number | string): number {
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 0 ||
    (value !== parsed && value !== String(parsed))
  ) {
    throw new BulkOperationsError("STATE_MISMATCH", "Invalid stored run count.");
  }
  return parsed;
}

function bind(executor: SqlExecutor, bound: boolean, tables: Tables): BulkOperationsStore {
  const { run, item } = tables;
  const scoped = (scope: RunScope) =>
    sql`tenant_id = ${scope.tenantId} AND run_id = ${scope.runId}`;

  function batchStore(scope: RunScope, now: Date | null): BatchStore<SqlExecutor> {
    return {
      async claim() {
        const [row] = await rows<DriverRow<Run>>(
          executor,
          sql`SELECT action, action_version AS version, actor_id AS "actorId", status, done, total
              FROM ${run} WHERE ${scoped(scope)} FOR UPDATE`,
        );
        return row ? { ...row, done: count(row.done), total: count(row.total) } : null;
      },
      async pending(limit) {
        return rows<Candidate>(
          executor,
          sql`SELECT record_id AS "recordId", expected_version AS "expectedVersion"
              FROM ${item} WHERE ${scoped(scope)} AND outcome IS NULL
              ORDER BY record_id LIMIT ${limit}`,
        );
      },
      savepoint: (work) => savepoint(executor, work),
      async settle({ items, status, code }) {
        if (items.length > 0) {
          const updated = await rows<{ record_id: string }>(
            executor,
            sql`UPDATE ${item} AS i SET outcome = result.outcome, code = result.code
                FROM unnest(${items.map((settled) => settled.recordId)}::text[],
                            ${items.map((settled) => settled.outcome)}::text[],
                            ${items.map((settled) => settled.code)}::text[]) AS result(id, outcome, code)
                WHERE i.tenant_id = ${scope.tenantId} AND i.run_id = ${scope.runId}
                  AND i.record_id = result.id AND i.outcome IS NULL
                RETURNING i.record_id`,
          );
          // Every settled item must have been pending in this run.
          if (updated.length !== items.length) {
            throw new BulkOperationsError(
              "STATE_MISMATCH",
              "Settled items were not pending in this run.",
              { details: { reason: "settlement_mismatch" } },
            );
          }
        }
        const counts = countOutcomes(items);
        await rows(
          executor,
          sql`UPDATE ${run} SET done = done + ${items.length}, status = ${status},
                stop_code = ${code}, changed = changed + ${counts.changed},
                unchanged = unchanged + ${counts.unchanged}, refused = refused + ${counts.refused},
                stale = stale + ${counts.stale}, updated_at = ${timestamp(now)}
              WHERE ${scoped(scope)}`,
        );
      },
    };
  }

  return {
    executor,
    bound,

    inTransaction(tx) {
      if (typeof tx.transaction === "function" || (!bound && tx === executor)) {
        throw new BulkOperationsError(
          "TRANSACTION_REQUIRED",
          "Pass the executor from the host transaction callback.",
        );
      }
      return bind(tx, true, tables);
    },

    async createRun(input: NewRun) {
      const existing = await rows(executor, sql`SELECT 1 FROM ${run} WHERE ${scoped(input)}`);
      if (existing.length > 0) return { status: "already_exists" };

      // One statement caps the selection, creates the run and copies its candidates, so a
      // selection over its cap creates nothing. The selection is a parameterized fragment:
      // its values are bound, never spliced into the text.
      const at = timestamp(input.now);
      const [result] = await rows<{ total: number | string | null; over_cap: boolean }>(
        executor,
        sql`WITH candidates AS MATERIALIZED (
              SELECT record_id, expected_version FROM (${input.selection}) AS selected
              LIMIT ${input.maxItems}::integer + 1
            ), candidate_count AS (
              SELECT count(*)::integer AS total FROM candidates
            ), created AS (
              INSERT INTO ${run}
                (tenant_id, run_id, actor_id, action, action_version, selection_mode, status, total,
                 created_at, updated_at)
              SELECT ${input.tenantId}, ${input.runId}, ${input.actorId}, ${input.action},
                ${input.version}, ${input.mode}, ${input.mode === "queue" ? "running" : "preview"},
                total, ${at}, ${at}
              FROM candidate_count WHERE total <= ${input.maxItems}::integer
              ON CONFLICT (tenant_id, run_id) DO NOTHING
              RETURNING tenant_id, run_id, total
            ), copied AS (
              INSERT INTO ${item} (tenant_id, run_id, record_id, expected_version)
              SELECT tenant_id, run_id, record_id, expected_version FROM created CROSS JOIN candidates
            )
            SELECT created.total, candidate_count.total > ${input.maxItems}::integer AS over_cap
            FROM candidate_count LEFT JOIN created ON true`,
      );
      if (result?.over_cap) return { status: "too_many" };
      // A concurrent snapshot won the insert race after the existence check above.
      if (result?.total === null || result?.total === undefined) {
        return { status: "already_exists" };
      }
      return { status: "created", total: count(result.total) };
    },

    async lockRun(scope) {
      const [row] = await rows<StoredRun>(
        executor,
        sql`SELECT actor_id AS "actorId", selection_mode AS mode, status
            FROM ${run} WHERE ${scoped(scope)} FOR UPDATE`,
      );
      return row ?? null;
    },

    async markRunning(scope, now) {
      await rows(
        executor,
        sql`UPDATE ${run} SET status = 'running', updated_at = ${timestamp(now)}
            WHERE ${scoped(scope)} AND status = 'preview'`,
      );
    },

    batchStore,

    async report(scope) {
      const [row] = await rows<DriverRow<RunReport>>(
        executor,
        sql`SELECT run_id AS "runId", action, action_version AS version, actor_id AS "actorId",
              selection_mode AS mode, status, stop_code AS code, done, total,
              total - done AS remaining, changed, unchanged, refused, stale,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
            FROM ${run} WHERE ${scoped(scope)}`,
      );
      if (!row) return null;
      return {
        ...row,
        done: count(row.done),
        total: count(row.total),
        remaining: count(row.remaining),
        changed: count(row.changed),
        unchanged: count(row.unchanged),
        refused: count(row.refused),
        stale: count(row.stale),
      };
    },

    async items(scope, after, limit) {
      const cursor = after === null ? sql`` : sql` AND record_id > ${after}`;
      return rows<ItemRow>(
        executor,
        sql`SELECT record_id AS "recordId", expected_version AS "expectedVersion", outcome, code
            FROM ${item} WHERE ${scoped(scope)}${cursor}
            ORDER BY record_id LIMIT ${limit}`,
      );
    },
  };
}
