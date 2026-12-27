import type { ConversationsClient } from "@makerkit/conversations";
import { assertId, decodeCursor, encodeCursor } from "@makerkit/stack-kit";
import {
  CommandConflict,
  invalidInput,
  notFound,
  rethrowConversationsError,
  deliveryConflict,
} from "./errors.ts";
import type {
  DeliveryReportResult,
  DeliveryStatus,
  InboxActor,
  InboxScope,
  Page,
  PageOptions,
  SharedInboxOptions,
  SharedInboxStoreTransaction,
} from "./index.ts";
import { assertActor, assertObject, assertRevision, fail, isUtcTime } from "./validation.ts";

/** A mailbox identifies the provider account (and chat, if IDs are only unique there). */
export type ProviderReference = { mailbox: string; providerId: string };
/** Redact sensitive content before submitting a provider error. */
export type ProviderError = { code: string; message?: string };
export type SentDelivery = { status: "sent"; reference: ProviderReference; error?: never };
export type SendOutcome =
  | SentDelivery
  | { status: "failed" | "unknown"; reference?: ProviderReference; error?: ProviderError };
export type ProviderReceipt = { reference: ProviderReference } & (
  | { status: "sent" | "delivered" | "read"; error?: never }
  | { status: "failed"; error?: ProviderError }
);
export type DeliveryRevision = { messageId: string; expectedRevision: number };
export type ManagedDelivery = InboxScope & {
  messageId: string;
  attempt: number;
  revision: number;
  status: DeliveryStatus | "sending" | "cancelled";
  reference: ProviderReference | null;
  error: ProviderError | null;
  receipt: ProviderReceipt | null;
  /** Strongest earlier receipt across attempts, in order of read, delivered, sent, failed. */
  priorReceiptStatus: ProviderReceipt["status"] | null;
  /** State permits an explicit retry. Authorization and the revision are still checked on write. */
  retryable: boolean;
  leaseExpiresAt: string | null;
};
export type DeliveryClaim = InboxScope & {
  status: "claimed";
  messageId: string;
  revision: number;
  token: string;
  expiresAt: string;
  idempotencyKey: string;
};
export type DeliveryClaimResult =
  | DeliveryClaim
  | { status: "in_flight" }
  | { status: "settled"; outcome: SendOutcome["status"] | "cancelled" }
  | { status: "stale" };

export type DeliveryIssue = "unknown" | "failed";
type DeliveryPosition = { conversationId: string; messageId: string };

export interface Deliveries {
  /** Latest managed attempts only. Unknown includes expired sends, failed includes failed receipts. */
  list(
    actor: Pick<InboxActor, "actorId">,
    input: PageOptions & { status: DeliveryIssue },
  ): Promise<Page<ManagedDelivery>>;
  get(actor: InboxActor, messageId: string): Promise<ManagedDelivery | null>;
  /** Pass the queued job key to fence out late jobs after an explicit retry. */
  claim(
    actor: InboxActor,
    input: { messageId: string; jobKey?: string },
  ): Promise<DeliveryClaimResult>;
  settle(
    actor: InboxActor,
    claim: DeliveryClaim,
    outcome: SendOutcome,
  ): Promise<DeliveryReportResult>;
  reconcile(
    actor: InboxActor,
    decision: DeliveryRevision & SendOutcome & { status: "sent" | "failed" },
  ): Promise<DeliveryReportResult>;
  retry(
    actor: InboxActor,
    input: DeliveryRevision,
  ): Promise<{ status: "queued" | "duplicate" | "stale" }>;
  receipt(
    actor: Pick<InboxActor, "actorId">,
    receipt: ProviderReceipt,
  ): Promise<DeliveryReportResult | { status: "unmatched" }>;
  recordSent(
    actor: InboxActor,
    input: { messageId: string; reference: ProviderReference },
  ): Promise<DeliveryReportResult>;
}

/** Private lease credentials stay in storage. Only claim returns the token. */
export type StoredDeliveryAttempt = Omit<ManagedDelivery, "retryable"> & {
  token: string | null;
  jobKey: string | null;
  initialRevision: number;
};

