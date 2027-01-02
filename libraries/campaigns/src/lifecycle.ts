import { sql, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { checkCount, checkId, invalid } from "./errors.ts";
import {
  columns,
  conflict,
  dates,
  lock,
  run,
  scope,
  stopCampaign,
  time,
  type Database,
  type Stop,
} from "./store.ts";
import {
  key,
  snapshot,
  type CampaignProgress,
  type CampaignRecipient,
  type CampaignRecord,
  type CampaignReview,
  type CampaignRevision,
} from "./revision.ts";

export interface CampaignClient {
  inTransaction(tx: SqlExecutor): CampaignClient;
  review(input: CampaignReview): Promise<CampaignRecord>;
  /** Recover a lost review response. Mutations still require the exact reviewed revision. */
  current(input: { subjectId: string }): Promise<CampaignRecord | null>;
  get(input: CampaignRevision): Promise<CampaignProgress | null>;
  recipients(
    input: CampaignRevision & { after?: number; limit?: number; issuesOnly?: boolean },
  ): Promise<{ items: CampaignRecipient[]; next: number | null }>;
  confirm(input: CampaignRevision): Promise<CampaignRecord>;
  pause(input: CampaignRevision): Promise<CampaignRecord>;
  resume(input: CampaignRevision): Promise<CampaignRecord>;
  cancel(input: CampaignRevision): Promise<CampaignRecord>;
}

export function client(
  db: Database,
  tenantId: string,
  bound?: SqlExecutor,
  stop?: Stop,
): CampaignClient {
  checkId(tenantId, "tenantId");
  const atomic = <T>(work: (tx: SqlExecutor) => Promise<T>) => db.atomic(bound, work);
  async function change(
    input: CampaignRevision,
    action: "confirm" | "pause" | "resume" | "cancel",
  ) {
    const { revision, subjectId } = key(input);
    return atomic(async (tx) => {
      const row = await lock(tx, db, tenantId, revision, subjectId);
      const where = scope(tenantId, row);
      const { status } = row;
      if (status === "superseded") conflict();
      if (status === "scheduled" || status === "paused" || status === "review") {
        if (row.expiresAt <= (await time(tx, db))) await stopCampaign(tx, db, row, "expired", stop);
        else if (action === "cancel") await stopCampaign(tx, db, row, "cancelled", stop);
        else if (action === "confirm" && status === "review") {
          if (!row.total) conflict();
          await db.reserve?.(tx, { tenantId, subjectId, revision, total: row.total });
          // A reservation may have waited on a host lock.
          const [changed] = await run(
            tx,
            sql`UPDATE ${db.table} SET status='scheduled',confirmed_at=${db.now()}
            WHERE ${where} AND expires_at>${db.now()} RETURNING 1`,
          );
          if (!changed) conflict();
        } else if (action === "pause" || action === "resume") {
          if (status === "review") conflict();
          await run(
            tx,
            sql`UPDATE ${db.table} SET status=${action === "pause" ? "paused" : "scheduled"} WHERE ${where}`,
          );
        }
      } else if (action !== "cancel" && !(action === "confirm" && row.confirmedAt)) conflict();
      return lock(tx, db, tenantId, revision);
    });
  }
  return {
    inTransaction(tx) {
      if (!tx) invalid("tx", "missing");
      return client(db, tenantId, tx, stop);
    },
    confirm: (input) => change(input, "confirm"),
    pause: (input) => change(input, "pause"),
    resume: (input) => change(input, "resume"),
    cancel: (input) => change(input, "cancel"),
    async current(input) {
      const subjectId = input?.subjectId;
      checkId(subjectId, "subjectId");
      return atomic(async (tx) => {
        const [row] = await run<CampaignRecord>(
          tx,
          sql`SELECT ${columns} FROM ${db.table}
          WHERE tenant_id=${tenantId} AND subject_id=${subjectId} AND status<>'superseded'`,
        );
        return row ? dates(row) : null;
      });
    },
    async review(input) {
      const copy = snapshot(input, db.maxRecipients);
      const revision = crypto.randomUUID();
      return atomic(async (tx) => {
        if (copy.replaces !== undefined) {
          const [old] = await run(
            tx,
            sql`UPDATE ${db.table} SET status='superseded'
            WHERE tenant_id=${tenantId} AND subject_id=${copy.subjectId} AND revision=${copy.replaces} AND status='review' RETURNING 1`,
          );
          if (!old) conflict();
        }
        const [row] = await run<CampaignRecord>(
          tx,
          sql`INSERT INTO ${db.table}
          (tenant_id,subject_id,revision,content,status,send_at,expires_at,total,remaining,excluded)
          VALUES (${tenantId},${copy.subjectId},${revision},${copy.content}::text::jsonb,'review',${copy.sendAt},${copy.expiresAt},${copy.total},${copy.total},${copy.excluded})
          ON CONFLICT DO NOTHING RETURNING ${columns}`,
        );
        if (!row) conflict();
        await run(
          tx,
          sql`INSERT INTO ${db.recipients} (tenant_id,revision,position,recipient_id,exclusion,status)
          SELECT ${tenantId},${revision},pos,entry->>'recipientId',entry->>'exclusion',
            CASE WHEN entry->>'exclusion' IS NULL THEN 'queued' ELSE 'excluded' END
          FROM jsonb_array_elements(${copy.rows}::text::jsonb) WITH ORDINALITY AS r(entry,pos)`,
        );
        return dates(row);
      });
    },
    async recipients(input) {
      const ref = key(input);
      const { limit = 50, after = 0, issuesOnly = false } = input;
      checkCount(limit, "limit", 1);
      checkCount(after, "after");
      if (limit > 200 || after > 2147483647 || typeof issuesOnly !== "boolean")
        invalid("page", "out_of_range");
      const issues = issuesOnly
        ? sql`AND (status IN ('unknown','failed') OR receipt='failed')`
        : sql``;
      return atomic(async (tx) => {
        const rows = await run<CampaignRecipient>(
          tx,
          sql`SELECT position,recipient_id AS "recipientId",exclusion,message_id AS "messageId",status,
          attempts,reason,retry_at AS "retryAt",reference,receipt FROM ${db.recipients}
          WHERE ${scope(tenantId, ref)} AND position>${after} ${issues}
          AND EXISTS(SELECT 1 FROM ${db.table} WHERE ${scope(tenantId, ref)} AND subject_id=${ref.subjectId})
          ORDER BY position LIMIT ${limit + 1}`,
        );
        const items = rows
          .slice(0, limit)
          .map((r) => ({ ...r, retryAt: r.retryAt && new Date(r.retryAt) }));
        return { items, next: rows.length > limit ? items[limit - 1]!.position : null };
      });
    },
    async get(input) {
      const ref = key(input);
      return atomic(async (tx) => {
        const [row] = await run<CampaignProgress>(
          tx,
          sql`SELECT ${columns},stats.*
          FROM ${db.table} CROSS JOIN LATERAL (
            SELECT count(*) FILTER(WHERE status IN ('queued','pending'))::int AS pending,
            count(*) FILTER(WHERE status='sending')::int AS sending,
            count(*) FILTER(WHERE status NOT IN ('queued','pending','sending','excluded'))::int AS processed,
            count(*) FILTER(WHERE status='sent')::int AS accepted,
            count(*) FILTER(WHERE receipt IN ('delivered','read'))::int AS delivered,
            count(*) FILTER(WHERE receipt='failed')::int AS "deliveryFailed",
            count(*) FILTER(WHERE status='failed')::int AS failed,
            count(*) FILTER(WHERE status='unknown')::int AS unknown,
            count(*) FILTER(WHERE status='skipped')::int AS skipped,
            count(*) FILTER(WHERE status='cancelled')::int AS cancelled,
            count(*) FILTER(WHERE status='expired')::int AS expired
            FROM ${db.recipients} WHERE ${scope(tenantId, ref)}
          ) AS stats WHERE ${scope(tenantId, ref)} AND subject_id=${ref.subjectId}`,
        );
        return row ? dates(row) : null;
      });
    },
  };
}
