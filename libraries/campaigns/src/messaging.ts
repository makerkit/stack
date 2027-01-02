import {
  createMessaging,
  type DeliveryStep,
  type EligibilityDecision,
  type FrequencyLimit,
  type MessageDelivery,
  type MessageSender,
  type MessagingClient,
  type MessagingOptions,
} from "@makerkit/messaging";
import { postgresMessagingStore } from "@makerkit/messaging/postgres";
import type { RetryPolicy } from "@makerkit/stack-kit";
import {
  type SqlExecutor,
  type TransactionalSqlExecutor,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import { capacity, type ProviderCapacity } from "./capacity.ts";
import { dispatch, project, type Dispatch } from "./dispatch.ts";
import { checkCount, checkObject, invalid } from "./errors.ts";
import { client, type CampaignClient } from "./lifecycle.ts";
import type { CampaignStoreOptions } from "./revision.ts";
import { conflict, database, lock } from "./store.ts";

export type { ProviderCapacity } from "./capacity.ts";
export const defaultMessagingSchema = "campaign_messaging";

export interface CampaignMessagingOptions extends CampaignStoreOptions {
  /** A dedicated Messaging schema processed exclusively through this worker. */
  readonly messagingSchema?: string;
  readonly capacity: ProviderCapacity;
  readonly frequencyLimit?: FrequencyLimit;
  readonly retry?: RetryPolicy;
  /** Recheck current consent and relevance inside the admission transaction. */
  readonly check: (
    tx: SqlExecutor,
    delivery: MessageDelivery,
    subjectId: string,
    signal: AbortSignal,
  ) => Promise<
    Exclude<EligibilityDecision, { action: "defer" }> | { action: "defer"; until: Date }
  >;
}

export interface CampaignMessagingClient
  extends
    CampaignClient,
    Pick<MessagingClient, "history" | "receipt" | "reconcile" | "getByReference"> {
  inTransaction(tx: SqlExecutor): CampaignMessagingClient;
}
export interface CampaignMessaging {
  forTenant(tenantId: string): CampaignMessagingClient;
  deliverNext(send: MessageSender): Promise<DeliveryStep>;
  /** Shared step budget across all concurrent lanes. */
  run(input: { send: MessageSender; limit: number; concurrency: number }): Promise<DeliveryStep[]>;
}

function scoped(ctx: Dispatch, tenantId: string, bound?: SqlExecutor): CampaignMessagingClient {
  const { db, messages, stop } = ctx;
  const atomic = <T>(work: (tx: SqlExecutor) => Promise<T>) => db.atomic(bound, work);
  const service = messages.forTenant(tenantId);
  return {
    ...client(db, tenantId, bound, stop),
    inTransaction(tx) {
      if (!tx) invalid("tx", "missing");
      return scoped(ctx, tenantId, tx);
    },
    history: (input) => atomic((tx) => service.inTransaction(tx).history(input)),
    getByReference: (input) => atomic((tx) => service.inTransaction(tx).getByReference(input)),
    async receipt(input) {
      const copy = structuredClone(input);
      return atomic(async (tx) => {
        const tenant = service.inTransaction(tx);
        const current = await tenant.getByReference(copy?.reference);
        // A reference could appear between this read and an independent
        // receipt write. Return unmatched so the host can retry the whole
        // operation, including the projection, after provider settlement.
        if (!current) return { status: "unmatched" as const };
        const row = await lock(tx, db, tenantId, current.subject);
        const result = await tenant.receipt(copy);
        const updated = await tenant.get({ id: current.id });
        if (!updated) conflict();
        await project(tx, ctx, row, updated);
        return result;
      });
    },
    async reconcile(input) {
      const copy = structuredClone(input);
      return atomic(async (tx) => {
        const tenant = service.inTransaction(tx);
        const current = await tenant.get({ id: copy?.id });
        if (!current) return { status: "unmatched" as const };
        const row = await lock(tx, db, tenantId, current.subject);
        const result = await tenant.reconcile(copy);
        const updated = await tenant.get({ id: current.id });
        if (!updated) conflict();
        await project(tx, ctx, row, updated);
        return result;
      });
    },
  };
}

/** The only worker for its Messaging schema. No second sender or retry queue. */
export function campaignMessaging(
  executor: TransactionalSqlExecutor,
  options: CampaignMessagingOptions,
): CampaignMessaging {
  checkObject(options, "options");
  const db = database(executor, options);
  const { check } = options;
  if (typeof check !== "function") invalid("check", "not_function");
  const messagingSchema = validateSchemaName(options.messagingSchema, defaultMessagingSchema);
  const settings: Omit<MessagingOptions, "store" | "canSend"> = {
    ...(db.clock ? { clock: db.clock } : {}),
    ...("frequencyLimit" in options ? { frequencyLimit: { ...options.frequencyLimit } } : {}),
    ...("retry" in options ? { retry: { ...options.retry } } : {}),
  };
  const messages = createMessaging({
    ...settings,
    store: postgresMessagingStore(executor, { schema: messagingSchema }),
  });
  const ctx: Dispatch = {
    db,
    messages,
    settings,
    messagingSchema,
    capacity: capacity(options.capacity),
    check,
    async stop(tx, row) {
      await messages.forTenant(row.tenantId).inTransaction(tx).cancel({ subject: row.revision });
    },
  };
  return {
    forTenant: (tenantId) => scoped(ctx, tenantId),
    deliverNext: (send) => dispatch(ctx, send),
    async run(input) {
      checkObject(input, "run");
      const { send, limit, concurrency } = input;
      checkCount(limit, "limit", 1);
      checkCount(concurrency, "concurrency", 1);
      if (limit > 10000 || concurrency > 100) invalid("run", "out_of_range");
      let remaining = limit;
      const results: DeliveryStep[] = [];
      async function lane() {
        try {
          while (remaining > 0) {
            remaining--;
            const step = await dispatch(ctx, send);
            results.push(step);
            if (step.status === "idle" || step.status === "retry" || step.status === "deferred")
              break;
          }
        } catch (error) {
          remaining = 0;
          throw error;
        }
      }
      const lanes = await Promise.allSettled(
        Array.from({ length: Math.min(limit, concurrency, ctx.capacity.maxConcurrent) }, lane),
      );
      for (const item of lanes) if (item.status === "rejected") throw item.reason;
      return results;
    },
  };
}
