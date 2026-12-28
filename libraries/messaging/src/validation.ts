import {
  assertId,
  decodeCursor,
  defaultRetryPolicy,
  isStackError,
  retryDelay,
} from "@makerkit/stack-kit";
import type { JsonObject, JsonValue, RetryPolicy } from "@makerkit/stack-kit";
import type {
  CancelMessagesInput,
  ListMessagesInput,
  FrequencyLimit,
  MessageRoute,
  MessageFilter,
  MessageListFilter,
  MessageInput,
  MessagePosition,
  MessageRequest,
  MessageSettlement,
  ProviderReference,
} from "./index.ts";
import { invalidId, invalidInput, safeProviderCode } from "./errors.ts";
import type {
  ScheduleInput,
  ScheduleItem,
  ScheduleManyInput,
  ScheduleRequest,
  ReconcileInput,
  ReceiptInput,
  HistoryInput,
  EligibilityDecision,
} from "./lifecycle.ts";
import { readInstant } from "./instant.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const maxPayloadBytes = 65_536;
const publicationFields = [
  "recipientId",
  "key",
  "topic",
  "subject",
  "channel",
  "channels",
  "sendAt",
  "expiresAt",
  "payload",
];
const filterFields = ["subject", "recipientId", "topics"];
const listFilterFields = [...filterFields, "status"];
const listFields = [...listFilterFields, "limit", "cursor"];

function copyPayload(input: unknown): JsonObject {
  if (!isObject(input)) throw invalidInput("payload", "not_object");
  // Charge at least one byte per node as we copy. Deep, circular and highly
  // shared structures must fail before expanding an unbounded JSON string.
  let budget = maxPayloadBytes;
  function checkText(text: string) {
    budget -= text.length;
    if (budget < 0) throw invalidInput("payload", "too_large");
    if (!text.isWellFormed() || text.includes("\0")) throw invalidInput("payload", "invalid_text");
  }
  function copy(value: unknown, depth: number): JsonValue {
    if (depth > 64) throw invalidInput("payload", "too_deep");
    budget -= 1;
    if (budget < 0) throw invalidInput("payload", "too_large");
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
      checkText(value);
      return value;
    }
    if (Array.isArray(value)) {
      if (value.length > budget) throw invalidInput("payload", "too_large");
      return Array.from(value, (item) => copy(item, depth + 1));
    }
    if (isObject(value)) {
      const entries = Object.keys(value).map((key) => {
        checkText(key);
        return [key, copy(value[key], depth + 1)] as const;
      });
      return Object.fromEntries(entries);
    }
    throw invalidInput("payload", "not_json");
  }
  const payload = copy(input, 0) as JsonObject;
  if (new TextEncoder().encode(JSON.stringify(payload)).length > maxPayloadBytes) {
    throw invalidInput("payload", "too_large");
  }
  return payload;
}

export function parseLimit(input: FrequencyLimit | undefined): FrequencyLimit {
  fields(input, ["maxMessages", "windowMs"], "frequencyLimit");
  const { maxMessages, windowMs } = input!;
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 2147483647)
    throw invalidInput("frequencyLimit.maxMessages", "out_of_range");
  if (!Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 366 * 86400000)
    throw invalidInput("frequencyLimit.windowMs", "out_of_range");
  return { maxMessages, windowMs };
}

function route(input: MessageRoute): MessageRoute {
  if ("channel" in input === "channels" in input) throw invalidInput("channels", "choose_one");
  if (!("channels" in input)) return { channel: input.channel };
  const list = input.channels;
  if (!Array.isArray(list) || list.length < 1 || list.length > 10)
    throw invalidInput("channels", "out_of_range");
  const values = Array.from({ length: list.length }, (_, i) => list[i] as string);
  for (const value of values) assertId(value, "channels", invalidId);
  if (new Set(values).size !== values.length) throw invalidInput("channels", "duplicate");
  return { channels: [values[0]!, ...values.slice(1)] };
}