/**
 * Optional store capability. The service holds conversation and ticket locks for mutations.
 * Enforce unique tenant + mailbox + provider ID across all attempts, throwing CONFLICT on reuse.
 */
export interface DeliveryAttemptStore {
  now(): Promise<Date>;
  latest(scope: InboxScope, messageId: string): Promise<StoredDeliveryAttempt | null>;
  attempt(
    scope: InboxScope,
    messageId: string,
    attempt: number,
  ): Promise<StoredDeliveryAttempt | null>;
  /**
   * Return candidate pairs of conversationId and messageId (both strings) in ascending
   * order by those fields, strictly after the cursor. Include a failed attempt followed
   * only by cancelled retries. The service rechecks the latest state after authorization.
   */
  issues(
    tenantId: string,
    status: DeliveryIssue,
    now: Date,
    after: DeliveryPosition | null,
    limit: number,
  ): Promise<DeliveryPosition[]>;
  resolve(
    tenantId: string,
    reference: ProviderReference,
  ): Promise<{
    conversationId: string;
    messageId: string;
    attempt: number;
  } | null>;
  /** Exclude messages created by any inbox command from standalone outbound imports. */
  hasCommand(scope: InboxScope, messageId: string): Promise<boolean>;
  insert(attempt: StoredDeliveryAttempt): Promise<void>;
  update(attempt: StoredDeliveryAttempt): Promise<void>;
}

type Tx = SharedInboxStoreTransaction;
type Context = {
  joined: boolean;
  tenantId: string;
  options: SharedInboxOptions;
  conversationsClient: ConversationsClient;
  deliveryLeaseMs: number;
  commandTime(): Date | null;
  run<T>(mode: "read" | "command", work: (tx: Tx) => Promise<T>): Promise<T>;
  lockTicket(tx: Tx, conversationId: string): Promise<boolean>;
  mayAccess(
    tx: Tx,
    actor: InboxActor,
    operation: "deliver",
    method: keyof Deliveries,
  ): Promise<boolean>;
};

function copyReference(input: ProviderReference): ProviderReference {
  assertObject(input, "reference");
  const { mailbox, providerId } = input;
  assertId(mailbox, "reference.mailbox", fail);
  assertId(providerId, "reference.providerId", fail);
  return { mailbox, providerId };
}

function matches(a: ProviderReference | null, b: ProviderReference | null): boolean {
  return a?.mailbox === b?.mailbox && a?.providerId === b?.providerId;
}

function copyError(input: ProviderError): ProviderError {
  assertObject(input, "error");
  const { code, message } = input;
  assertId(code, "error.code", fail);
  if (message === undefined) return { code };
  if (typeof message !== "string") throw invalidInput("error.message", "invalid_text");
  // Keep the prefix on a Unicode boundary, even when a provider sends invalid UTF-16.
  const text = message
    .toWellFormed()
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, 1000)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
  return text ? { code, message: text } : { code };
}

export function copySent(input: SentDelivery): SentDelivery {
  assertObject(input, "delivery");
  if (input.status !== "sent" || input.error !== undefined)
    throw invalidInput("delivery", "invalid_sent");
  return { status: "sent", reference: copyReference(input.reference) };
}

function copyOutcome(input: SendOutcome): SendOutcome {
  assertObject(input, "outcome");
  if (input.status === "sent") return copySent(input);
  const { status, reference, error } = input;
  if (status !== "failed" && status !== "unknown") throw invalidInput("status", "unknown");
  return {
    status,
    ...(reference === undefined ? {} : { reference: copyReference(reference) }),
    ...(error === undefined ? {} : { error: copyError(error) }),
  };
}

function copyReceipt(input: ProviderReceipt): ProviderReceipt {
  assertObject(input, "receipt");
  const { status, error } = input;
  const reference = copyReference(input.reference);
  if (status === "failed")
    return error === undefined
      ? { status, reference }
      : { status, reference, error: copyError(error) };
  if (status !== "sent" && status !== "delivered" && status !== "read")
    throw invalidInput("status", "unknown");
  if (error !== undefined) throw invalidInput("error", "unexpected");
  return { status, reference };
}

