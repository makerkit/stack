import {
  createMessaging,
  type EligibilityDecision,
  type MessageDelivery,
  type MessagingStore,
  type MessageSummary,
  type MessagingService,
  type MessageSender,
  type MessagingOptions,
} from "@makerkit/messaging";
import { postgresMessagingStore } from "@makerkit/messaging/postgres";
import {
  sql,
  sqlSession,
  withSerializedSavepoint,
  type SqlExecutor,
} from "@makerkit/stack-kit/sql";
import { admit, charge, release, type ProviderCapacity } from "./capacity.ts";
import { CampaignsError, checkId, invalid } from "./errors.ts";
import { instant, type CampaignRecord } from "./revision.ts";
import {
  columns,
  conflict,
  dates,
  finish,
  lock,
  run,
  scope,
  stopCampaign,
  time,
  type Database,
  type Stop,
} from "./store.ts";

export interface Dispatch {
  db: Database;
  messages: MessagingService;
  messagingSchema: string;
  stop: Stop;
  capacity: ProviderCapacity;
  settings: Omit<MessagingOptions, "store" | "canSend">;
  check: (
    tx: SqlExecutor,
    delivery: MessageDelivery,
    subjectId: string,
    signal: AbortSignal,
  ) => Promise<EligibilityDecision>;
}

// One turn publishes at most one message. The turn sequence (unlike a wall
// clock) rotates even when several workers see the same instant.
async function stage(tx: SqlExecutor, { db, messages }: Dispatch) {
  const [row] = await run<CampaignRecord>(
    tx,
    sql`WITH turns AS (
      SELECT tenant_id AS owner,min(turn) AS next FROM ${db.table}
      WHERE status='scheduled' AND remaining>0 AND send_at<=${db.now()} AND expires_at>${db.now()}
      GROUP BY tenant_id
    )
    SELECT ${columns} FROM ${db.table} c JOIN turns ON c.tenant_id=owner AND c.turn=next
    WHERE c.status='scheduled' AND c.remaining>0
    ORDER BY (SELECT last.turn FROM ${db.table} last WHERE last.tenant_id=owner AND last.served
      ORDER BY last.turn DESC LIMIT 1) NULLS FIRST, c.turn
    LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
  );
  if (!row) return false;
  const { tenantId, revision, content, sendAt, expiresAt } = dates(row);
  const where = scope(tenantId, row);
  const [target] = await run<{ id: string }>(
    tx,
    sql`SELECT recipient_id AS id FROM ${db.recipients}
    WHERE ${where} AND status='queued' ORDER BY position LIMIT 1`,
  );
  if (!target) conflict();
  const published = await messages.forTenant(tenantId).inTransaction(tx).publish({
    // Store the immutable content once. A campaign worker resolves the
    // revision before both policy evaluation and provider submission.
    topic: content.topic,
    channel: content.channel,
    payload: { revision },
    recipientId: target.id,
    key: revision,
    subject: revision,
    sendAt,
    expiresAt,
  });
  await run(
    tx,
    sql`UPDATE ${db.recipients} SET message_id=${published.id},status='pending'
    WHERE ${where} AND recipient_id=${target.id}`,
  );
  await run(
    tx,
    sql`UPDATE ${db.table} SET remaining=remaining-1,turn=DEFAULT,served=true WHERE ${where}`,
  );
  return true;
}

type Failed = (row: CampaignRecord) => void;
async function expire(tx: SqlExecutor, { db, stop }: Dispatch, failed: Failed) {
  const [row] = await run<CampaignRecord>(
    tx,
    sql`SELECT ${columns} FROM ${db.table}
    WHERE status IN ('scheduled','paused') AND expires_at<=${db.now()}
    AND (maintenance_retry_at IS NULL OR maintenance_retry_at<=${db.now()})
    ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
  );
  if (!row) return;
  try {
    await stopCampaign(tx, db, dates(row), "expired", stop);
  } catch (error) {
    failed(row);
    throw error;
  }
}