export function copyInput(input: MessageInput): MessageRequest {
  if (!isObject(input)) throw invalidInput("input", "not_object");
  // A misspelled or undefined schedule must never mean "send immediately".
  if (Object.keys(input).some((key) => !publicationFields.includes(key))) {
    throw invalidInput("input", "unknown_field");
  }
  const { recipientId, key, topic, subject, sendAt, payload } = input;
  const path = route(input);
  const channels = path.channels ?? [path.channel];
  const channel = channels[0]!;
  assertId(recipientId, "recipientId", invalidId);
  assertId(key, "key", invalidId);
  assertId(topic, "topic", invalidId);
  assertId(subject, "subject", invalidId);
  assertId(channel, "channel", invalidId);
  const time = "sendAt" in input ? readInstant(sendAt) : null;
  if (typeof time === "string") throw invalidInput("sendAt", time);
  const expiry = "expiresAt" in input ? readInstant(input.expiresAt) : null;
  if (typeof expiry === "string") throw invalidInput("expiresAt", expiry);
  if (time !== null && expiry !== null && expiry <= time)
    throw invalidInput("expiresAt", "not_after_send_at");
  return {
    expiresAt: expiry === null ? null : new Date(expiry).toISOString(),
    recipientId,
    key,
    topic,
    subject,
    channel,
    channels,
    payload: copyPayload(payload),
    sendAt: time === null ? null : new Date(time).toISOString(),
  };
}

export function copyReference(input: ProviderReference): ProviderReference {
  const mailbox = input?.mailbox;
  const providerId = input?.providerId;
  assertId(mailbox, "reference.mailbox", invalidId);
  assertId(providerId, "reference.providerId", invalidId);
  return { mailbox, providerId };
}

/** Freeze the outcome before acquiring a connection, including the conflict recovery path. */
export function copySettlement(input: MessageSettlement): MessageSettlement {
  const state = input.state;
  switch (state) {
    case "sent":
      return { state, reference: copyReference(input.reference) };
    case "failed": {
      const { errorCode } = input;
      if (errorCode === "PERMANENT_FAILURE" || errorCode === "MESSAGE_NOT_SENT")
        return { state, errorCode };
      if (typeof errorCode !== "string" || !errorCode.startsWith("PROVIDER_"))
        throw invalidInput("errorCode", "invalid_failure");
      return {
        state,
        errorCode: `PROVIDER_${safeProviderCode(errorCode.slice("PROVIDER_".length))}`,
      };
    }
    case "unknown":
      return { state, errorCode: input.errorCode };
    case "pending":
      return { state, errorCode: input.errorCode, delayMs: input.delayMs };
    case "fallback":
      return { state, errorCode: input.errorCode };
    case "expired":
      return { state };
    default:
      throw invalidInput("state", "invalid_settlement");
  }
}

function parseTopics(input: MessageFilter["topics"]): NonNullable<MessageFilter["topics"]> {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
    throw invalidInput("topics", "out_of_range");
  }
  const [first, ...rest] = input;
  assertId(first, "topics", invalidId);
  for (const topic of rest) assertId(topic, "topics", invalidId);
  return [first, ...rest];
}

function parseAudience(input: Omit<MessageFilter, "subject">, keys: readonly PropertyKey[]) {
  let recipientId: string | undefined;
  if (keys.includes("recipientId")) {
    recipientId = input.recipientId;
    assertId(recipientId, "recipientId", invalidId);
  }
  const topics = keys.includes("topics") ? parseTopics(input.topics) : undefined;
  return {
    ...(recipientId === undefined ? {} : { recipientId }),
    ...(topics === undefined ? {} : { topics }),
  };
}

