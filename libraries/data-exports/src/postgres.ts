import {
  defineMigrations,
  ident,
  isInTransaction,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { FormulaEscaping } from "./csv.ts";
import { DataExportsError } from "./errors.ts";
import type { DataExportsStore, ExportRun } from "./index.ts";

/** The schema used when none is given. */
export const defaultSchema = "data_exports";

/**
 * The library's migrations. Apply them with `migrate({ executor, migrations, schema? })` from
 * `@makerkit/stack-kit/sql`. Version 1 needs PostgreSQL 13 or later (`gen_random_uuid`).
 */
export const migrations = defineMigrations({
  namespace: "data_exports",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.run (
  tenant_id text NOT NULL,
  id text NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id text NOT NULL,
  snapshot text NOT NULL,
  columns jsonb NOT NULL,
  formula_escaping text NOT NULL DEFAULT 'prefix' CHECK (formula_escaping IN ('prefix','none')),
  expires_at timestamptz(3) NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','ready','cancelled','failed')),
  next_part integer NOT NULL DEFAULT 1 CHECK (next_part >= 1),
  cursor text,
  row_count bigint NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (tenant_id,id)
);
CREATE INDEX run_tenant_expiry_idx ON __SCHEMA__.run (tenant_id,expires_at,id);
CREATE INDEX run_expiry_idx ON __SCHEMA__.run (expires_at,tenant_id,id);
CREATE TABLE __SCHEMA__.part (
  tenant_id text NOT NULL,
  id text NOT NULL,
  part integer NOT NULL CHECK (part >= 0),
  body text NOT NULL CHECK (octet_length(body) <= 1048576),
  PRIMARY KEY (tenant_id,id,part),
  FOREIGN KEY (tenant_id,id) REFERENCES __SCHEMA__.run (tenant_id,id) ON DELETE CASCADE
);
`,
    },
  ],
});

/** Options for {@link postgresDataExportsStore}. */
export interface PostgresDataExportsStoreOptions {
  /** Defaults to `data_exports`. Must match the schema the migrations ran in. */
  schema?: string;
}

interface RunRow {
  tenantId: string;
  id: string;
  generation: string;
  actorId: string;
  snapshot: string;
  columns: string[] | string;
  formulaEscaping: FormulaEscaping;
  expiresAt: string;
  status: ExportRun["status"];
  nextPart: number | string;
  cursor: string | null;
  rows: string;
  attempts: number | string;
}

/** Reads `timestamptz` as epoch milliseconds so DateStyle and driver parsing never matter. */
const epochMs = (column: string) => `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

function toRun(row: RunRow): ExportRun {
  return {
    tenantId: row.tenantId,
    id: row.id,
    generation: row.generation,
    actorId: row.actorId,
    snapshot: row.snapshot,
    columns: typeof row.columns === "string" ? JSON.parse(row.columns) : row.columns,
    formulaEscaping: row.formulaEscaping,
    expiresAt: new Date(Number(row.expiresAt)),
    status: row.status,
    nextPart: Number(row.nextPart),
    cursor: row.cursor,
    rows: Number(row.rows),
    attempts: Number(row.attempts),
  };
}

/**
 * The PostgreSQL {@link DataExportsStore}. Run `migrations` in the same schema first.
 *
 * @example
 * ```ts
 * const store = postgresDataExportsStore(fromPg(pool), { schema: "data_exports" });
 * ```
 */
export function postgresDataExportsStore(
  executor: SqlExecutor,
  options: PostgresDataExportsStoreOptions = {},
): DataExportsStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  const run = ident(schema, "run").text;
  const part = ident(schema, "part").text;
  return bind(executor, run, part);
}

// Older postgres.js writers serialized the array twice. Column names are always
// an array, so a stored JSON string can be decoded without ambiguity.
const normalizedColumns = `CASE WHEN jsonb_typeof(columns) = 'string'
  THEN (columns #>> '{}')::jsonb ELSE columns END`;

function transactionRequired(): DataExportsError {
  return new DataExportsError(
    "TRANSACTION_REQUIRED",
    "Pass the executor from the host transaction callback.",
  );
}

function bind(executor: SqlExecutor, run: string, part: string, root = executor): DataExportsStore {
  // Standalone queries can autocommit. Query-only executors joining the host must
  // be inside its transaction, even when a wrapper hides the original pool.
  const needsProbe = executor !== root && !executor.savepoint;
  async function query<R>(text: string, params: readonly unknown[]): Promise<R[]> {
    if (needsProbe && !(await isInTransaction(executor))) throw transactionRequired();
    return (await executor.query<R>(text, params)).rows;
  }

  return {
    inTransaction(tx) {
      if (tx === root || typeof tx?.transaction === "function" || typeof tx?.query !== "function") {
        throw transactionRequired();
      }
      return bind(tx, run, part, root);
    },

    async currentTime() {
      const [row] = await query<{ now: string }>(
        `SELECT ${epochMs("statement_timestamp()")} AS now`,
        [],
      );
      return new Date(Number(row?.now));
    },

    async create(input) {
      const args = [
        input.tenantId,
        input.id,
        input.actorId,
        input.snapshot,
        JSON.stringify(input.columns),
        input.expiresAt.toISOString(),
        input.formulaEscaping,
      ];
      const inserted = await query(
        `WITH created AS (
          INSERT INTO ${run} (tenant_id,id,actor_id,snapshot,columns,expires_at,formula_escaping)
          VALUES ($1,$2,$3,$4,$5::text::jsonb,$6::timestamptz,$7)
          ON CONFLICT (tenant_id,id) DO NOTHING RETURNING tenant_id,id
        )
        INSERT INTO ${part} (tenant_id,id,part,body)
          SELECT tenant_id,id,0,$8 FROM created RETURNING part`,
        [...args, input.header],
      );
      if (inserted.length > 0) return { status: "created" };
      // The ID is taken: an identical retry is a duplicate, anything else conflicts.
      const matches = await query(
        `SELECT 1 FROM ${run} WHERE tenant_id=$1 AND id=$2
           AND actor_id=$3 AND snapshot=$4 AND ${normalizedColumns}=$5::text::jsonb
           AND expires_at=$6::timestamptz AND formula_escaping=$7`,
        args,
      );
      return { status: matches.length > 0 ? "duplicate" : "key_conflict" };
    },

    async get(scope, now) {
      const [row] = await query<RunRow>(
        `SELECT tenant_id AS "tenantId",id,generation::text,actor_id AS "actorId",snapshot,
           ${normalizedColumns} AS columns,formula_escaping AS "formulaEscaping",${epochMs("expires_at")} AS "expiresAt",
           status,next_part AS "nextPart",cursor,row_count::text AS rows,attempts
         FROM ${run} WHERE tenant_id=$1 AND id=$2 AND expires_at > $3::timestamptz`,
        [scope.tenantId, scope.id, now.toISOString()],
      );
      return row ? toRun(row) : null;
    },

    async append(target, page, now) {
      const rows = await query(
        `WITH advanced AS (
          UPDATE ${run} SET next_part=next_part+1,cursor=$4,attempts=0,
            row_count=row_count+$5::integer,
            status=CASE WHEN $4::text IS NULL THEN 'ready' ELSE 'queued' END
          WHERE tenant_id=$1 AND id=$2 AND next_part=$3 AND status='queued'
            AND generation=$7::uuid AND expires_at > $8::timestamptz
          RETURNING tenant_id,id
        )
        INSERT INTO ${part} (tenant_id,id,part,body)
          SELECT tenant_id,id,$3,$6 FROM advanced RETURNING part`,
        [
          target.tenantId,
          target.id,
          target.nextPart,
          page.next,
          page.count,
          page.text,
          target.generation,
          now.toISOString(),
        ],
      );
      return { status: rows.length > 0 ? "appended" : "stale" };
    },

    async recordFailure(target, input, now) {
      const [row] = await query<{ status: string; attempts: number | string }>(
        `UPDATE ${run} SET attempts=attempts+1,
           status=CASE WHEN $5::boolean OR attempts+1 >= $6::integer THEN 'failed' ELSE status END
         WHERE tenant_id=$1 AND id=$2 AND next_part=$3 AND status='queued'
           AND generation=$4::uuid AND expires_at > $7::timestamptz
         RETURNING status,attempts`,
        [
          target.tenantId,
          target.id,
          target.nextPart,
          target.generation,
          input.permanent,
          input.maxAttempts,
          now.toISOString(),
        ],
      );
      if (!row) return { status: "stale" };
      return row.status === "failed"
        ? { status: "failed" }
        : { status: "retry", attempts: Number(row.attempts) };
    },

    async part(target, index, now) {
      const [row] = await query<{ body: string }>(
        `SELECT p.body FROM ${part} p JOIN ${run} r USING (tenant_id,id)
         WHERE p.tenant_id=$1 AND p.id=$2 AND p.part=$3 AND r.status='ready'
           AND r.generation=$4::uuid AND r.expires_at > $5::timestamptz`,
        [target.tenantId, target.id, index, target.generation, now.toISOString()],
      );
      return row?.body ?? null;
    },

    async cancel(target, now) {
      const rows = await query(
        `UPDATE ${run} SET status='cancelled'
         WHERE tenant_id=$1 AND id=$2 AND generation=$3::uuid AND status<>'cancelled'
           AND expires_at > $4::timestamptz
         RETURNING id`,
        [target.tenantId, target.id, target.generation, now.toISOString()],
      );
      return { status: rows.length > 0 ? "cancelled" : "stale" };
    },

    async purgeExpired(input) {
      // Spread the part budget evenly across the runs in this sweep. A run with more parts
      // than its share loses only that share and is kept for a later sweep; smaller runs are
      // deleted and their parts cascade. SKIP LOCKED lets concurrent sweeps share the work.
      const partsPerRun = Math.floor(input.partLimit / input.runLimit);
      const [row] = await query<{ runs: number | string; parts: number | string }>(
        `WITH expired AS MATERIALIZED (
          SELECT tenant_id,id FROM ${run}
          WHERE ($1::text IS NULL OR tenant_id=$1) AND expires_at <= $2::timestamptz
          ORDER BY expires_at,tenant_id,id LIMIT $3 FOR UPDATE SKIP LOCKED
        ), candidates AS MATERIALIZED (
          SELECT e.tenant_id,e.id,p.part,
            row_number() OVER (PARTITION BY e.tenant_id,e.id ORDER BY p.part) AS position
          FROM expired e
          LEFT JOIN LATERAL (
            SELECT part FROM ${part} WHERE tenant_id=e.tenant_id AND id=e.id
            ORDER BY part LIMIT $4+1
          ) p ON true
        ), oversized AS MATERIALIZED (
          SELECT DISTINCT tenant_id,id FROM candidates WHERE position>$4
        ), trimmed AS (
          DELETE FROM ${part} p USING candidates c, oversized o
          WHERE p.tenant_id=c.tenant_id AND p.id=c.id AND p.part=c.part
            AND o.tenant_id=c.tenant_id AND o.id=c.id AND c.position<=$4
          RETURNING 1
        ), removed AS (
          DELETE FROM ${run} r USING expired e
          WHERE r.tenant_id=e.tenant_id AND r.id=e.id
            AND NOT EXISTS (SELECT 1 FROM oversized o WHERE o.tenant_id=r.tenant_id AND o.id=r.id)
          RETURNING r.tenant_id,r.id
        )
        SELECT (SELECT count(*) FROM removed)::int AS runs,
          ((SELECT count(*) FROM trimmed)
            + (SELECT count(*) FROM candidates c JOIN removed USING (tenant_id,id)
               WHERE c.part IS NOT NULL))::int AS parts`,
        [input.tenantId, input.before.toISOString(), input.runLimit, partsPerRun],
      );
      return { runs: Number(row?.runs ?? 0), parts: Number(row?.parts ?? 0) };
    },
  };
}
