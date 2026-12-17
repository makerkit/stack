import {
  assertId,
  decodeCursor,
  defaultRetryPolicy,
  encodeCursor,
  isPermanentFailure,
  isStackError,
  retryDelay,
  systemClock,
} from "@makerkit/stack-kit";
import type { Clock, JsonObject, RetryPolicy } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { IntegrationError, invalidId, invalidInput, notFound } from "./errors.ts";
import { signWebhook, verifyWebhook } from "./webhook.ts";
import type { WebhookSecret } from "./webhook.ts";

export type { IntegrationErrorCode } from "./errors.ts";
export { IntegrationError, isIntegrationError } from "./errors.ts";
export type {
  WebhookRejection,
  WebhookSecret,
  WebhookSignatureInput,
  WebhookVerificationInput,
  WebhookVerificationOptions,
} from "./webhook.ts";
export { generateWebhookSecret, signWebhook, verifyWebhook } from "./webhook.ts";

/**
 * Event data. Object properties that are `undefined` are dropped, as `JSON.stringify` drops
 * them, so optional properties are allowed; `undefined` inside an array is refused.
 */
export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [name: string]: Json | undefined };

/** A subscription as operators see it. The signing key reference is never returned. */
export interface Subscription {
  readonly id: string;
  readonly endpoint: string;
  readonly eventTypes: string[];
  /** `false` while paused or after the endpoint answered 410 Gone. */
  readonly enabled: boolean;
  /** When a 410 Gone response disabled the subscription; cleared when it is re-enabled. */
  readonly disabledAt: string | null;
}

/** Input of {@link IntegrationClient.createSubscription}. */
export interface SubscriptionInput {
  readonly id: string;
  /** An `https:` URL without credentials, query or fragment. */
  readonly endpoint: string;
  readonly eventTypes: readonly string[];
  /** The vault reference passed to {@link WebhookHost.resolveKey} when signing. */
  readonly keyId: string;
}

/** Changes accepted by {@link IntegrationClient.updateSubscription}. */
export interface SubscriptionUpdate {
  readonly endpoint?: string;
  readonly eventTypes?: readonly string[];
  /** Rotates the signing key for subsequent claims, including retries. */
  readonly keyId?: string;
  /** `false` pauses; `true` resumes and clears `disabledAt`. */
  readonly enabled?: boolean;
}

export type DeliveryStatus = "pending" | "sending" | "delivered" | "failed";

/** Why the last attempt failed; never provider text. */
export type DeliveryFailure =
  | "deadline"
  | "canceled"
  | "key_lookup"
  | "transport"
  | "http"
  | "gone"
  | "permanent"
  | "lease_expired";

/** One event's delivery to one subscription. Times are ISO 8601 UTC strings. */
export interface Delivery {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly subscriptionId: string;
  readonly status: DeliveryStatus;
  /** Attempts in the current budget; replay resets it. */
  readonly attempts: number;
  readonly totalAttempts: number;
  readonly lastStatus: number | null;
  readonly lastFailure: DeliveryFailure | null;
  readonly createdAt: string;
  /** The time gate of a pending or sending delivery; `null` once settled. */
  readonly nextAttemptAt: string | null;
}

/** An event to publish to the tenant's subscriptions. */
export interface IntegrationEvent {
  /** Stable ID: republishing identical content has no further effect. */
  readonly id: string;
  readonly type: string;
  readonly data: Json;
}

/** The signed JSON body of every delivery. */
export interface WebhookEnvelope {
  readonly version: 1;
  /** Equals the `webhook-id` header. */
  readonly deliveryId: string;
  readonly eventId: string;
  readonly type: string;
  readonly data: Json;
}

/** An inbound request to {@link IntegrationClient.receiveWebhook}. */
export interface InboundWebhook {
  /** Which sender this is, from trusted host configuration. */
  readonly source: string;
  /** The sender's secret, from trusted host configuration. */
  readonly secret: WebhookSecret;
  /** The `webhook-id` header. */
  readonly id: string;
  /** The `webhook-timestamp` header. */
  readonly timestamp: string;
  /** The `webhook-signature` header. */
  readonly signature: string;
  /** The raw request body, at most 1 MiB. */
  readonly body: Uint8Array;
}

