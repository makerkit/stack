import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { ImportsError } from "./errors.ts";
import type {
  Diagnostic,
  Identity,
  Link,
  Outcome,
  PreviewVerdict,
  RecordVersion,
  RowResult,
  RunStatus,
} from "./types.ts";

/** Quoted, schema-qualified table names, computed once from a validated schema. */
export type Tables = { readonly schema: string; readonly runs: string; readonly rows: string };

export type RunKey = { readonly tenantId: string; readonly runId: string };

export type RowInput = {
  values: Readonly<Record<string, string>>;
  links: Readonly<Record<string, Identity>>;
  problem?: Diagnostic;
};

export type PlannedRow = {
  verdict: PreviewVerdict;
  current: RecordVersion | null;
  links: Readonly<Record<string, Link>>;
};

export type StoredRow = {
  ordinal: number;
  entity: string;
  key: string;
  file: string;
  row: number;
  input: RowInput | null;
  plan: PlannedRow | null;
  result: RowResult | null;
};

export type Receipt = Pick<StoredRow, "ordinal" | "entity" | "file" | "row" | "result"> & {
  verdict: PreviewVerdict | null;
};

export type OutcomeCounts = Record<Outcome, number>;

/** Fresh zero counts, for a batch to tally into or a run change that settles no rows. */
export function noOutcomes(): OutcomeCounts {
  return { created: 0, updated: 0, unchanged: 0, rejected: 0 };
}

export type StoredRun = OutcomeCounts & {
  definition: string;
  status: RunStatus;
  checkpoint: number;
  attempts: number;
  failed_ordinal: number | null;
  source_count: number;
};

export type RunSnapshot = StoredRun & {
  failed_file: string | null;
  failed_row: number | null;
  receipts: Receipt[];
};

function requireRun<Run>(found: Run | undefined): Run {
  if (!found) throw new ImportsError("RUN_NOT_FOUND", "Import run not found.");
  return found;
}

const storedRowColumns =
  "ordinal, entity, external_key as key, source_file as file, source_row as row, input, plan, result";

const receiptColumns =
  "ordinal, entity, source_file as file, source_row as row, plan->'verdict' as verdict, result";