function managed(tx: Tx): DeliveryAttemptStore {
  if (!tx.attempts) throw invalidInput("managedDeliveries", "disabled");
  return tx.attempts;
}

async function insertAttempt(
  tx: Tx,
  scope: InboxScope,
  messageId: string,
  attempt: number,
  revision: number,
  options: SharedInboxOptions,
  sent?: SentDelivery,
) {
  const jobKey = sent ? null : crypto.randomUUID();
  await managed(tx).insert({
    tenantId: scope.tenantId,
    conversationId: scope.conversationId,
    messageId,
    attempt,
    revision,
    initialRevision: revision,
    jobKey,
    token: null,
    leaseExpiresAt: null,
    status: sent ? "sent" : "queued",
    reference: sent?.reference ?? null,
    error: null,
    receipt: null,
    priorReceiptStatus: null,
  });
  if (jobKey) {
    await options.enqueueReply({
      tenantId: scope.tenantId,
      conversationId: scope.conversationId,
      messageId,
      jobKey,
      tx: tx.executor,
    });
  }
}

export async function startDelivery(
  tx: Tx,
  scope: InboxScope,
  messageId: string,
  options: SharedInboxOptions,
  sent?: SentDelivery,
) {
  if (tx.attempts || sent) {
    await insertAttempt(tx, scope, messageId, 1, 0, options, sent);
    return;
  }
  await tx.queueDelivery(scope, messageId);
  await options.enqueueReply({ ...scope, messageId, tx: tx.executor });
}

function sameOutcome(
  current: StoredDeliveryAttempt,
  outcome: SendOutcome,
  reference: ProviderReference | null = outcome.reference ?? null,
) {
  return (
    current.status === outcome.status &&
    matches(current.reference, reference) &&
    current.error?.code === outcome.error?.code &&
    (current.error ? copyError(current.error).message : undefined) === outcome.error?.message
  );
}

async function submit(
  store: DeliveryAttemptStore,
  current: StoredDeliveryAttempt,
  outcome: SendOutcome,
) {
  if (current.reference && outcome.reference && !matches(current.reference, outcome.reference)) {
    throw deliveryConflict();
  }
  await store.update({
    ...current,
    status: outcome.status,
    // A reconciliation supersedes the worker settlement, including its replay credential.
    token: current.status === "sending" ? current.token : null,
    error: outcome.error ?? null,
    reference: outcome.reference ?? current.reference,
    leaseExpiresAt: null,
    revision: current.revision + 1,
  });
}

// Positive delivery evidence beats delayed failure reports. A read can arrive first.
const precedence = { sent: 1, failed: 2, delivered: 3, read: 4 } as const;

