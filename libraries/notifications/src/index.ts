import {
  assertId,
  decodeCursor,
  defaultRetryPolicy,
  encodeCursor,
  isPermanentFailure,
  isStackError,
  retryDelay,
  validateId,
} from "@makerkit/stack-kit";
import type { Clock, JsonObject, RetryPolicy } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { invalidId, invalidInput, NotificationsError } from "./errors.ts";

export type { NotificationsErrorCode } from "./errors.ts";
export { isNotificationsError, NotificationsError } from "./errors.ts";

/** The tenant and recipient a notification belongs to. */
export interface NotificationScope {
  readonly tenantId: string;
  readonly recipientId: string;
}

/** Whether a topic goes to the inbox and to email. */
export interface Preferences {
  readonly inbox: boolean;
  readonly email: boolean;
}

/** One event to deliver to one recipient. */
export interface NotificationInput {
  /** Recipient, taken from authenticated server context. */
  readonly recipientId: string;
  /** Idempotency key: republishing it with identical content returns the first publication. */
  readonly key: string;
  readonly topic: string;
  readonly title: string;
  readonly body: string;
  /** Channels used when the recipient has no preference for the topic. */
  readonly defaults: Preferences;
}

/** An inbox entry. Times are ISO 8601 UTC strings. */
export interface Notification {
  readonly id: string;
  readonly topic: string;
  readonly title: string;
  readonly body: string;
  readonly createdAt: string;
  readonly readAt: string | null;
}

/** The outcome of {@link NotificationsClient.publish}. */
export interface Publication {
  /** `duplicate` when the key was already published with identical content. */
  readonly status: "published" | "duplicate";
  readonly id: string;
  readonly inbox: boolean;
  readonly email: boolean;
}

/** Email state of one notification. */
export type DeliveryState = "suppressed" | "pending" | "sending" | "sent" | "failed";

/** What {@link NotificationsRecipient.deliveryStatus} reports. */
export interface DeliveryStatus {
  readonly status: DeliveryState;
  /** Send attempts started so far. */
  readonly attempts: number;
  /**
   * Sanitized code of the last failed attempt, such as `TIMEOUT`, `SEND_FAILED`,
   * `PERMANENT_FAILURE` or the `code` of a Stack error the sender threw. Never message text.
   */
  readonly lastErrorCode: string | null;
}

/** The outcome of {@link NotificationsRecipient.markRead}. */
export interface MarkReadResult {
  readonly status: "read" | "already_read";
}

/** A page of the inbox, newest first. */
export interface InboxPage {
  readonly items: Notification[];
  /** Pass back as `cursor` to load older entries; `null` on the last page. */
  readonly nextCursor: string | null;
}

/** What the email sender receives. */
export interface EmailDelivery {
  readonly scope: NotificationScope;
  readonly notification: Omit<Notification, "readAt">;
  /** Stable across retries; pass it to the provider's idempotency mechanism. */
  readonly idempotencyKey: string;
}

/**
 * Sends one email. Throw `PermanentFailure` from `@makerkit/stack-kit` for a failure that
 * retrying cannot fix, such as a rejected address; any other error is retried.
 */
export type EmailSender = (delivery: EmailDelivery, signal: AbortSignal) => Promise<void>;

/** The outcome of one {@link NotificationsService.deliverNext} step. */
export type DeliveryStep =
  | { readonly status: "idle" }
  | {
      readonly status: "done" | "retry" | "failed" | "lease_lost";
      readonly notificationId: string;
    };

/** A position in the inbox order, stored in opaque cursors. */
export interface InboxPosition {
  /** `created_at` with microsecond precision. */
  readonly at: string;
  readonly id: string;
}

/** A delivery claimed by a worker. */
export interface ClaimedDelivery extends EmailDelivery {
  /**
   * 1-based attempt number, counting earlier attempts whose lease expired. Unchanged from the
   * expired attempt when `finalLeaseExpired` is `true`, since no new attempt starts.
   */
  readonly attempt: number;
  /**
   * `true` when an earlier worker's lease expired during the last allowed attempt. The claim
   * does not count a new attempt, and the service fails the email without resending it.
   */
  readonly finalLeaseExpired: boolean;
}

