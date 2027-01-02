import {
  assertReadCommitted,
  ident,
  sql,
  validateSchemaName,
  withSerializedSavepoint,
  type SqlExecutor,
  type SqlFragment,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import { CampaignsError, checkCount, invalid } from "./errors.ts";
import {
  instant,
  type CampaignRecord,
  type CampaignRevision,
  type CampaignStoreOptions,
} from "./revision.ts";

export async function run<R>(tx: SqlExecutor, q: SqlFragment) {
  return (await tx.query<R>(q.text, q.values)).rows;
}
export function conflict(): never {
  throw new CampaignsError("CONFLICT", "Campaign revision or state changed.");
}
export function database(root: TransactionalSqlExecutor, options: CampaignStoreOptions) {
  if (typeof root?.transaction !== "function")
    throw new CampaignsError("TRANSACTION_REQUIRED", "Use a transactional root executor.");
  const schema = validateSchemaName(options.schema, "campaigns");
  const table = ident(schema, "campaign"),
    recipients = ident(schema, "recipient");
  const { clock, maxRecipients = 50000, reserve, settle } = options;
  checkCount(maxRecipients, "maxRecipients", 1);
  if (maxRecipients > 2147483647) invalid("maxRecipients", "out_of_range");
  if (
    ("reserve" in options && typeof reserve !== "function") ||
    ("settle" in options && typeof settle !== "function")
  )
    invalid("hooks", "not_function");
  const now = () =>
    clock
      ? sql`${instant(clock.now(), "clock")}::timestamptz`
      : sql`date_trunc('milliseconds',clock_timestamp())`;
  function atomic<T>(bound: SqlExecutor | undefined, work: (tx: SqlExecutor) => Promise<T>) {
    const checked = async (tx: SqlExecutor) => {
      await assertReadCommitted(tx);
      return work(tx);
    };
    if (!bound) return root.transaction(checked);
    if (bound.transaction || typeof bound.query !== "function")
      throw new CampaignsError("TRANSACTION_REQUIRED", "Pass a transaction callback executor.");
    return withSerializedSavepoint(bound, checked);
  }
  return {
    root,
    clock,
    table,
    recipients,
    maxRecipients,
    now,
    atomic,
    reserve,
    settle,
    provider: ident(schema, "provider"),
    admission: ident(schema, "admission"),
    recovery: ident(schema, "recovery"),
  };
}
export type Database = ReturnType<typeof database>;
export type Stop = (tx: SqlExecutor, record: CampaignRecord) => Promise<void>;
export const columns = sql`tenant_id AS "tenantId",subject_id AS "subjectId",revision,status,content,total,excluded,
  send_at AS "sendAt",expires_at AS "expiresAt",confirmed_at AS "confirmedAt",settled_at AS "settledAt",maintenance_retry_at AS "maintenanceRetryAt"`;
export function dates<T extends CampaignRecord>(row: T): T {
  return {
    ...row,
    sendAt: new Date(row.sendAt),
    expiresAt: new Date(row.expiresAt),
    confirmedAt: row.confirmedAt && new Date(row.confirmedAt),
    maintenanceRetryAt: row.maintenanceRetryAt && new Date(row.maintenanceRetryAt),
    settledAt: row.settledAt && new Date(row.settledAt),
  };
}
export async function lock(
  tx: SqlExecutor,
  db: Database,
  tenantId: string,
  revision: string,
  subjectId?: string,
) {
  const [record] = await run<CampaignRecord>(
    tx,
    sql`SELECT ${columns} FROM ${db.table}
    WHERE tenant_id=${tenantId} AND revision=${revision} FOR UPDATE`,
  );
  if (!record || (subjectId !== undefined && record.subjectId !== subjectId)) conflict();
  return dates(record);
}
export function scope(tenantId: string, { revision }: CampaignRevision) {
  return sql`tenant_id=${tenantId} AND revision=${revision}`;
}
export async function time(tx: SqlExecutor, db: Database) {
  const [row] = await run<{ now: Date }>(tx, sql`SELECT ${db.now()} AS now`);
  return new Date(row!.now);
}

// Callers hold the campaign lock. The partial index avoids a count over the
// whole audience on every settlement. The grouped count runs only on closure.
export async function finish(tx: SqlExecutor, db: Database, row: CampaignRecord) {
  if (row.settledAt || !row.confirmedAt) return;
  const { tenantId, subjectId, revision } = row;
  const where = scope(tenantId, row);
  const [open] = await run(
    tx,
    sql`SELECT 1 FROM ${db.recipients} WHERE ${where} AND status IN ('queued','pending','sending') LIMIT 1`,
  );
  if (open) return;
  const [closed] = await run(
    tx,
    sql`UPDATE ${db.table} SET maintenance_retry_at=NULL,settled_at=${db.now()},status=CASE WHEN status IN ('scheduled','paused') THEN 'complete' ELSE status END
    WHERE ${where} AND settled_at IS NULL RETURNING 1`,
  );
  if (!closed) return;
  const [counts] = await run<{ used: number; total: number; excluded: number }>(
    tx,
    sql`SELECT count(*) FILTER(WHERE status IN ('sent','unknown'))::int AS used,
      count(*) FILTER(WHERE status<>'excluded')::int AS total,
      count(*) FILTER(WHERE status='excluded')::int AS excluded
      FROM ${db.recipients} WHERE ${where}`,
  );
  if (!counts || counts.total !== row.total || counts.excluded !== row.excluded) {
    throw new CampaignsError("INCONSISTENT_TOTAL", "Cannot settle a partial audience.");
  }
  const { used } = counts;
  await db.settle?.(tx, { tenantId, revision, subjectId, used, released: row.total - used });
}

export async function stopCampaign(
  tx: SqlExecutor,
  db: Database,
  row: CampaignRecord,
  status: "cancelled" | "expired",
  stop?: Stop,
) {
  if (stop) await stop(tx, row);
  const where = scope(row.tenantId, row);
  await run(tx, sql`UPDATE ${db.table} SET status=${status},remaining=0 WHERE ${where}`);
  await run(
    tx,
    sql`UPDATE ${db.recipients} SET status=${status}, retry_at=NULL WHERE ${where} AND status IN ('queued','pending')`,
  );
  await finish(tx, db, row);
}