// One way projection. The campaign table never authorizes an attempt,
// schedules a retry, or accepts a receipt independently of Messaging.
export async function project(
  tx: SqlExecutor,
  ctx: Dispatch,
  row: CampaignRecord,
  message: MessageSummary,
  reason?: string,
) {
  const { db, messages } = ctx;
  const { tenantId, revision } = row;
  if (message.subject !== revision) conflict();
  let status = message.status === "checking" ? "pending" : message.status;
  if (status === "pending" && (row.status === "cancelled" || row.status === "expired")) {
    await messages.forTenant(tenantId).inTransaction(tx).cancel({ id: message.id });
    status = row.status;
  }
  const [updated] = await run(
    tx,
    sql`UPDATE ${db.recipients}
    SET status=${status},attempts=${message.attempts},reason=${reason ?? message.skipReason ?? message.lastErrorCode},
      retry_at=${status === "pending" ? message.nextAttemptAt : null},reference=${JSON.stringify(message.reference)}::text::jsonb,
      receipt=${message.receipt?.status ?? null}
    WHERE ${scope(tenantId, row)} AND message_id=${message.id} AND recipient_id=${message.recipientId} RETURNING 1`,
  );
  if (!updated) conflict();
  if (status !== "pending" && status !== "sending") await finish(tx, db, row);
}

async function recover(tx: SqlExecutor, ctx: Dispatch, failed: Failed) {
  const { db, messages } = ctx;
  const [item] = await run<{ tenantId: string; id: string; revision: string }>(
    tx,
    sql`SELECT q.tenant_id AS "tenantId",q.message_id AS id,c.revision
    FROM ${db.recovery} q JOIN ${db.recipients} r USING(tenant_id,message_id)
    JOIN ${db.table} c ON (c.tenant_id,c.revision)=(q.tenant_id,r.revision)
    WHERE c.maintenance_retry_at IS NULL OR c.maintenance_retry_at<=${db.now()}
    LIMIT 1 FOR UPDATE OF q,c SKIP LOCKED`,
  );
  if (!item) return;
  const row = await lock(tx, db, item.tenantId, item.revision);
  try {
    const current = await messages.forTenant(item.tenantId).inTransaction(tx).get({ id: item.id });
    if (!current) conflict();
    await project(tx, ctx, row, current);
    await run(
      tx,
      sql`DELETE FROM ${db.recovery} WHERE tenant_id=${item.tenantId} AND message_id=${item.id}`,
    );
    if (row.maintenanceRetryAt)
      await run(
        tx,
        sql`UPDATE ${db.table} SET maintenance_retry_at=NULL WHERE ${scope(item.tenantId, row)}`,
      );
  } catch (error) {
    failed(row);
    throw error;
  }
}