/** The outcome of {@link IntegrationClient.receiveWebhook}. */
export interface WebhookReceipt {
  /** `duplicate` when the same ID and bytes were received before. */
  readonly status: "new" | "duplicate";
  readonly envelope: WebhookEnvelope;
}

/** An outbound request built by the worker. */
export interface WebhookRequest {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

/**
 * Host callbacks for the delivery worker. Either may throw `PermanentFailure` from
 * `@makerkit/stack-kit` to fail the delivery without retrying.
 */
export interface WebhookHost {
  /** Returns the subscription's signing secret from the vault. */
  resolveKey(tenantId: string, keyId: string, signal: AbortSignal): Promise<WebhookSecret>;
  /** Sends the request and returns the HTTP status. */
  send(request: WebhookRequest): Promise<number>;
}

/** The outcome of one {@link IntegrationClient.deliverNext} step. */
export type DeliveryStep =
  | { readonly status: "idle" }
  | {
      readonly status: "done" | "retry" | "failed" | "lease_lost";
      readonly deliveryId: string;
    };

/** The outcome of {@link IntegrationClient.replay}. */
export interface ReplayResult {
  /**
   * `already_queued` when the delivery is still pending or sending. A sending delivery keeps
   * the request: if the attempt in flight fails, or its final lease expires, the delivery is
   * requeued with a fresh attempt budget; if it succeeds, that send satisfies the replay.
   */
  readonly status: "queued" | "already_queued";
}

/** A page of delivery history, newest first. */
export interface DeliveryPage {
  readonly items: Delivery[];
  readonly nextCursor: string | null;
}

/** A position in delivery history, stored in opaque cursors. */
export interface DeliveryPosition {
  /** `created` with microsecond precision. */
  readonly at: string;
  readonly id: string;
}

/** A delivery leased by a worker. */
export interface DeliveryClaim {
  readonly id: string;
  readonly lease: string;
  readonly attempts: number;
  readonly endpoint: string;
  readonly keyId: string;
  readonly subscriptionId: string;
  readonly body: string;
}

/** How a worker settles its claim. */
export interface DeliverySettlement {
  readonly status: "pending" | "delivered" | "failed";
  readonly httpStatus: number | null;
  readonly failure: DeliveryFailure | null;
  readonly delayMs: number;
  /** Disable the subscription, because the endpoint answered 410 Gone. */
  readonly disableSubscription: boolean;
}

/** A serialized event ready for storage. */
export interface StoredEvent {
  readonly id: string;
  readonly type: string;
  /** Compact JSON of `data`. */
  readonly payload: string;
  /** Envelope text before and after the database-generated delivery ID. */
  readonly bodyPrefix: string;
  readonly bodySuffix: string;
}

/**
 * Storage port behind {@link createIntegrations}; `postgresIntegrationStore` implements it.
 * Methods take the tenant explicitly and `now` as the injected clock's instant, or `null`
 * for the database clock. Inputs are already validated.
 */
export interface IntegrationStore {
  /** True inside a host transaction. Workers may only send committed publications. */
  readonly bound?: boolean;
  receive(
    tenantId: string,
    receipt: { source: string; id: string; digest: Uint8Array },
  ): Promise<"new" | "duplicate" | "conflict">;
  dueTenants(limit: number, now: Date | null): Promise<string[]>;
  createSubscription(
    tenantId: string,
    input: Omit<SubscriptionInput, "eventTypes"> & { eventTypes: string[] },
  ): Promise<Subscription | null>;
  updateSubscription(
    tenantId: string,
    id: string,
    update: Omit<SubscriptionUpdate, "eventTypes"> & { eventTypes?: string[] },
  ): Promise<Subscription | null>;
  deleteSubscription(tenantId: string, id: string): Promise<boolean>;
  listSubscriptions(tenantId: string): Promise<Subscription[]>;
  /** Returns `null` when the ID is bound to different content. */
  enqueue(
    tenantId: string,
    event: StoredEvent,
    now: Date | null,
  ): Promise<{ deliveries: number } | null>;
  listDeliveries(
    tenantId: string,
    page: { limit: number; after: DeliveryPosition | null; status: DeliveryStatus | null },
  ): Promise<(Delivery & { position: DeliveryPosition })[]>;
  getDelivery(tenantId: string, id: string): Promise<Delivery | null>;
  replay(tenantId: string, id: string, now: Date | null): Promise<ReplayResult | null>;
  /**
   * Fails final attempts whose lease expired, in a bounded batch. One with a pending replay
   * request is requeued with a fresh attempt budget instead.
   */
  reapExpiredFinalAttempts(tenantId: string, now: Date | null): Promise<void>;
  claim(
    tenantId: string,
    options: { now: Date | null; leaseMs: number; maxAttempts: number },
  ): Promise<DeliveryClaim | null>;
  /** Recheck ownership and expiry before dispatch, after any claim and key lookup delays. */
  isClaimLive?(tenantId: string, claim: DeliveryClaim, clock?: Clock): Promise<boolean>;
  /**
   * Records the outcome while `claim.lease` still holds the delivery. `deliveryStatus` is the
   * stored result, which is `pending` when a replay requested during the attempt requeued it.
   */
  settle(
    tenantId: string,
    claim: DeliveryClaim,
    settlement: DeliverySettlement,
    now: Date | null,
    /** Refresh the injected time if settlement waits for a lock. */
    clock?: Clock,
  ): Promise<
    { status: "settled"; deliveryStatus: DeliverySettlement["status"] } | { status: "lease_lost" }
  >;
  /** Returns the same store bound to a host transaction. */
  inTransaction(tx: SqlExecutor): IntegrationStore;
}

/** Options for {@link createIntegrations}. */
export interface IntegrationsOptions {
  readonly store: IntegrationStore;
  /** Defaults to the database clock for stored times and the host clock for signatures. */
  readonly clock?: Clock;
  /** Delivery retry schedule. At most 2,147,483,647 attempts. Defaults to `defaultRetryPolicy`. */
  readonly retry?: RetryPolicy;
}

/** Tenant-scoped operations returned by {@link IntegrationService.forTenant}. */
export interface IntegrationClient {
  /** Throws `SUBSCRIPTION_CONFLICT` when the ID exists. */
  createSubscription(input: SubscriptionInput): Promise<Subscription>;
  /** Throws `NOT_FOUND`. */
  updateSubscription(id: string, update: SubscriptionUpdate): Promise<Subscription>;
  /** Deletes the subscription with its deliveries. Throws `NOT_FOUND`. */
  deleteSubscription(id: string): Promise<{ status: "deleted" }>;
  listSubscriptions(): Promise<Subscription[]>;
  /** Publishes an event to the enabled subscriptions whose types match. */
  enqueue(event: IntegrationEvent): Promise<{ deliveries: number }>;
  listDeliveries(page?: {
    limit?: number;
    cursor?: string | null;
    status?: DeliveryStatus | null;
  }): Promise<DeliveryPage>;
  /** Returns `null` for an unknown delivery or another tenant's. */
  getDelivery(id: string): Promise<Delivery | null>;
  /**
   * Requeues a delivered or failed delivery with its ID and body. A sending delivery is
   * resent after its attempt in flight unless that attempt succeeds. Throws `NOT_FOUND`.
   */
  replay(id: string): Promise<ReplayResult>;
  /** Claims, signs and sends one due delivery. */
  deliverNext(host: WebhookHost, signal?: AbortSignal): Promise<DeliveryStep>;
  /** Verifies an inbound webhook and records its receipt once. */
  receiveWebhook(input: InboundWebhook): Promise<WebhookReceipt>;
  /** Join the host's transaction. Run delivery on the root client after commit. */
  inTransaction(tx: SqlExecutor): Omit<IntegrationClient, "deliverNext">;
}

/** The service returned by {@link createIntegrations}. */
export interface IntegrationService {
  forTenant(tenantId: string): IntegrationClient;
  /** Tenants with due deliveries, earliest first. */
  dueTenants(limit?: number): Promise<string[]>;
}

const MAX_BODY_BYTES = 1_048_576;
const MAX_PAYLOAD_BYTES = 262_144;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const MAX_EVENT_TYPES = 100;
const DELIVERY_TIMEOUT_MS = 15_000;
// Longer than the delivery timeout, so a live worker settles before another can reclaim.
const LEASE_MS = 60_000;
// The database completes each delivery body by inserting its generated UUID between these parts.
const BODY_PREFIX = '{"version":1,"deliveryId":"';
const UUID_TEXT_BYTES = 36;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITION_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const deliveryStatuses: readonly DeliveryStatus[] = ["pending", "sending", "delivered", "failed"];
const encoder = new TextEncoder();

/** PostgreSQL text and jsonb reject NUL characters and lone surrogates. */
function isStorableText(value: string): boolean {
  return value.isWellFormed() && !value.includes("\0");
}

function assertEndpoint(endpoint: unknown): asserts endpoint is string {
  if (typeof endpoint !== "string") throw invalidInput("endpoint", "not_string");
  if (!isStorableText(endpoint) || endpoint.length > 2048) {
    throw invalidInput("endpoint", "malformed");
  }
  const url = URL.parse(endpoint);
  if (!url) throw invalidInput("endpoint", "malformed");
  if (url.protocol !== "https:") throw invalidInput("endpoint", "not_https");
  if (url.username || url.password || url.hash || url.search) {
    throw invalidInput("endpoint", "credentials_query_or_fragment");
  }
}

function eventTypesOf(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidInput("eventTypes", "not_array");
  if (value.length === 0) throw invalidInput("eventTypes", "empty");
  if (value.length > MAX_EVENT_TYPES) throw invalidInput("eventTypes", "too_many");
  for (let index = 0; index < value.length; index++) {
    assertId(value[index], `eventTypes[${index}]`, invalidId);
  }
  return [...new Set(value as string[])].sort();
}

/**
 * Serializes event data like `JSON.stringify`, which drops `undefined` object properties,
 * but refuses values that would not round-trip through jsonb: `undefined` in arrays (which
 * `JSON.stringify` writes as `null`), functions, symbols, non-finite numbers, bigints and
 * text PostgreSQL cannot store.
 */
function serializeEventData(data: unknown): string {
  let refusal: string | null = null;
  let text: string | undefined;
  try {
    text = JSON.stringify(data, function (this: unknown, name, value: unknown) {
      if (refusal) return undefined;
      if (!isStorableText(name)) refusal = "unstorable_key";
      else if (value === undefined && Array.isArray(this)) refusal = "undefined_in_array";
      else if (typeof value === "string" && !isStorableText(value)) refusal = "unstorable_text";
      else if (typeof value === "number" && !Number.isFinite(value)) refusal = "non_finite_number";
      else if (typeof value === "function" || typeof value === "symbol") refusal = "not_json";
      else if (typeof value === "bigint") refusal = "not_json";
      return value;
    });
  } catch {
    // Circular references and BigInts throw before JSON.stringify can return.
    throw invalidInput("data", "not_json");
  }
  if (refusal) throw invalidInput("data", refusal);
  // A top-level undefined, function or symbol serializes to nothing.
  if (text === undefined) throw invalidInput("data", "not_json");
  return text;
}

function parseEnvelope(body: Uint8Array): WebhookEnvelope {
  let envelope: Partial<WebhookEnvelope> | null;
  try {
    envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw invalidInput("body", "not_json");
  }
  if (typeof envelope !== "object" || envelope === null || envelope.version !== 1) {
    throw invalidInput("body", "unsupported_envelope");
  }
  if (!Object.hasOwn(envelope, "data")) throw invalidInput("body.data", "missing");
  assertId(envelope.deliveryId, "body.deliveryId", invalidId);
  assertId(envelope.eventId, "body.eventId", invalidId);
  assertId(envelope.type, "body.type", invalidId);
  return envelope as WebhookEnvelope;
}

function isPosition(value: JsonObject): value is JsonObject & DeliveryPosition {
  const { at, id } = value;
  if (typeof at !== "string" || !POSITION_AT.test(at) || typeof id !== "string") return false;
  // PostgreSQL has no year 0, and rejects dates that do not survive a round trip, such as
  // February 30.
  if (at.startsWith("0000")) return false;
  const milliseconds = `${at.slice(0, 23)}Z`;
  const date = new Date(milliseconds);
  return !Number.isNaN(date.getTime()) && date.toISOString() === milliseconds && UUID.test(id);
}

function parsePage(page: {
  limit?: number;
  cursor?: string | null;
  status?: DeliveryStatus | null;
}): { limit: number; after: DeliveryPosition | null; status: DeliveryStatus | null } {
  if (typeof page !== "object" || page === null || Array.isArray(page)) {
    throw invalidInput("page", "not_object");
  }
  const { limit = DEFAULT_PAGE_SIZE, cursor = null, status = null } = page;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw invalidInput("limit", "out_of_range");
  }
  if (status !== null && !deliveryStatuses.includes(status)) {
    throw invalidInput("status", "unknown");
  }
  if (cursor === null) return { limit, after: null, status };
  const position = decodeCursor(cursor, isPosition);
  if (!position) throw invalidInput("cursor", "malformed");
  return { limit, after: { at: position.at, id: position.id }, status };
}