/** How a worker settles its claim. */
export interface Settlement {
  readonly state: "pending" | "sent" | "failed";
  /** Delay before the next attempt when `state` is `pending`. */
  readonly delayMs: number;
  readonly errorCode: string | null;
}

/**
 * Storage port behind {@link createNotifications}. `now` is the injected clock's instant, or
 * `null` to use the database clock. `postgresNotificationsStore` implements it.
 */
export interface NotificationsStore {
  /** True inside a host transaction. A worker must only send committed publications. */
  readonly bound?: boolean;
  publish(
    scope: NotificationScope,
    input: Omit<NotificationInput, "recipientId">,
    id: string,
    now: Date | null,
  ): Promise<Publication>;
  inbox(
    scope: NotificationScope,
    page: { limit: number; after: InboxPosition | null },
  ): Promise<(Notification & { position: InboxPosition })[]>;
  unreadCount(scope: NotificationScope): Promise<number>;
  markRead(scope: NotificationScope, id: string, now: Date | null): Promise<MarkReadResult | null>;
  preferences(scope: NotificationScope, topic: string): Promise<Preferences | null>;
  setPreferences(scope: NotificationScope, topic: string, preferences: Preferences): Promise<void>;
  deliveryStatus(scope: NotificationScope, id: string): Promise<DeliveryStatus | null>;
  /**
   * Leases the next due email for `leaseMs`. An expired `sending` lease whose attempt count
   * reached `maxAttempts` is leased with `finalLeaseExpired` set and its count unchanged.
   */
  claim(
    token: string,
    now: Date | null,
    leaseMs: number,
    maxAttempts: number,
  ): Promise<ClaimedDelivery | null>;
  /** Settles a live claim. Use the injected clock to refresh `now` after a lock wait. */
  settle(
    token: string,
    settlement: Settlement,
    now: Date | null,
    clock?: Clock,
  ): Promise<{ status: "settled" | "lease_lost" }>;
  /** Returns the same store bound to a host transaction. */
  inTransaction(tx: SqlExecutor): NotificationsStore;
}

/** Options for {@link createNotifications}. */
export interface NotificationsOptions {
  readonly store: NotificationsStore;
  /** Defaults to the database clock. */
  readonly clock?: Clock;
  /** Email retry schedule. Up to 2,147,483,647 attempts. Defaults to 5 attempts, 30 s doubling. */
  readonly retry?: RetryPolicy;
}

/** Recipient-scoped inbox operations. */
export interface NotificationsRecipient {
  inbox(page?: { limit?: number; cursor?: string | null }): Promise<InboxPage>;
  unreadCount(): Promise<number>;
  /** Throws `NOT_FOUND` when the recipient has no such inbox notification. */
  markRead(id: string): Promise<MarkReadResult>;
  /** The recipient's override for a topic, or `null` when the publication defaults apply. */
  preferences(topic: string): Promise<Preferences | null>;
  setPreferences(topic: string, preferences: Preferences): Promise<void>;
  /** Throws `NOT_FOUND` when the recipient has no such notification. */
  deliveryStatus(id: string): Promise<DeliveryStatus>;
}

/** Tenant-scoped client returned by {@link NotificationsService.forTenant}. */
export interface NotificationsClient {
  /** Stores the inbox entry and the email intent together. */
  publish(input: NotificationInput): Promise<Publication>;
  forRecipient(recipientId: string): NotificationsRecipient;
  /** The same client, running every statement in the host's transaction. */
  inTransaction(tx: SqlExecutor): NotificationsClient;
}

/** The service returned by {@link createNotifications}. */
export interface NotificationsService {
  forTenant(tenantId: string): NotificationsClient;
  /** Claims and sends one due email. Run it on a schedule until it returns `idle`. */
  deliverNext(send: EmailSender): Promise<DeliveryStep>;
}

