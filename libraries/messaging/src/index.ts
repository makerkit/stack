import { assertId, encodeCursor, PermanentFailure } from "@makerkit/stack-kit";
import type { Clock, JsonObject, RetryPolicy } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { deliver } from "./worker.ts";
import { invalidId, invalidInput, rootRequired } from "./errors.ts";
import {
  copyInput,
  copyReference,
  parseCancellation,
  parseList,
  parseRetry,
  parseLimit,
  singleRequest,
  batchRequest,
  copyReconciliation,
  copyReceipt,
  parseHistory,
  messageId,
} from "./validation.ts";
import type {
  ScheduleInput,
  ScheduleManyInput,
  ScheduleRequest,
  ScheduleResult,
  ScheduleManyResult,
  EligibilityCheck,
  EligibilityDecision,
  ReceiptInput,
  MessageReceipt,
  ReconcileInput,
  ReportResult,
  HistoryInput,
  HistoryPage,
  MessageEvent,
} from "./lifecycle.ts";
export type {
  ScheduleInput,
  ScheduleItem,
  ScheduleManyInput,
  ScheduleRequest,
  ScheduleResult,
  ScheduledMessage,
  ScheduleManyResult,
  EligibilityCheck,
  EligibilityDecision,
  ReceiptInput,
  ReceiptStatus,
  MessageReceipt,
  ReconcileInput,
  ReportResult,
  HistoryInput,
  HistoryPage,
  MessageEvent,
} from "./lifecycle.ts";

export type { MessagingErrorCode } from "./errors.ts";
export {
  MessageRejectedError,
  isMessageRejectedError,
  ChannelUnavailableError,
  isChannelUnavailableError,
  isMessageNotSentError,
  isMessagingError,
  MessageNotSentError,
  MessagingError,
} from "./errors.ts";

/** Provider message IDs are unique only within their account or chat. */
export interface ProviderReference {
  readonly mailbox: string;
  readonly providerId: string;
}

/** A single destination or an ordered list of distinct fallback channels. */
export type MessageRoute =
  | { readonly channel: string; readonly channels?: never }
  | { readonly channels: readonly [string, ...string[]]; readonly channel?: never };

export interface FrequencyLimit {
  readonly maxMessages: number;
  readonly windowMs: number;
}

/** Schedule one delivery. Resolve personal contact details in the sender. */
export type MessageInput = MessageRoute & {
  readonly recipientId: string;
  /** Unique per tenant and recipient. Use a fresh key when the request changes. */
  readonly key: string;
  readonly subject: string;
  readonly topic: string;
  readonly payload: JsonObject;
  /** Omit to send immediately. An immediate retry of publish reuses the original time. */
  readonly sendAt?: Date | string;
  /** Exclusive deadline to begin submission. */
  readonly expiresAt?: Date | string;
};

export interface Publication {
  readonly status: "published" | "duplicate";
  readonly id: string;
}

export type MessageStatus =
  | "pending"
  | "sending"
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled"
  | "expired"
  | "checking"
  | "skipped";

/** Management view. Payloads are visible only to the eligibility check and sender. */
export interface MessageSummary {
  readonly id: string;
  readonly recipientId: string;
  /** Publication key for publish, schedule key for schedule. */
  readonly key: string;
  readonly subject: string;
  readonly topic: string;
  readonly channel: string;
  readonly channels: readonly string[];
  /** Initial scheduled time in UTC, unchanged by retries. */
  readonly sendAt: string;
  readonly expiresAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly scheduleKey: string | null;
  readonly version: number | null;
  readonly replacedById: string | null;
  readonly skipReason: string | null;
  readonly receipt: MessageReceipt | null;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly lastErrorCode: string | null;
  readonly reference: ProviderReference | null;
}

/** Omitted topics select all topics. An empty array is invalid. */
export interface MessageFilter {
  readonly subject: string;
  readonly recipientId?: string;
  readonly topics?: readonly [string, ...string[]];
}

/** Cancel by ID or by subject, never both. */
export type CancelMessagesInput =
  | {
      readonly id: string;
      readonly subject?: never;
      readonly recipientId?: never;
      readonly topics?: never;
    }
  | (MessageFilter & { readonly id?: never });

export type MessageListFilter = Omit<MessageFilter, "subject"> &
  (
    | { readonly subject: string; readonly status?: "failed" | "unknown" }
    | { readonly subject?: never; readonly status: "failed" | "unknown" }
  );
export type ListMessagesInput = MessageListFilter & {
  readonly limit?: number;
  readonly cursor?: string | null;
};

export interface MessagePage {
  readonly items: MessageSummary[];
  readonly nextCursor: string | null;
}

/** The upcoming attempt for an eligibility check, or the committed attempt for a sender. Pass the stable idempotency key to the provider. */
export interface MessageDelivery {
  readonly tenantId: string;
  readonly recipientId: string;
  readonly id: string;
  readonly topic: string;
  readonly subject: string;
  readonly channel: string;
  readonly payload: JsonObject;
  readonly attempt: number;
  /** Starts at one on each channel. */
  readonly channelAttempt: number;
  readonly scheduleKey: string | null;
  readonly version: number | null;
  readonly expiresAt: string | null;
  readonly idempotencyKey: string;
}