export function createDeliveries(context: Context): Deliveries {
  const { tenantId, options, conversationsClient, deliveryLeaseMs } = context;

  async function authorized(tx: Tx, actor: InboxActor, method: keyof Deliveries) {
    return (
      (await context.lockTicket(tx, actor.conversationId)) &&
      (await context.mayAccess(tx, actor, "deliver", method))
    );
  }

  async function latest(
    store: DeliveryAttemptStore,
    scope: InboxScope,
    messageId: string,
    persistExpiry: boolean,
  ) {
    const current = await store.latest(scope, messageId);
    if (!current?.leaseExpiresAt) return current;
    const now = context.commandTime() ?? (await store.now());
    const expired = expire(current, now);
    if (persistExpiry && expired !== current) await store.update(expired);
    return expired;
  }

  function expire(current: StoredDeliveryAttempt, now: Date): StoredDeliveryAttempt {
    if (!current.leaseExpiresAt || now.toISOString() < current.leaseExpiresAt) return current;
    // A crash could have happened after submission. An expired send is never re-leased.
    return {
      ...current,
      status: "unknown",
      token: null,
      leaseExpiresAt: null,
      revision: current.revision + 1,
      error: { code: "LEASE_EXPIRED", message: "The worker lease expired." },
    };
  }

  async function change<T>(
    method: keyof Deliveries,
    actor: InboxActor,
    messageId: string,
    work: (tx: Tx, store: DeliveryAttemptStore, current: StoredDeliveryAttempt) => Promise<T>,
  ) {
    assertActor(actor);
    assertId(messageId, "messageId", fail);
    return context.run("command", async (tx) => {
      if (!(await authorized(tx, actor, method))) throw notFound();
      const store = managed(tx);
      const current = await latest(
        store,
        { tenantId, conversationId: actor.conversationId },
        messageId,
        true,
      );
      if (!current) throw notFound();
      return work(tx, store, current);
    });
  }

  function canRetry(current: StoredDeliveryAttempt) {
    const prior = current.priorReceiptStatus;
    if (prior !== null && prior !== "failed") return false;
    return (
      current.status === "failed" ||
      current.receipt?.status === "failed" ||
      (current.status === "cancelled" && prior === "failed")
    );
  }

  function publicAttempt(current: StoredDeliveryAttempt): ManagedDelivery {
    const { token: _token, jobKey: _jobKey, initialRevision: _initialRevision, ...view } = current;
    return { ...view, retryable: canRetry(current) };
  }

  return {
    async list(request, input) {
      assertObject(request, "actor");
      assertObject(input, "input");
      const { actorId } = request;
      assertId(actorId, "actorId", fail);
      const { status, limit = 25, cursor = null } = input;
      if (status !== "failed" && status !== "unknown") throw invalidInput("status", "unknown");
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw invalidInput("limit", "out_of_range");
      if (Object.keys(input).some((k) => !["status", "limit", "cursor"].includes(k)))
        throw invalidInput("input", "unknown_filter");
      let after: DeliveryPosition | null = null;
      if (cursor !== null) {
        const pos = decodeCursor(cursor);
        if (pos?.["tenantId"] !== tenantId || pos["status"] !== status)
          throw invalidInput("cursor", "malformed");
        const conversationId = pos["conversationId"];
        const messageId = pos["messageId"];
        assertId(conversationId, "cursor", fail);
        assertId(messageId, "cursor", fail);
        after = { conversationId, messageId };
      }
      return context.run("read", async (tx) => {
        const store = managed(tx);
        const now = context.commandTime() ?? (await store.now());
        const items: ManagedDelivery[] = [];
        // Only authorized rows may become cursor anchors. Do not leak hidden ticket IDs.
        const batchSize = 100;
        for (;;) {
          const rows = await store.issues(tenantId, status, now, after, batchSize);
          let deniedTicket: string | undefined;
          for (const row of rows) {
            const { conversationId, messageId } = row;
            after = { conversationId, messageId };
            if (conversationId === deniedTicket) continue;
            if (!(await context.mayAccess(tx, { actorId, conversationId }, "deliver", "list"))) {
              deniedTicket = conversationId;
              continue;
            }
            // A ticket can disappear while authorization is in progress, even if
            // a new ticket with the same conversation ID is already visible.
            const latest = await store.latest({ tenantId, conversationId }, messageId);
            if (!latest) continue;
            const current = publicAttempt(expire(latest, now));
            const matches =
              status === "unknown"
                ? current.status === "unknown"
                : current.status === "failed" ||
                  current.receipt?.status === "failed" ||
                  (current.status === "cancelled" && current.retryable);
            if (!matches) continue;
            if (items.length === limit) {
              const last = items[limit - 1]!;
              return {
                items,
                nextCursor: encodeCursor({
                  tenantId,
                  status,
                  conversationId: last.conversationId,
                  messageId: last.messageId,
                }),
              };
            }
            items.push(current);
          }
          if (rows.length < batchSize) return { items, nextCursor: null };
        }
      });
    },
    async get(request, messageId) {
      const actor = { ...request };
      assertActor(actor);
      assertId(messageId, "messageId", fail);
      return context.run("read", async (tx) => {
        if (!(await context.mayAccess(tx, actor, "deliver", "get"))) return null;
        const current = await latest(
          managed(tx),
          { tenantId, conversationId: actor.conversationId },
          messageId,
          false,
        );
        if (!current) return null;
        return publicAttempt(current);
      });
    },
    async claim(request, input) {
      if (context.joined) throw invalidInput("claim", "requires_root_client");
      assertObject(input, "claim");
      const { messageId, jobKey } = input;
      if ("jobKey" in input) assertId(jobKey, "jobKey", fail);
      return change<DeliveryClaimResult>(
        "claim",
        { ...request },
        messageId,
        async (_, store, current) => {
          if (jobKey !== undefined && current.jobKey !== jobKey) return { status: "stale" };
          if (current.status === "sending") return { status: "in_flight" };
          if (current.status !== "queued") return { status: "settled", outcome: current.status };
          if (!current.jobKey) throw deliveryConflict();

          const now = context.commandTime() ?? (await store.now());
          const expiry = new Date(now.getTime() + deliveryLeaseMs);
          if (expiry.getUTCFullYear() > 9999) throw invalidInput("clock", "expiry_out_of_range");
          const expiresAt = expiry.toISOString();
          const token = crypto.randomUUID();
          const revision = current.revision + 1;
          await store.update({
            ...current,
            status: "sending",
            token,
            revision,
            leaseExpiresAt: expiresAt,
          });
          return {
            status: "claimed",
            tenantId,
            conversationId: current.conversationId,
            messageId,
            revision,
            token,
            expiresAt,
            idempotencyKey: current.jobKey,
          };
        },
      );
    },
    async settle(request, input, result) {
      const actor = { ...request };
      assertObject(input, "claim");
      const claim = { ...input };
      if (claim.status !== "claimed") throw invalidInput("claim.status", "not_claimed");
      assertId(claim.tenantId, "claim.tenantId", fail);
      assertId(claim.conversationId, "claim.conversationId", fail);
      assertId(claim.token, "claim.token", fail);
      assertId(claim.idempotencyKey, "claim.idempotencyKey", fail);
      if (!isUtcTime(claim.expiresAt)) throw invalidInput("claim.expiresAt", "invalid_date");
      assertRevision(claim.revision, "claim.revision");
      const outcome = copyOutcome(result);
      try {
        return await change<DeliveryReportResult>(
          "settle",
          actor,
          claim.messageId,
          async (_, store, current) => {
            if (
              claim.tenantId !== tenantId ||
              claim.conversationId !== actor.conversationId ||
              claim.token !== current.token ||
              claim.idempotencyKey !== current.jobKey ||
              claim.revision !== current.initialRevision + 1
            )
              return { status: "stale" };
            if (current.status !== "sending") {
              return { status: sameOutcome(current, outcome) ? "duplicate" : "stale" };
            }
            if (current.leaseExpiresAt !== claim.expiresAt || current.revision !== claim.revision)
              return { status: "stale" };
            await submit(store, current, outcome);
            // A provider ID can be held by another transaction on a different ticket.
            // Roll the binding back if the uniqueness check outlived the lease.
            const now = context.commandTime() ?? (await store.now());
            if (now.toISOString() >= claim.expiresAt) throw new CommandConflict("stale");
            return { status: "recorded" };
          },
        );
      } catch (error) {
        if (error instanceof CommandConflict && error.status === "stale")
          return { status: "stale" };
        throw error;
      }
    },
    async reconcile(request, decision) {
      assertObject(decision, "decision");
      const { messageId, expectedRevision } = decision;
      assertRevision(expectedRevision, "expectedRevision");
      const outcome = copyOutcome(decision);
      if (outcome.status === "unknown") throw invalidInput("status", "unconfirmed");
      return change<DeliveryReportResult>(
        "reconcile",
        { ...request },
        messageId,
        async (_, store, current) => {
          if (
            current.revision === expectedRevision + 1 &&
            sameOutcome(current, outcome, outcome.reference ?? current.reference)
          )
            return { status: "duplicate" };
          if (current.revision !== expectedRevision || current.status !== "unknown")
            return { status: "stale" };
          await submit(store, current, outcome);
          return { status: "recorded" };
        },
      );
    },
    async retry(request, input) {
      assertObject(input, "retry");
      const { messageId, expectedRevision } = input;
      assertRevision(expectedRevision, "expectedRevision");
      return change<{ status: "stale" | "queued" | "duplicate" }>(
        "retry",
        { ...request },
        messageId,
        async (tx, store, current) => {
          if (current.initialRevision === expectedRevision + 1) return { status: "duplicate" };
          if (current.revision !== expectedRevision || !canRetry(current))
            return { status: "stale" };
          await insertAttempt(
            tx,
            current,
            messageId,
            current.attempt + 1,
            current.revision + 1,
            options,
          );
          return { status: "queued" };
        },
      );
    },
    async receipt(request, input) {
      assertObject(request, "actor");
      const { actorId } = request;
      assertId(actorId, "actorId", fail);
      const receipt = copyReceipt(input);
      return context.run<DeliveryReportResult | { status: "unmatched" }>("command", async (tx) => {
        const store = managed(tx);
        const target = await store.resolve(tenantId, receipt.reference);
        if (
          !target ||
          !(await authorized(tx, { actorId, conversationId: target.conversationId }, "receipt"))
        )
          return { status: "unmatched" };
        // Routing is an unlocked lookup. Recheck both binding and generation after the ticket lock.
        const scope = { tenantId, conversationId: target.conversationId };
        const latestAttempt = await store.latest(scope, target.messageId);
        if (!latestAttempt) return { status: "stale" };
        const earlier = latestAttempt.attempt !== target.attempt;
        const current = earlier
          ? await store.attempt(scope, target.messageId, target.attempt)
          : latestAttempt;
        if (!current || !matches(current.reference, receipt.reference)) return { status: "stale" };
        if (current.receipt?.status === receipt.status) return { status: "duplicate" };
        // A delayed "sent" can prove submission even after a delivery failure.
        // Preserve the stronger failure receipt and require the updated revision for a retry.
        const confirmsSubmission = receipt.status !== "failed" && current.status !== "sent";
        const previous = current.receipt;
        const regresses = previous && precedence[previous.status] > precedence[receipt.status];
        if (regresses && !confirmsSubmission) return { status: "stale" };
        await store.update({
          ...current,
          receipt: regresses ? previous : receipt,
          revision: current.revision + 1,
          ...(confirmsSubmission ? { status: "sent", error: null, token: null } : {}),
        });
        if (earlier && !regresses) {
          const cancel = latestAttempt.status === "queued" && receipt.status !== "failed";
          // Fence decisions made before the old receipt changed. Never touch a live
          // claim's revision or resurrect its job when an acceptance later fails.
          if (
            cancel ||
            latestAttempt.status === "cancelled" ||
            latestAttempt.status === "failed" ||
            latestAttempt.receipt?.status === "failed"
          ) {
            await store.update({
              ...latestAttempt,
              revision: latestAttempt.revision + 1,
              status: cancel ? "cancelled" : latestAttempt.status,
            });
          }
        }
        return { status: "recorded" };
      });
    },
    async recordSent(request, input) {
      const actor = { ...request };
      assertActor(actor);
      assertObject(input, "recordSent");
      const { messageId } = input;
      assertId(messageId, "messageId", fail);
      const reference = copyReference(input.reference);
      const scope = { tenantId, conversationId: actor.conversationId };
      return context.run<DeliveryReportResult>("command", async (tx) => {
        if (!(await authorized(tx, actor, "recordSent"))) throw notFound();
        const store = managed(tx);
        const message = await conversationsClient
          .inTransaction(tx.executor)
          .message(actor, messageId)
          .catch(rethrowConversationsError);
        if (message?.visibility !== "shared") throw notFound();
        // A replay identifies the original import even after managed retries.
        const existing = await store.attempt(scope, messageId, 1);
        if (existing?.jobKey) throw deliveryConflict();
        if ((await store.hasCommand(scope, messageId)) || (await tx.delivery(scope, messageId)))
          throw notFound();
        const attested = await options.isOutboundReply?.({
          ...scope,
          actorId: actor.actorId,
          authorId: message.authorId,
          messageId,
          tx: tx.executor,
        });
        if (attested !== true) throw notFound();
        if (existing) {
          if (matches(existing.reference, reference)) return { status: "duplicate" };
          throw deliveryConflict();
        }
        await startDelivery(tx, scope, messageId, options, {
          status: "sent",
          reference,
        });
        return { status: "recorded" };
      });
    },
  };
}