const MAX_TITLE_LENGTH = 300;
const MAX_BODY_LENGTH = 4_000;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const SEND_TIMEOUT_MS = 30_000;
// Longer than the send timeout, so a live worker settles before another can reclaim.
const LEASE_MS = 120_000;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const POSITION_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function assertText(value: unknown, maxLength: number, path: string): asserts value is string {
  if (typeof value !== "string") throw invalidInput(path, "not_string");
  if (!value.trim()) throw invalidInput(path, "empty");
  if (value.length > maxLength) throw invalidInput(path, "too_long");
  // PostgreSQL text rejects NUL and lone surrogates.
  if (!value.isWellFormed()) throw invalidInput(path, "malformed_unicode");
  if (value.includes("\0")) throw invalidInput(path, "nul_character");
}

function copyPreferences(value: unknown, path: string): Preferences {
  const preferences = value as Partial<Preferences> | null | undefined;
  if (typeof preferences?.inbox !== "boolean") throw invalidInput(`${path}.inbox`, "not_boolean");
  if (typeof preferences.email !== "boolean") throw invalidInput(`${path}.email`, "not_boolean");
  return { inbox: preferences.inbox, email: preferences.email };
}

function isPosition(value: JsonObject): value is JsonObject & InboxPosition {
  const { at, id } = value;
  if (typeof at !== "string" || !POSITION_AT.test(at)) return false;
  if (validateId(id) !== null) return false;
  // PostgreSQL has no year 0, and rejects dates that do not survive a round trip, such as
  // February 30.
  if (at.startsWith("0000")) return false;
  const milliseconds = `${at.slice(0, 23)}Z`;
  const date = new Date(milliseconds);
  return !Number.isNaN(date.getTime()) && date.toISOString() === milliseconds;
}

function parsePage(page: { limit?: number; cursor?: string | null }): {
  limit: number;
  after: InboxPosition | null;
} {
  const { limit = DEFAULT_PAGE_SIZE, cursor = null } = page;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw invalidInput("limit", "out_of_range");
  }
  if (cursor === null) return { limit, after: null };
  const position = decodeCursor(cursor, isPosition);
  if (!position) throw invalidInput("cursor", "malformed");
  return { limit, after: { at: position.at, id: position.id } };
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
  // The notification attempt counter is a PostgreSQL integer.
  if (policy.maxAttempts > 2_147_483_647) throw invalidInput("retry.maxAttempts", "out_of_range");
}

/**
 * A short, sanitized failure code for storage. Sender messages can hold addresses or
 * provider responses, so only the code of a Stack error is kept.
 */
function errorCode(error: unknown, timedOut: boolean): string {
  if (timedOut) return "TIMEOUT";
  if (isPermanentFailure(error)) return "PERMANENT_FAILURE";
  if (isStackError(error) && ERROR_CODE.test(error.code)) return error.code;
  return "SEND_FAILED";
}