export function parseCancellation(input: CancelMessagesInput): CancelMessagesInput {
  if (!isObject(input)) throw invalidInput("cancel", "not_object");
  // Capture even non-enumerable selectors before a getter can remove one.
  const keys = Reflect.ownKeys(input);
  if (keys.includes("id")) {
    const { id } = input;
    assertId(id, "id", invalidId);
    if (keys.length !== 1) throw invalidInput("cancel", "mixed_filters");
    return { id };
  }
  if (keys.some((key) => typeof key !== "string" || !filterFields.includes(key))) {
    throw invalidInput("cancel", "unknown_filter");
  }
  const { subject } = input;
  assertId(subject, "subject", invalidId);
  return { subject, ...parseAudience(input, keys) };
}

function parsePosition(
  cursor: string,
  tenantId: string,
  status: MessageListFilter["status"],
): MessagePosition {
  const position = decodeCursor(cursor);
  if (position?.["status"] !== status || (status && position?.["tenantId"] !== tenantId))
    throw invalidInput("cursor", "malformed");
  const sendAt = position?.["sendAt"];
  const id = position?.["id"];
  const time = readInstant(sendAt);
  if (
    typeof sendAt !== "string" ||
    typeof time !== "number" ||
    new Date(time).toISOString() !== sendAt
  ) {
    throw invalidInput("cursor", "malformed");
  }
  assertId(id, "cursor", invalidId);
  return { sendAt, id };
}

export function parseListFilter(
  input: MessageListFilter,
  allowed = listFilterFields,
): MessageListFilter {
  if (!isObject(input)) throw invalidInput("list", "not_object");
  const keys = Reflect.ownKeys(input);
  if (keys.some((key) => typeof key !== "string" || !allowed.includes(key))) {
    throw invalidInput("list", "unknown_filter");
  }
  let status: MessageListFilter["status"];
  if (keys.includes("status")) {
    status = input.status;
    if (status !== "unknown" && status !== "failed") throw invalidInput("status", "unknown");
  }
  if (status && !keys.includes("subject")) return { ...parseAudience(input, keys), status };
  const { subject } = input;
  assertId(subject, "subject", invalidId);
  return { ...parseAudience(input, keys), subject, ...(status ? { status } : {}) };
}

export function parseList(input: ListMessagesInput, tenantId: string) {
  const filter = parseListFilter(input, listFields);
  const { limit = 25, cursor = null } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw invalidInput("limit", "out_of_range");
  return {
    filter,
    limit,
    after: cursor === null ? null : parsePosition(cursor, tenantId, filter.status),
  };
}

export function parseRetry(policy: RetryPolicy = defaultRetryPolicy): RetryPolicy {
  if (!policy || typeof policy !== "object") throw invalidInput("retry", "not_object");
  const { initialDelayMs, maxDelayMs, multiplier, maxAttempts } = policy;
  const snapshot = { initialDelayMs, maxDelayMs, multiplier, maxAttempts };
  try {
    retryDelay(snapshot, 1);
  } catch (error) {
    if (!isStackError(error, "INVALID_INPUT")) throw error;
    const { path, reason } = error.details;
    throw invalidInput(
      typeof path === "string" ? path : "retry",
      typeof reason === "string" ? reason : "invalid",
    );
  }
  if (maxAttempts > 2_147_483_647) throw invalidInput("retry.maxAttempts", "out_of_range");
  return snapshot;
}

function fields(input: unknown, allowed: readonly string[], path: string) {
  if (!isObject(input)) throw invalidInput(path, "not_object");
  if (Object.keys(input).some((k) => !allowed.includes(k)))
    throw invalidInput(path, "unknown_field");
}

function copyItem(item: ScheduleItem): ScheduleItem {
  return {
    scheduleKey: item.scheduleKey,
    topic: item.topic,
    ...route(item),
    payload: item.payload,
    ...("sendAt" in item ? { sendAt: item.sendAt } : {}),
    ...("expiresAt" in item ? { expiresAt: item.expiresAt } : {}),
  };
}

const common = ["recipientId", "subject", "version"];
const itemFields = [
  "scheduleKey",
  "topic",
  "channel",
  "channels",
  "payload",
  "sendAt",
  "expiresAt",
];

