import { createBulkOperations } from "@makerkit/bulk-operations";
import { postgresBulkOperationsStore } from "@makerkit/bulk-operations/postgres";
import { sql } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

export const batchSize = 500;
export const actorId = "operator";
export const tagAction = {
  key: "tag-subscribers",
  version: "1",
};

/** The host's own permission check, sharing locks with the code that revokes it. */
export async function canTag(tx, tenantId, actor) {
  const { rows } = await tx.query(
    "select 1 from workspace_operator where workspace = $1 and actor = $2 and can_tag for share",
    [tenantId, actor],
  );
  return rows.length > 0;
}

async function tag({ tx, tenantId, item, refuse }) {
  const {
    rows: [record],
  } = await tx.query(
    "select version::text, status, tagged, blocked, withheld from subscriber where workspace = $1 and id = $2 for update",
    [tenantId, item.recordId],
  );
  if (!record) return "refused";
  if (item.expectedVersion !== null && record.version !== item.expectedVersion) return "stale";
  if (record.status !== "active") return "refused";
  if (record.tagged) return "unchanged";
  await tx.query(
    "update subscriber set tagged = true, writes = writes + 1, version = version + 1 where workspace = $1 and id = $2",
    [tenantId, item.recordId],
  );
  // Both roll back the write above with the item's savepoint.
  if (record.blocked) refuse("manual_hold");
  if (record.withheld) return "refused";
  return "changed";
}

/**
 * The host's bulk operations on one pg client. `faults` injects failures for the proof:
 * `failEnqueue`, `version` (the deployed action revision), `afterClaim` and `mutate`.
 */
export function subscriberTagging(client, schema, faults = {}) {
  const executor = fromPg(client);
  const service = createBulkOperations({
    store: postgresBulkOperationsStore(executor, { schema }),
    async enqueue({ tx, tenantId, runId, done }) {
      await tx.query(
        "insert into tag_delivery (workspace, run_id, checkpoint) values ($1, $2, $3)",
        [tenantId, runId, done],
      );
      if (faults.failEnqueue) throw new Error("delivery failure");
    },
    resolveAction: (key) =>
      key === tagAction.key
        ? {
            key,
            version: faults.version ?? tagAction.version,
            async authorize({ tx, tenantId, actor }) {
              await faults.afterClaim?.();
              return canTag(tx, tenantId, actor);
            },
            mutate: faults.mutate ?? tag,
          }
        : undefined,
  });
  return { executor, service };
}

export function snapshot(client, schema, scope, { mode, maxItems = 50_000 }) {
  const { executor, service } = subscriberTagging(client, schema);
  return executor.transaction(async (tx) => {
    if (!(await canTag(tx, scope.tenantId, actorId))) throw new Error("Tag permission required");
    return service
      .forTenant(scope.tenantId)
      .inTransaction(tx)
      .snapshot({
        runId: scope.runId,
        actorId,
        action: tagAction.key,
        version: tagAction.version,
        mode,
        maxItems,
        // Every interpolated value is a bound parameter.
        selection: sql`select id as record_id,
            case when ${mode === "preview"}::boolean then version::text end as expected_version
          from subscriber
          where workspace = ${scope.tenantId} and signed_up >= ${"2025-01-01"}::date
            and status = 'active'`,
      });
  });
}

/** Confirms a preview; returns `{ status: "unauthorized" }` when the host check fails. */
export function confirm(client, schema, scope, starter = actorId) {
  const { executor, service } = subscriberTagging(client, schema);
  return executor.transaction(async (tx) => {
    if (!(await canTag(tx, scope.tenantId, starter))) return { status: "unauthorized" };
    return service
      .forTenant(scope.tenantId)
      .inTransaction(tx)
      .confirm({ runId: scope.runId, actorId: starter });
  });
}

export function work(client, schema, scope, expectedDone, faults = {}) {
  const { executor, service } = subscriberTagging(client, schema, faults);
  return executor.transaction(async (tx) => {
    if (faults.budget) {
      const { lockTimeoutMs, statementTimeoutMs } = faults.budget;
      await tx.query(
        "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
        [`${lockTimeoutMs}ms`, `${statementTimeoutMs}ms`],
      );
    }
    return service
      .forTenant(scope.tenantId)
      .inTransaction(tx)
      .batch({ runId: scope.runId, expectedDone, batchSize: faults.batchSize ?? batchSize });
  });
}