function assertRetryPolicy(policy: RetryPolicy): void {
  try {
    retryDelay(policy, 1);
  } catch (error) {
    if (!isStackError(error, "INVALID_INPUT")) throw error;
    const path = typeof error.details["path"] === "string" ? error.details["path"] : "retry";
    const reason =
      typeof error.details["reason"] === "string" ? error.details["reason"] : "invalid";
    throw invalidInput(path, reason);
  }
  if (policy.maxAttempts > 2_147_483_647) throw invalidInput("retry.maxAttempts", "out_of_range");
}

interface AttemptResult {
  readonly httpStatus: number | null;
  readonly failure: DeliveryFailure | null;
}

/**
 * Resolves the key, signs and sends one claimed delivery. A lost lease returns null.
 * Store errors propagate separately from transport failures.
 */
async function attemptDelivery(
  tenantId: string,
  host: WebhookHost,
  claim: DeliveryClaim,
  store: IntegrationStore,
  clock: Clock | undefined,
  callerSignal: AbortSignal | undefined,
): Promise<AttemptResult | null> {
  let checkingLease = false;
  let httpStatus: number | null = null;
  let failure: DeliveryFailure | null = "key_lookup";
  const deadline = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  // Host callbacks may ignore the signal, so race them against it.
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const secret = await Promise.race([
      host.resolveKey(tenantId, claim.keyId, signal),
      aborted.promise,
    ]);
    const timestamp = String(Math.floor((clock ?? systemClock).now().getTime() / 1000));
    const signature = await signWebhook(secret, { id: claim.id, timestamp, body: claim.body });
    signal.throwIfAborted();

    if (store.isClaimLive) {
      checkingLease = true;
      const live = await Promise.race([store.isClaimLive(tenantId, claim, clock), aborted.promise]);
      if (!live) return null;
      checkingLease = false;
      signal.throwIfAborted();
    }

    failure = "transport";
    const response = host.send({
      endpoint: claim.endpoint,
      body: claim.body,
      signal,
      headers: {
        "content-type": "application/json",
        "webhook-id": claim.id,
        "webhook-timestamp": timestamp,
        "webhook-signature": signature,
        "webhook-key-id": claim.keyId,
      },
    });
    const status = await Promise.race([response, aborted.promise]);
    // A status outside the HTTP range is treated as a transport failure.
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      httpStatus = status;
      if (status >= 200 && status < 300) failure = null;
      else if (status === 410) failure = "gone";
      else failure = "http";
    }
  } catch (error) {
    if (signal.aborted) failure = callerSignal?.aborted ? "canceled" : "deadline";
    else if (checkingLease) throw error;
    else if (isPermanentFailure(error)) failure = "permanent";
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  return { httpStatus, failure };
}