/** Sends one email, treating a send that outlives its abort signal as failed. */
async function sendWithTimeout(send: EmailSender, delivery: EmailDelivery): Promise<void> {
  const signal = AbortSignal.timeout(SEND_TIMEOUT_MS);
  // A sender may ignore the signal, so race it against the timeout instead of trusting it to stop.
  const expired = Promise.withResolvers<never>();
  const onAbort = () => expired.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([send(delivery, signal), expired.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The worker step reported for each settled email state. */
const stepStatus = { sent: "done", pending: "retry", failed: "failed" } as const;

/** Sends one email and decides how to settle the attempt. */
async function attemptDelivery(
  send: EmailSender,
  delivery: EmailDelivery,
  policy: RetryPolicy,
  attempt: number,
): Promise<Settlement> {
  try {
    await sendWithTimeout(send, delivery);
    return { state: "sent", delayMs: 0, errorCode: null };
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    const code = errorCode(error, timedOut);
    const delay = isPermanentFailure(error) ? null : retryDelay(policy, attempt);
    return delay === null
      ? { state: "failed", delayMs: 0, errorCode: code }
      : { state: "pending", delayMs: delay, errorCode: code };
  }
}

function recipientClient(
  store: NotificationsStore,
  scope: NotificationScope,
  now: () => Date | null,
): NotificationsRecipient {
  return {
    async inbox(page = {}) {
      const { limit, after } = parsePage(page);
      // Fetch one extra row to learn whether another page follows.
      const rows = await store.inbox(scope, { limit: limit + 1, after });
      const last = rows.length > limit ? rows[limit - 1] : undefined;
      return {
        items: rows.slice(0, limit).map(({ id, topic, title, body, createdAt, readAt }) => ({
          id,
          topic,
          title,
          body,
          createdAt,
          readAt,
        })),
        nextCursor: last ? encodeCursor({ at: last.position.at, id: last.position.id }) : null,
      };
    },
    unreadCount() {
      return store.unreadCount(scope);
    },
    async markRead(id) {
      assertId(id, "id", invalidId);
      const result = await store.markRead(scope, id, now());
      if (!result) throw new NotificationsError("NOT_FOUND", "Notification not found.");
      return result;
    },
    async preferences(topic) {
      assertId(topic, "topic", invalidId);
      return store.preferences(scope, topic);
    },
    async setPreferences(topic, preferences) {
      assertId(topic, "topic", invalidId);
      await store.setPreferences(scope, topic, copyPreferences(preferences, "preferences"));
    },
    async deliveryStatus(id) {
      assertId(id, "id", invalidId);
      const status = await store.deliveryStatus(scope, id);
      if (!status) throw new NotificationsError("NOT_FOUND", "Notification not found.");
      return status;
    },
  };
}

function tenantClient(
  store: NotificationsStore,
  tenantId: string,
  now: () => Date | null,
): NotificationsClient {
  return {
    async publish(input) {
      assertId(input?.recipientId, "recipientId", invalidId);
      assertId(input.key, "key", invalidId);
      assertId(input.topic, "topic", invalidId);
      assertText(input.title, MAX_TITLE_LENGTH, "title");
      assertText(input.body, MAX_BODY_LENGTH, "body");
      // Copy the fields so later mutation of the caller's object cannot change what is stored.
      const content = {
        key: input.key,
        topic: input.topic,
        title: input.title,
        body: input.body,
        defaults: copyPreferences(input.defaults, "defaults"),
      };
      const scope = { tenantId, recipientId: input.recipientId };
      return store.publish(scope, content, crypto.randomUUID(), now());
    },
    forRecipient(recipientId) {
      assertId(recipientId, "recipientId", invalidId);
      return recipientClient(store, { tenantId, recipientId }, now);
    },
    inTransaction(tx) {
      return tenantClient(store.inTransaction(tx), tenantId, now);
    },
  };
}

/**
 * Creates the notifications service over a store.
 *
 * @example
 * ```ts
 * const notifications = createNotifications({ store: postgresNotificationsStore(executor) });
 * await notifications.forTenant(tenantId).publish({ recipientId, key, topic, title, body, defaults });
 * ```
 */
export function createNotifications(options: NotificationsOptions): NotificationsService {
  const { store, clock } = options;
  const { maxAttempts, initialDelayMs, maxDelayMs, multiplier } =
    options.retry ?? defaultRetryPolicy;
  const retry = { maxAttempts, initialDelayMs, maxDelayMs, multiplier };
  assertRetryPolicy(retry);
  const now = () => (clock ? clock.now() : null);

  return {
    forTenant(tenantId) {
      assertId(tenantId, "tenantId", invalidId);
      return tenantClient(store, tenantId, now);
    },
    async deliverNext(send) {
      if (store.bound) {
        throw new NotificationsError(
          "ROOT_STORE_REQUIRED",
          "Run the delivery worker outside a host transaction.",
        );
      }
      const token = crypto.randomUUID();
      const claimed = await store.claim(token, now(), LEASE_MS, retry.maxAttempts);
      if (!claimed) return { status: "idle" };

      const { attempt, finalLeaseExpired, ...delivery } = claimed;
      const notificationId = delivery.notification.id;
      // An earlier worker's lease expired during the final attempt: fail without resending.
      const settlement: Settlement = finalLeaseExpired
        ? { state: "failed", delayMs: 0, errorCode: "LEASE_EXPIRED" }
        : await attemptDelivery(send, delivery, retry, attempt);

      const { status } = await store.settle(token, settlement, now(), clock);
      if (status === "lease_lost") return { status, notificationId };
      return { status: stepStatus[settlement.state], notificationId };
    },
  };
}
