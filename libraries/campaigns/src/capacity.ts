import type { EligibilityDecision, MessageDelivery, MessageSettlement } from "@makerkit/messaging";
import { sql, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { checkCount, checkId, checkObject, invalid } from "./errors.ts";
import { run, time, type Database } from "./store.ts";

export interface ProviderCapacity {
  /** A stable provider account ID shared across tenants and replicas. */
  readonly providerId: string;
  readonly maxConcurrent: number;
  readonly maxMessages: number;
  readonly windowMs: number;
}
export function capacity(input: ProviderCapacity) {
  checkObject(input, "capacity");
  const { providerId, maxConcurrent, maxMessages, windowMs } = input;
  checkId(providerId, "providerId");
  checkCount(maxConcurrent, "maxConcurrent", 1);
  checkCount(maxMessages, "maxMessages", 1);
  checkCount(windowMs, "windowMs", 1);
  if (maxConcurrent > 2147483647 || maxMessages > 2147483647 || windowMs > 366 * 86400000)
    invalid("capacity", "out_of_range");
  return { providerId, maxConcurrent, maxMessages, windowMs };
}

/** Lock through Messaging's decision. No provider I/O while holding this row. */
export async function admit(
  tx: SqlExecutor,
  db: Database,
  config: ProviderCapacity,
): Promise<EligibilityDecision> {
  const { providerId, maxMessages, windowMs, maxConcurrent } = config;
  await run(tx, sql`INSERT INTO ${db.provider} (id) VALUES (${providerId}) ON CONFLICT DO NOTHING`);
  const [provider] = await run<{ until: Date | null }>(
    tx,
    sql`SELECT blocked_until AS until FROM ${db.provider} WHERE id=${providerId} FOR UPDATE`,
  );
  const now = await time(tx, db);
  if (provider?.until && new Date(provider.until) > now)
    return { action: "defer", until: new Date(provider.until) };
  const cutoff = new Date(now.getTime() - windowMs).toISOString();
  const at = now.toISOString();
  // Bound housekeeping after long idle periods. Active leases still count
  // even when their admission falls outside a short rate window.
  await run(
    tx,
    sql`DELETE FROM ${db.admission} WHERE ctid IN (
    SELECT ctid FROM ${db.admission} WHERE provider=${providerId} AND admitted_at<=${cutoff}
      AND (active_until IS NULL OR active_until<=${at}) ORDER BY admitted_at LIMIT 32)`,
  );
  const [blocked] = await run<{ until: Date | null }>(
    tx,
    sql`SELECT greatest(
    (SELECT admitted_at + ${windowMs}::bigint * interval '1 millisecond' FROM ${db.admission}
      WHERE provider=${providerId} AND admitted_at>${cutoff}
      AND ordinal=(SELECT latest-${maxMessages - 1}::bigint FROM ${db.provider} WHERE id=${providerId})),
    (SELECT ${at}::timestamptz + interval '1 second' FROM ${db.admission}
      WHERE provider=${providerId} AND active_until>${at} LIMIT 1 OFFSET ${maxConcurrent - 1})
  ) AS until`,
  );
  return blocked?.until ? { action: "defer", until: new Date(blocked.until) } : { action: "send" };
}

export async function charge(
  tx: SqlExecutor,
  db: Database,
  provider: string,
  d: MessageDelivery,
  leaseMs: number,
) {
  // Stamp after consent, campaign, provider, and Messaging frequency locks.
  await run(
    tx,
    sql`WITH next AS (UPDATE ${db.provider} SET latest=latest+1 WHERE id=${provider} RETURNING latest)
    INSERT INTO ${db.admission} (provider,tenant_id,message_id,attempt,admitted_at,active_until,ordinal)
    SELECT ${provider},${d.tenantId},${d.id},${d.attempt},${db.now()},${db.now()} + ${leaseMs}::integer * interval '1 millisecond',latest FROM next`,
  );
}

export async function release(
  tx: SqlExecutor,
  db: Database,
  provider: string,
  d: MessageDelivery,
  result: MessageSettlement,
) {
  // A timed-out transport can still be running. Keep its slot until lease expiry.
  if (result.state === "unknown" && result.errorCode === "TIMEOUT") return;
  // The provider row is always acquired before its admission rows.
  const refused = "errorCode" in result && result.errorCode === "MESSAGE_NOT_SENT";
  if (refused) {
    await run(
      tx,
      sql`UPDATE ${db.provider} SET failures=least(failures+1,7),
      blocked_until=greatest(blocked_until,${db.now()} + (1 << failures)*interval '1 second') WHERE id=${provider}`,
    );
  } else if (result.state === "sent") {
    await run(
      tx,
      sql`UPDATE ${db.provider} SET failures=greatest(failures-1,0) WHERE id=${provider}`,
    );
  }
  await run(
    tx,
    sql`UPDATE ${db.admission} SET active_until=NULL WHERE provider=${provider} AND tenant_id=${d.tenantId}
    AND message_id=${d.id} AND attempt=${d.attempt}`,
  );
}