async function checkBeforeDeadline(
  tx: SqlExecutor,
  ctx: Dispatch,
  row: CampaignRecord,
  delivery: MessageDelivery,
) {
  const signal = AbortSignal.timeout(10000);
  const abort = Promise.withResolvers<null>();
  const onAbort = () => abort.resolve(null);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const decision = await Promise.race([
      ctx.check(tx, structuredClone(delivery), row.subjectId, signal),
      abort.promise,
    ]);
    if (signal.aborted || decision === null)
      throw new CampaignsError("ELIGIBILITY_TIMEOUT", "Eligibility check timed out.");
    return decision;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function eligibility(
  tx: SqlExecutor,
  ctx: Dispatch,
  row: CampaignRecord,
  delivery: MessageDelivery,
) {
  const { db, capacity } = ctx;
  if (row.status === "paused")
    return { action: "defer", until: new Date((await time(tx, db)).getTime() + 1000) } as const;
  if (row.status !== "scheduled") return { action: "skip", reason: "CAMPAIGN_CLOSED" } as const;
  const result = await checkBeforeDeadline(tx, ctx, row, delivery);
  switch (result?.action) {
    case "send": {
      if (Reflect.ownKeys(result).length !== 1 || !Object.hasOwn(result, "action"))
        invalid("check", "ambiguous");
      return admit(tx, db, capacity);
    }
    case "skip": {
      const reason = result.reason;
      checkId(reason, "reason");
      return { action: "skip", reason } as const;
    }
    case "defer": {
      if (!(result.until instanceof Date)) invalid("until", "invalid_date");
      return { action: "defer", until: instant(result.until, "until") } as const;
    }
    default:
      invalid("check", "invalid_decision");
  }
}

// Only the decorated worker sees this nested store. Messaging asks it for
// transactions around decide and settle. Those are real savepoints under the
// campaign lock, and the decorator waits for the OUTER commit before returning
// permission to send. This also isolates provider-reference conflicts.
function nested(tx: SqlExecutor, schema: string) {
  return postgresMessagingStore(
    {
      [sqlSession]: tx[sqlSession],
      query: (text, args) => tx.query(text, args),
      transaction: (work) => withSerializedSavepoint(tx, work),
    },
    { schema },
  );
}

/** A fresh closure binds exactly one Messaging lease to one worker invocation. */
export async function dispatch(ctx: Dispatch, send: MessageSender) {
  if (typeof send !== "function") invalid("send", "not_function");
  const { db, messages, messagingSchema, capacity, settings } = ctx;
  const atomic = <T>(work: (tx: SqlExecutor) => Promise<T>) => db.atomic(undefined, work);
  // The failed transaction must roll back in full, including host writes.
  // Back off this revision independently so one tenant cannot block all polls.
  async function maintain<T>(work: (tx: SqlExecutor, failed: Failed) => Promise<T>) {
    let failure: CampaignRecord | undefined;
    try {
      return await atomic((tx) =>
        work(tx, (row) => {
          failure = row;
        }),
      );
    } catch (error) {
      if (failure) {
        const row = failure;
        await run(
          db.root,
          sql`UPDATE ${db.table} SET maintenance_retry_at=${db.now()}+interval '30 seconds'
          WHERE ${scope(row.tenantId, row)} AND settled_at IS NULL`,
        );
      }
      throw error;
    }
  }
  let delivery: MessageDelivery;
  let leaseMs: number;
  const store: MessagingStore = {
    ...postgresMessagingStore(db.root, { schema: messagingSchema }),
    async claim(token, now, lease, check) {
      leaseMs = lease;
      const claim = await maintain(async (tx, failed) => {
        await recover(tx, ctx, failed);
        await expire(tx, ctx, failed);
        const queue = nested(tx, messagingSchema);
        let result = await queue.claim(token, now, lease, check);
        if (result.status === "idle" && (await stage(tx, ctx)))
          result = await queue.claim(token, now, lease, check);
        if (result.status === "expired" || result.status === "deadline") {
          await run(
            tx,
            sql`INSERT INTO ${db.recovery} (tenant_id,message_id) VALUES (${result.tenantId},${result.messageId}) ON CONFLICT DO NOTHING`,
          );
        }
        return result;
      });
      if (claim.status === "expired" || claim.status === "deadline")
        await maintain((tx, failed) => recover(tx, ctx, failed));
      if (claim.status === "checking") delivery = structuredClone(claim.delivery);
      return claim;
    },
    decide(token, _decision, clock, limit) {
      return atomic(async (tx) => {
        const { tenantId, subject, id } = delivery;
        const row = await lock(tx, db, tenantId, subject);
        if (delivery.topic !== row.content.topic || delivery.channel !== row.content.channel)
          conflict();
        delivery = { ...delivery, payload: row.content.payload };
        const decision = await eligibility(tx, ctx, row, delivery);
        const result = await nested(tx, messagingSchema).decide(token, decision, clock, limit);
        if (result.status === "lease_lost") return result;
        if (result.status === "sending")
          await charge(tx, db, capacity.providerId, delivery, leaseMs);
        const current = await messages.forTenant(tenantId).inTransaction(tx).get({ id });
        if (!current) conflict();
        const reason = decision.action === "send" ? "FREQUENCY_LIMIT" : "DEFERRED";
        await project(tx, ctx, row, current, result.status === "deferred" ? reason : undefined);
        return result;
      });
    },
    settle(token, settlement, clock) {
      return atomic(async (tx) => {
        const { tenantId, subject, id } = delivery;
        const row = await lock(tx, db, tenantId, subject);
        const result = await nested(tx, messagingSchema).settle(token, settlement, clock);
        if (result.status === "lease_lost") return result;
        await release(tx, db, capacity.providerId, delivery, settlement);
        const current = await messages.forTenant(tenantId).inTransaction(tx).get({ id });
        if (!current) conflict();
        await project(tx, ctx, row, current);
        if (
          current.status === "pending" &&
          (row.status === "cancelled" || row.status === "expired")
        )
          return { status: "cancelled" as const };
        return result;
      });
    },
  };
  return createMessaging({ ...settings, store, canSend: () => ({ action: "send" }) }).deliverNext(
    (_claim, signal) => send(structuredClone(delivery), signal),
  );
}