/** Run-scoped statements on one transaction's executor. */
export function runStore(tx: SqlExecutor, tables: Tables, run: RunKey) {
  const { runs, rows } = tables;

  /** Every statement is scoped to the run: $1 is the tenant and $2 the run. */
  async function query<Row>(statement: string, ...parameters: unknown[]) {
    const result = await tx.query<Row>(statement, [run.tenantId, run.runId, ...parameters]);
    return result.rows;
  }

  return {
    async create(definition: string) {
      const created = await query(
        `insert into ${runs} (tenant_id, run_id, definition, status) values ($1, $2, $3, 'staged')
         on conflict do nothing returning 1`,
        definition,
      );
      if (!created.length) {
        throw new ImportsError("RUN_EXISTS", "An import run with this ID already exists.");
      }
    },
    async setSourceCount(count: number) {
      await query(
        `update ${runs} set source_count = $3 where tenant_id = $1 and run_id = $2`,
        count,
      );
    },
    async run(lock: boolean) {
      const [found] = await query<StoredRun>(
        `select definition, status, checkpoint, attempts, failed_ordinal, source_count from ${runs}
         where tenant_id = $1 and run_id = $2 ${lock ? "for update" : ""}`,
      );
      return requireRun(found);
    },
    /**
     * Serializes commits per tenant and installation, so two runs writing the same tenant key
     * see each other's commit. Taken after the run lock, so a reader or preview holding one run
     * never blocks workers on other runs.
     */
    async lockTenant() {
      await tx.query(
        "select pg_advisory_xact_lock(hashtextextended('imports:' || $1 || ':' || $2, 0))",
        [tables.schema, run.tenantId],
      );
    },
    async insert(
      staged: readonly Pick<StoredRow, "ordinal" | "entity" | "key" | "file" | "row" | "input">[],
    ) {
      await query(
        `insert into ${rows}
          (tenant_id, run_id, ordinal, entity, external_key, source_file, source_row, input)
         select $1, $2, ordinal, entity, key, file, row, input
         from jsonb_to_recordset($3::text::jsonb) as data
          (ordinal integer, entity text, key text, file text, row integer, input jsonb)`,
        JSON.stringify(staged),
      );
    },
    page(after: number, limit: number) {
      return query<StoredRow>(
        `select ${storedRowColumns} from ${rows}
         where tenant_id = $1 and run_id = $2 and ordinal > $3
         order by ordinal limit $4`,
        after,
        limit,
      );
    },
    async snapshot(after = 0, limit = 0) {
      const [found] = await query<RunSnapshot>(
        `select r.*, failure.source_file as failed_file, failure.source_row as failed_row,
          array(select to_jsonb(receipt) from (
            select ${receiptColumns} from ${rows}
            where tenant_id = $1 and run_id = $2 and ordinal > $3
            order by ordinal limit $4
          ) receipt) as receipts
         from ${runs} r
         left join ${rows} failure on
           failure.tenant_id = r.tenant_id and failure.run_id = r.run_id
           and failure.ordinal = r.failed_ordinal
         where r.tenant_id = $1 and r.run_id = $2`,
        after,
        limit,
      );
      return requireRun(found);
    },
    async reconcile() {
      const [found] = await query<{ reconciles: boolean }>(
        `select tally.total = r.source_count and tally.mismatches = 0
          and tally.created = r.created and tally.updated = r.updated
          and tally.unchanged = r.unchanged and tally.rejected = r.rejected as reconciles
         from ${runs} r
         cross join lateral (
           select count(*) as total,
             count(*) filter (where (ordinal <= r.checkpoint) <> (result is not null)
               or ordinal > r.source_count) as mismatches,
             count(*) filter (where result->>'outcome' = 'created') as created,
             count(*) filter (where result->>'outcome' = 'updated') as updated,
             count(*) filter (where result->>'outcome' = 'unchanged') as unchanged,
             count(*) filter (where result->>'outcome' = 'rejected') as rejected
           from ${rows}
           where tenant_id = r.tenant_id and run_id = r.run_id
         ) tally
         where r.tenant_id = $1 and r.run_id = $2`,
      );
      return requireRun(found).reconciles;
    },
    async bySource(file: string, row: number) {
      const [found] = await query<Receipt>(
        `select ${receiptColumns} from ${rows}
         where tenant_id = $1 and run_id = $2 and source_file = $3 and source_row = $4`,
        file,
        row,
      );
      return found;
    },
    byIdentity(identity: Identity) {
      return query<StoredRow>(
        `select ${storedRowColumns} from ${rows}
         where tenant_id = $1 and run_id = $2 and entity = $3 and external_key = $4
         limit 2`,
        identity.entity,
        identity.key,
      );
    },
    async preview(ordinal: number, plan: PlannedRow) {
      await query(
        `update ${rows} set plan = $4::text::jsonb where tenant_id = $1 and run_id = $2 and ordinal = $3`,
        ordinal,
        JSON.stringify(plan),
      );
    },
    async finishRow(ordinal: number, result: RowResult) {
      await query(
        `update ${rows} set result = $4::text::jsonb, input = null
         where tenant_id = $1 and run_id = $2 and ordinal = $3`,
        ordinal,
        JSON.stringify(result),
      );
    },
    async advance(
      status: RunStatus,
      checkpoint: number,
      attempts: number,
      failedOrdinal: number | null = null,
      counts: OutcomeCounts = noOutcomes(),
    ) {
      await query(
        `update ${runs} set status = $3, checkpoint = $4, attempts = $5, failed_ordinal = $6,
          created = created + $7, updated = updated + $8, unchanged = unchanged + $9,
          rejected = rejected + $10
          where tenant_id = $1 and run_id = $2`,
        status,
        checkpoint,
        attempts,
        failedOrdinal,
        counts.created,
        counts.updated,
        counts.unchanged,
        counts.rejected,
      );
    },
    predictions() {
      return query<{ action: PreviewVerdict["action"]; count: number }>(
        `select plan->'verdict'->>'action' as action, count(*)::int as count
         from ${rows} where tenant_id = $1 and run_id = $2 and plan is not null group by 1`,
      );
    },
  };
}

export type RunStore = ReturnType<typeof runStore>;