/** Resolve on acceptance. Only MessageNotSentError permits a retry. */
export type MessageSender = (
  delivery: MessageDelivery,
  signal: AbortSignal,
) => Promise<{ reference: ProviderReference }>;

/** Compose host and provider senders. Missing configuration fails closed. */
export function channelSender(senders: Readonly<Record<string, MessageSender>>): MessageSender {
  if (!senders || typeof senders !== "object" || Array.isArray(senders))
    throw invalidInput("senders", "not_object");
  const routes = new Map(Object.entries(senders));
  if (!routes.size) throw invalidInput("senders", "empty");
  for (const [channel, send] of routes) {
    assertId(channel, "channel", invalidId);
    if (typeof send !== "function") throw invalidInput("senders", "not_function");
  }
  return async (delivery, signal) => {
    const send = routes.get(delivery.channel);
    if (!send) throw new PermanentFailure();
    return send(delivery, signal);
  };
}

export type DeliveryStep =
  | { status: "idle" }
  | {
      status:
        | "done"
        | "fallback"
        | "retry"
        | "lease_lost"
        | "expired"
        | "skipped"
        | "deferred"
        | "cancelled";
      tenantId: string;
      messageId: string;
    }
  | { status: "failed"; tenantId: string; messageId: string; outcome: "failed" | "unknown" };

export interface MessagingClient {
  /** Atomically replace a named reminder using a strictly increasing version. */
  schedule(input: ScheduleInput): Promise<ScheduleResult>;
  /** Apply all specified keys together. Unmentioned keys are unchanged. */
  scheduleMany(input: ScheduleManyInput): Promise<ScheduleManyResult>;
  get(input: { id: string }): Promise<MessageSummary | null>;
  history(input: HistoryInput): Promise<HistoryPage>;
  receipt(input: ReceiptInput): Promise<ReportResult>;
  /** Resolve only unknown submissions using external evidence. Never requeues. */
  reconcile(input: ReconcileInput): Promise<ReportResult>;
  publish(input: MessageInput): Promise<Publication>;
  /** Cancels pending and checking deliveries, including scheduled retries. */
  cancel(input: CancelMessagesInput): Promise<{ cancelled: number }>;
  /** Newest scheduled time first. Unknown includes expired sends. Failed includes failed receipts. */
  list(input: ListMessagesInput): Promise<MessagePage>;
  getByReference(reference: ProviderReference): Promise<MessageSummary | null>;
  inTransaction(tx: SqlExecutor): MessagingClient;
}

export interface MessagingService {
  forTenant(tenantId: string): MessagingClient;
  /** Claims one due message or closes an expired attempt without resending. */
  deliverNext(send: MessageSender): Promise<DeliveryStep>;
}

/** A normalized publication. Null means the caller omitted sendAt. */
export type MessageRequest = Omit<MessageInput, "sendAt" | "expiresAt" | keyof MessageRoute> & {
  readonly channel: string;
  readonly channels: readonly string[];
  readonly sendAt: string | null;
  readonly expiresAt: string | null;
};

export interface MessagePosition {
  readonly sendAt: string;
  readonly id: string;
}

/** An expired sending lease is terminal. Only checking leases may be reacquired. */
export type MessageClaim =
  | { status: "claimed" | "checking"; delivery: MessageDelivery; remainingMs: number | null }
  | { status: "deadline"; tenantId: string; messageId: string }
  | { status: "expired"; tenantId: string; messageId: string }
  | { status: "idle" };

export type CheckResult =
  | { status: "sending"; remainingMs: number | null }
  | { status: "skipped" | "deferred" | "expired" | "lease_lost" };
export type SettlementResult = {
  status:
    | "settled"
    | "fallback"
    | "failed"
    | "lease_lost"
    | "reference_conflict"
    | "expired"
    | "cancelled";
};
export type MessageSettlement =
  | { state: "expired" }
  | { state: "fallback"; errorCode: "CHANNEL_UNAVAILABLE" }
  | { state: "sent"; reference: ProviderReference }
  | { state: "failed"; errorCode: "PERMANENT_FAILURE" | "MESSAGE_NOT_SENT" | `PROVIDER_${string}` }
  | {
      state: "unknown";
      errorCode: "TIMEOUT" | "SEND_FAILED" | "INVALID_REFERENCE" | "REFERENCE_CONFLICT";
    }
  | { state: "pending"; delayMs: number; errorCode: "MESSAGE_NOT_SENT" };

/**
 * Port for a durable store. Use database time unless a clock is supplied.
 * Claim commits before returning. When check is requested, claim must reserve
 * a checking lease without consuming an attempt. Only decide may promote that
 * lease to sending. Decide and settle must match the original live lease.
 */
