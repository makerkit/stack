import { validateId } from "@makerkit/stack-kit";
import {
  assertReadCommitted,
  defineMigrations,
  migrate,
  validateSchemaName,
  withSerializedSavepoint,
  type MigrateResult,
  type SqlExecutor,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import { checkObject, invalid } from "./errors.ts";

export const reportingMigrations = defineMigrations({
  namespace: "reporting",
  defaultSchema: "reporting",
  migrations: [
    {
      version: 1,
      name: "0001_rollups",
      sql: `
CREATE TABLE __SCHEMA__.checkpoint (
  tenant_id text NOT NULL, report_id text NOT NULL,
  position bigint NOT NULL CHECK (position BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (tenant_id, report_id)
);
CREATE TABLE __SCHEMA__.bucket (
  tenant_id text NOT NULL, report_id text NOT NULL, label text NOT NULL,
  value text, PRIMARY KEY (tenant_id, report_id, label),
  FOREIGN KEY (tenant_id, report_id) REFERENCES __SCHEMA__.checkpoint ON DELETE CASCADE
);
`,
    },
  ],
});

export interface RollupScope {
  tenantId: string;
  /** Include the authorized audience, definition version, dimension and measure in this key. */
  reportId: string;
}

export interface RollupChange {
  /** Contiguous source position within this tenant and report stream. */
  position: number;
  /** A correction spanning buckets invalidates both. Use null for creation or deletion. */
  before: string | null;
  after: string | null;
}

export interface RollupBatch extends RollupScope {
  expectedCheckpoint: number;
  changes: readonly RollupChange[];
}

export type RecomputeBucket = (
  input: RollupScope & {
    tx: SqlExecutor;
    label: string;
    through: number;
  },
) => Promise<string | null>;

export type RollupResult =
  | { status: "stale"; checkpoint: number }
  | { status: "applied"; checkpoint: number; recomputed: number };

export interface RollupClient {
  refresh(input: RollupBatch, recompute: RecomputeBucket): Promise<RollupResult>;
  read(input: RollupScope & { labels: readonly string[] }): Promise<{
    checkpoint: number;
    rows: { label: string; value: string | null }[];
  }>;
}

export interface PostgresRollups extends RollupClient {
  migrate(): Promise<MigrateResult>;
  inTransaction(tx: SqlExecutor): RollupClient;
}

function scope(input: RollupScope) {
  checkObject(input);
  const { tenantId, reportId } = input;
  if (validateId(tenantId) || validateId(reportId)) invalid("scope", "invalid");
  return { tenantId, reportId };
}

function plan(input: RollupBatch) {
  const owner = scope(input);
  const { expectedCheckpoint, changes } = input;
  if (!Number.isSafeInteger(expectedCheckpoint) || expectedCheckpoint < 0)
    invalid("checkpoint", "range");
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > 100)
    invalid("changes", "limit");
  const labels = new Set<string>();
  let through = expectedCheckpoint;
  for (const item of changes) {
    checkObject(item, "change");
    if (!Number.isSafeInteger(item.position) || item.position !== ++through)
      invalid("position", "gap");
    if (item.before === null && item.after === null) invalid("change", "empty");
    for (const label of [item.before, item.after]) {
      if (label !== null) {
        if (validateId(label)) invalid("label", "invalid");
        labels.add(label);
      }
    }
  }
  return { owner, labels, expectedCheckpoint, through };
}

type Run = <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;
function client(schema: string, run: Run): RollupClient {
  return {
    async refresh(input, recompute) {
      const { owner, labels, expectedCheckpoint, through } = plan(input);
      if (typeof recompute !== "function") invalid("recompute", "invalid");
      const ids = [owner.tenantId, owner.reportId];
      return run(async (tx) => {
        await assertReadCommitted(tx);
        await tx.query(
          `INSERT INTO "${schema}".checkpoint (tenant_id,report_id,position)
            VALUES ($1,$2,0) ON CONFLICT DO NOTHING`,
          ids,
        );
        const { rows } = await tx.query<{ position: string }>(
          `SELECT position::text FROM "${schema}".checkpoint WHERE tenant_id=$1 AND report_id=$2 FOR UPDATE`,
          ids,
        );
        const checkpoint = Number(rows[0]!.position);
        if (checkpoint !== expectedCheckpoint) return { status: "stale", checkpoint };
        // Replace affected buckets. Distinct counts and percentiles cannot be added or subtracted.
        for (const label of labels) {
          const value = await recompute({ ...owner, tx, label, through });
          if (
            value !== null &&
            (typeof value !== "string" || value.length > 512 || !/^-?\d+(?:\.\d+)?$/u.test(value))
          )
            invalid("value", "decimal");
          await tx.query(
            `INSERT INTO "${schema}".bucket (tenant_id,report_id,label,value) VALUES ($1,$2,$3,$4)
             ON CONFLICT (tenant_id,report_id,label) DO UPDATE SET value=EXCLUDED.value`,
            [...ids, label, value],
          );
        }
        await tx.query(
          `UPDATE "${schema}".checkpoint SET position=$3 WHERE tenant_id=$1 AND report_id=$2`,
          [...ids, through],
        );
        return { status: "applied", checkpoint: through, recomputed: labels.size };
      });
    },
    async read(input) {
      const { tenantId, reportId } = scope(input);
      if (!Array.isArray(input.labels) || input.labels.length > 500) invalid("labels", "limit");
      const labels = Array.from(input.labels);
      for (const label of labels) if (validateId(label)) invalid("label", "invalid");
      return run(async (tx) => {
        // The checkpoint and cells must come from the same snapshot.
        const { rows } = await tx.query<{
          position: string;
          label: string | null;
          value: string | null;
        }>(
          `SELECT c.position::text, b.label, b.value FROM "${schema}".checkpoint c
           LEFT JOIN "${schema}".bucket b ON b.tenant_id=c.tenant_id AND b.report_id=c.report_id
             AND b.label IN (SELECT jsonb_array_elements_text($3::jsonb))
           WHERE c.tenant_id=$1 AND c.report_id=$2 ORDER BY b.label COLLATE "C"`,
          [tenantId, reportId, JSON.stringify(labels)],
        );
        return {
          checkpoint: Number(rows[0]?.position ?? 0),
          rows: rows.flatMap(({ label, value }) => (label === null ? [] : [{ label, value }])),
        };
      });
    },
  };
}

/** Persist incremental rollups with a per-tenant report checkpoint in the same transaction. */
export function createPostgresRollups(options: {
  executor: TransactionalSqlExecutor;
  schema?: string;
}): PostgresRollups {
  if (typeof options?.executor?.transaction !== "function") invalid("executor", "transaction");
  const { executor } = options;
  const schema = validateSchemaName(options.schema, reportingMigrations.defaultSchema);
  return {
    ...client(schema, (fn) => executor.transaction(fn)),
    migrate: () => migrate({ executor, schema, migrations: reportingMigrations }),
    inTransaction(tx) {
      if (typeof tx?.query !== "function" || tx.transaction) invalid("tx", "transaction_bound");
      return client(schema, (fn) => withSerializedSavepoint(tx, fn));
    },
  };
}