export function singleRequest(input: ScheduleInput): ScheduleRequest {
  fields(input, [...common, ...itemFields], "schedule");
  const { subject, recipientId, version } = input;
  return batchRequest({ subject, recipientId, version, messages: [copyItem(input)] });
}

export function batchRequest(input: ScheduleManyInput): ScheduleRequest {
  fields(input, [...common, "messages"], "schedule");
  const { subject, recipientId, version, messages } = input;
  assertId(subject, "subject", invalidId);
  assertId(recipientId, "recipientId", invalidId);
  if (!Number.isSafeInteger(version) || version < 1) throw invalidInput("version", "out_of_range");
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 100)
    throw invalidInput("messages", "out_of_range");
  const keys = new Set<string>();
  const items: ScheduleRequest["messages"][number][] = [];
  const members = Array.from({ length: messages.length }, (_, i) => messages[i]!);
  for (const item of members) {
    fields(item, itemFields, "messages");
    const { scheduleKey, ...message } = copyItem(item);
    assertId(scheduleKey, "scheduleKey", invalidId);
    if (keys.has(scheduleKey)) throw invalidInput("scheduleKey", "duplicate");
    keys.add(scheduleKey);
    const { topic, channel, channels, payload, sendAt, expiresAt } = copyInput({
      ...message,
      recipientId,
      subject,
      key: scheduleKey,
    });
    items.push({
      id: crypto.randomUUID(),
      scheduleKey,
      topic,
      channel,
      channels,
      payload,
      sendAt,
      expiresAt,
    });
  }
  return { subject, recipientId, version, messages: items };
}

export function copyDecision(input: EligibilityDecision): EligibilityDecision {
  if (!isObject(input)) throw invalidInput("decision", "not_object");
  const { action } = input;
  if (action === "send") {
    fields(input, ["action"], "decision");
    return { action: "send" };
  }
  if (action === "skip") {
    fields(input, ["action", "reason"], "decision");
    const reason = input.reason;
    assertId(reason, "reason", invalidId);
    return { action: "skip", reason };
  }
  if (action === "defer") {
    fields(input, ["action", "until"], "decision");
    const until = readInstant(input.until);
    if (typeof until === "string") throw invalidInput("until", until);
    return { action: "defer", until: new Date(until).toISOString() };
  }
  throw invalidInput("action", "invalid_action");
}

export function copyReceipt(input: ReceiptInput): ReceiptInput {
  fields(input, ["reference", "status"], "receipt");
  const { reference, status } = input;
  if (!["sent", "failed", "delivered", "read"].includes(status))
    throw invalidInput("status", "invalid_receipt");
  return { reference: copyReference(reference), status };
}

export function copyReconciliation(input: ReconcileInput): ReconcileInput {
  fields(input, ["id", "status", "reference"], "reconcile");
  const { id, status } = input;
  assertId(id, "id", invalidId);
  if (status === "sent") return { id, status, reference: copyReference(input.reference) };
  if (status === "failed" && !("reference" in input)) return { id, status };
  throw invalidInput("status", "invalid_reconciliation");
}

export function messageId(input: { id: string }) {
  fields(input, ["id"], "message");
  const { id } = input;
  assertId(id, "id", invalidId);
  return id;
}

export function parseHistory(input: HistoryInput, tenantId: string) {
  fields(input, ["id", "limit", "cursor"], "history");
  const { id, limit = 25, cursor = null } = input;
  assertId(id, "id", invalidId);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw invalidInput("limit", "out_of_range");
  if (cursor === null) return { id, limit, after: "0" };
  const pos = decodeCursor(cursor);
  const seq = pos?.["seq"];
  if (
    pos?.["tenantId"] !== tenantId ||
    pos["id"] !== id ||
    typeof seq !== "string" ||
    !/^[1-9]\d{0,18}$/.test(seq) ||
    BigInt(seq) > 9223372036854775807n
  )
    throw invalidInput("cursor", "malformed");
  return { id, limit, after: seq };
}