export interface MessagingStore {
  readonly bound: boolean;
  schedule(tenantId: string, input: ScheduleRequest, clock?: Clock): Promise<ScheduleManyResult>;
  get(tenantId: string, id: string, clock?: Clock): Promise<MessageSummary | null>;
  history(
    tenantId: string,
    id: string,
    limit: number,
    after: string,
  ): Promise<(MessageEvent & { seq: string })[]>;
  receipt(tenantId: string, input: ReceiptInput, clock?: Clock): Promise<ReportResult>;
  reconcile(tenantId: string, input: ReconcileInput, clock?: Clock): Promise<ReportResult>;
  decide(
    token: string,
    decision: EligibilityDecision,
    clock?: Clock,
    limit?: FrequencyLimit,
  ): Promise<CheckResult>;
  publish(
    tenantId: string,
    input: MessageRequest,
    id: string,
    now: Date | null,
  ): Promise<Publication>;
  cancel(
    tenantId: string,
    input: CancelMessagesInput,
    clock?: Clock,
  ): Promise<{ cancelled: number }>;
  list(
    tenantId: string,
    filter: MessageListFilter,
    limit: number,
    after: MessagePosition | null,
    clock?: Clock,
  ): Promise<MessageSummary[]>;
  getByReference(tenantId: string, reference: ProviderReference): Promise<MessageSummary | null>;
  inTransaction(tx: SqlExecutor): MessagingStore;
  claim(
    token: string,
    now: Date | null,
    leaseMs: number,
    check?: boolean | "frequency",
  ): Promise<MessageClaim>;
  settle(token: string, settlement: MessageSettlement, clock?: Clock): Promise<SettlementResult>;
}

export interface MessagingOptions {
  readonly store: MessagingStore;
  /** Recheck consent and relevance before each attempt. This callback must never submit. */
  readonly canSend?: EligibilityCheck;
  /** Rolling limit per tenant and recipient across all channels. */
  readonly frequencyLimit?: FrequencyLimit;
  readonly clock?: Clock;
  /** Applies only to MessageNotSentError, defaulting to five total attempts. */
  readonly retry?: RetryPolicy;
}

function tenantClient(store: MessagingStore, tenantId: string, clock?: Clock): MessagingClient {
  return {
    async schedule(input) {
      const result = await store.schedule(tenantId, singleRequest(input), clock);
      return result.status === "stale" ? result : result.messages[0]!;
    },
    async scheduleMany(input) {
      return store.schedule(tenantId, batchRequest(input), clock);
    },
    async get(input) {
      return store.get(tenantId, messageId(input), clock);
    },
    async history(input) {
      const { id, limit, after } = parseHistory(input, tenantId);
      const rows = await store.history(tenantId, id, limit + 1, after);
      const nextCursor =
        rows.length > limit ? encodeCursor({ tenantId, id, seq: rows[limit - 1]!.seq }) : null;
      return { items: rows.slice(0, limit).map(({ seq: _, ...event }) => event), nextCursor };
    },
    async receipt(input) {
      return store.receipt(tenantId, copyReceipt(input), clock);
    },
    async reconcile(input) {
      return store.reconcile(tenantId, copyReconciliation(input), clock);
    },
    async publish(input) {
      return store.publish(tenantId, copyInput(input), crypto.randomUUID(), clock?.now() ?? null);
    },
    async cancel(input) {
      return store.cancel(tenantId, parseCancellation(input), clock);
    },
    async list(input) {
      const { filter, limit, after } = parseList(input, tenantId);
      const rows = await store.list(tenantId, filter, limit + 1, after, clock);
      const last = rows.length > limit ? rows[limit - 1] : undefined;
      return {
        items: rows.slice(0, limit),
        nextCursor: last
          ? encodeCursor({
              sendAt: last.sendAt,
              id: last.id,
              ...(filter.status ? { status: filter.status, tenantId } : {}),
            })
          : null,
      };
    },
    async getByReference(reference) {
      return store.getByReference(tenantId, copyReference(reference));
    },
    inTransaction(tx) {
      return tenantClient(store.inTransaction(tx), tenantId, clock);
    },
  };
}

/** Create tenant clients and a worker over the same durable message store. */
export function createMessaging(options: MessagingOptions): MessagingService {
  if (
    !options ||
    typeof options !== "object" ||
    Object.getOwnPropertyNames(options).some(
      (key) => !["store", "clock", "retry", "canSend", "frequencyLimit"].includes(key),
    )
  )
    throw invalidInput("options", "invalid_options");
  const { store, clock, canSend } = options;
  if ("canSend" in options && typeof canSend !== "function")
    throw invalidInput("canSend", "not_function");
  const limit = "frequencyLimit" in options ? parseLimit(options.frequencyLimit) : undefined;
  const retry = parseRetry(options.retry);
  return {
    forTenant(tenantId) {
      assertId(tenantId, "tenantId", invalidId);
      return tenantClient(store, tenantId, clock);
    },
    async deliverNext(send) {
      if (store.bound) throw rootRequired();
      if (typeof send !== "function") throw invalidInput("send", "not_function");
      return deliver(store, send, retry, clock, canSend, limit);
    },
  };
}