function settlementFor(policy: RetryPolicy, attempts: number, result: AttemptResult) {
  const { httpStatus, failure } = result;
  const base = { httpStatus, failure, delayMs: 0, disableSubscription: false };
  if (failure === null) return { ...base, status: "delivered" } as const;
  // 410 Gone: the receiver asks the sender to stop, so retrying is pointless.
  if (failure === "gone") return { ...base, status: "failed", disableSubscription: true } as const;
  const delay = failure === "permanent" ? null : retryDelay(policy, attempts);
  if (delay === null) return { ...base, status: "failed" } as const;
  return { ...base, status: "pending", delayMs: delay } as const;
}

const stepStatus = { delivered: "done", pending: "retry", failed: "failed" } as const;

interface ServiceContext {
  readonly clock: Clock | undefined;
  readonly retry: RetryPolicy;
}

function now(context: ServiceContext): Date | null {
  return context.clock ? context.clock.now() : null;
}

function tenantClient(
  store: IntegrationStore,
  tenantId: string,
  context: ServiceContext,
  bound = store.bound ?? false,
): IntegrationClient {
  return {
    async createSubscription(input) {
      assertId(input?.id, "id", invalidId);
      assertId(input.keyId, "keyId", invalidId);
      assertEndpoint(input.endpoint);
      const subscription = {
        id: input.id,
        endpoint: input.endpoint,
        eventTypes: eventTypesOf(input.eventTypes),
        keyId: input.keyId,
      };
      const created = await store.createSubscription(tenantId, subscription);
      if (!created) {
        throw new IntegrationError("SUBSCRIPTION_CONFLICT", "The subscription already exists.");
      }
      return created;
    },

    async updateSubscription(id, update) {
      assertId(id, "id", invalidId);
      if (typeof update !== "object" || update === null) {
        throw invalidInput("update", "not_object");
      }
      const { endpoint, eventTypes, keyId, enabled } = update;
      if (endpoint !== undefined) assertEndpoint(endpoint);
      if (keyId !== undefined) assertId(keyId, "keyId", invalidId);
      if (enabled !== undefined && typeof enabled !== "boolean") {
        throw invalidInput("enabled", "not_boolean");
      }
      const updated = await store.updateSubscription(tenantId, id, {
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(eventTypes === undefined ? {} : { eventTypes: eventTypesOf(eventTypes) }),
        ...(keyId === undefined ? {} : { keyId }),
        ...(enabled === undefined ? {} : { enabled }),
      });
      if (!updated) throw notFound("subscription");
      return updated;
    },

    async deleteSubscription(id) {
      assertId(id, "id", invalidId);
      if (!(await store.deleteSubscription(tenantId, id))) throw notFound("subscription");
      return { status: "deleted" };
    },

    listSubscriptions() {
      return store.listSubscriptions(tenantId);
    },

    async enqueue(event) {
      assertId(event?.id, "id", invalidId);
      assertId(event.type, "type", invalidId);
      const payload = serializeEventData(event.data);
      if (encoder.encode(payload).length > MAX_PAYLOAD_BYTES) {
        throw invalidInput("data", "too_large");
      }
      const bodySuffix = `","eventId":${JSON.stringify(event.id)},"type":${JSON.stringify(event.type)},"data":${payload}}`;
      // Every generated UUID is 36 ASCII bytes. Measure the body every delivery will carry.
      if (encoder.encode(BODY_PREFIX + bodySuffix).length + UUID_TEXT_BYTES > MAX_BODY_BYTES) {
        throw invalidInput("data", "too_large");
      }
      const stored = {
        id: event.id,
        type: event.type,
        payload,
        bodyPrefix: BODY_PREFIX,
        bodySuffix,
      };
      const result = await store.enqueue(tenantId, stored, now(context));
      if (!result) {
        throw new IntegrationError(
          "EVENT_CONFLICT",
          "The event ID is already bound to different content.",
        );
      }
      return result;
    },

    async listDeliveries(page = {}) {
      const { limit, after, status } = parsePage(page);
      // Fetch one extra row to learn whether another page follows.
      const rows = await store.listDeliveries(tenantId, { limit: limit + 1, after, status });
      const last = rows.length > limit ? rows[limit - 1] : undefined;
      return {
        items: rows.slice(0, limit).map(({ position: _, ...delivery }) => delivery),
        nextCursor: last ? encodeCursor({ at: last.position.at, id: last.position.id }) : null,
      };
    },

    async getDelivery(id) {
      assertId(id, "id", invalidId);
      return UUID.test(id) ? await store.getDelivery(tenantId, id) : null;
    },

    async replay(id) {
      assertId(id, "id", invalidId);
      const result = UUID.test(id) ? await store.replay(tenantId, id, now(context)) : null;
      if (!result) throw notFound("delivery");
      return result;
    },

    async deliverNext(host, signal) {
      if (bound) {
        throw new IntegrationError("ROOT_STORE_REQUIRED", "Run the delivery worker after commit.");
      }
      signal?.throwIfAborted();
      // A worker that stopped during its final attempt leaves the delivery leased. Fail it once
      // that lease runs out, since no attempts remain to retry it.
      await store.reapExpiredFinalAttempts(tenantId, now(context));
      const claim = await store.claim(tenantId, {
        now: now(context),
        leaseMs: LEASE_MS,
        maxAttempts: context.retry.maxAttempts,
      });
      if (!claim) return { status: "idle" };

      const result = await attemptDelivery(tenantId, host, claim, store, context.clock, signal);
      if (!result) return { status: "lease_lost", deliveryId: claim.id };
      const settlement = settlementFor(context.retry, claim.attempts, result);
      // Record the outcome only while this worker still holds the lease.
      const settled = await store.settle(tenantId, claim, settlement, now(context), context.clock);
      if (settled.status === "lease_lost") return { status: "lease_lost", deliveryId: claim.id };
      return { status: stepStatus[settled.deliveryStatus], deliveryId: claim.id };
    },

    async receiveWebhook(input) {
      if (typeof input !== "object" || input === null) throw invalidInput("input", "not_object");
      assertId(input.source, "source", invalidId);
      if (!(input.body instanceof Uint8Array)) throw invalidInput("body", "not_bytes");
      if (input.body.byteLength > MAX_BODY_BYTES) throw invalidInput("body", "too_large");
      // Take one immutable snapshot for authentication, parsing and the stored digest.
      const body = new Uint8Array(input.body);
      const { id, timestamp, signature } = input;
      await verifyWebhook(
        input.secret,
        { id, timestamp, signature, body },
        context.clock ? { now: context.clock.now() } : {},
      );
      const envelope = parseEnvelope(body);
      if (envelope.deliveryId !== id) throw invalidInput("body.deliveryId", "not_webhook_id");

      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
      const status = await store.receive(tenantId, { source: input.source, id, digest });
      if (status === "conflict") {
        throw new IntegrationError(
          "RECEIPT_CONFLICT",
          "The webhook ID was received before with different content.",
        );
      }
      return { status, envelope };
    },

    inTransaction(tx) {
      return tenantClient(store.inTransaction(tx), tenantId, context, true);
    },
  };
}

/**
 * Creates the integrations service over a store.
 *
 * @example
 * ```ts
 * const integrations = createIntegrations({ store: postgresIntegrationStore(executor) });
 * await integrations.forTenant(tenantId).enqueue({ id, type: "invoice.paid", data: { invoiceId } });
 * ```
 */
export function createIntegrations(options: IntegrationsOptions): IntegrationService {
  const { store, clock } = options;
  const { maxAttempts, initialDelayMs, maxDelayMs, multiplier } =
    options.retry ?? defaultRetryPolicy;
  const retry = { maxAttempts, initialDelayMs, maxDelayMs, multiplier };
  assertRetryPolicy(retry);
  const context: ServiceContext = { clock, retry };

  return {
    forTenant(tenantId) {
      assertId(tenantId, "tenantId", invalidId);
      return tenantClient(store, tenantId, context);
    },
    async dueTenants(limit = 100) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        throw invalidInput("limit", "out_of_range");
      }
      return store.dueTenants(limit, now(context));
    },
  };
}
