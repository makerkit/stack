import type { Clock, JsonObject, JsonValue } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { CampaignsError, checkCount, checkId, checkObject, invalid } from "./errors.ts";

export interface CampaignRevision {
  readonly subjectId: string;
  readonly revision: string;
}
export interface CampaignContent {
  readonly topic: string;
  readonly channel: string;
  readonly payload: JsonObject;
}
export interface CampaignReview {
  readonly subjectId: string;
  /** Required when replacing an unconfirmed review. */
  readonly replaces?: string;
  readonly content: CampaignContent;
  readonly recipients: readonly { readonly recipientId: string; readonly exclusion?: string }[];
  readonly sendAt: Date;
  readonly expiresAt: Date;
}
export interface CampaignRecord extends CampaignRevision {
  readonly tenantId: string;
  readonly content: CampaignContent;
  readonly status:
    | "review"
    | "superseded"
    | "scheduled"
    | "paused"
    | "complete"
    | "cancelled"
    | "expired";
  readonly total: number;
  readonly excluded: number;
  readonly sendAt: Date;
  readonly expiresAt: Date;
  readonly confirmedAt: Date | null;
  readonly settledAt: Date | null;
  readonly maintenanceRetryAt: Date | null;
}
export interface CampaignProgress extends CampaignRecord {
  readonly pending: number;
  readonly sending: number;
  readonly processed: number;
  readonly accepted: number;
  readonly delivered: number;
  readonly deliveryFailed: number;
  readonly failed: number;
  readonly unknown: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly expired: number;
}
export interface CampaignRecipient {
  readonly position: number;
  readonly recipientId: string;
  readonly exclusion: string | null;
  readonly status:
    | "excluded"
    | "queued"
    | "pending"
    | "sending"
    | "sent"
    | "unknown"
    | "failed"
    | "skipped"
    | "expired"
    | "cancelled";
  readonly messageId: string | null;
  readonly attempts: number;
  readonly reason: string | null;
  readonly retryAt: Date | null;
  readonly reference: { readonly mailbox: string; readonly providerId: string } | null;
  readonly receipt: "sent" | "failed" | "delivered" | "read" | null;
}
export interface CampaignStoreOptions {
  readonly schema?: string;
  readonly clock?: Clock;
  readonly maxRecipients?: number;
  /** Reserve only included recipients. Throw to reject confirmation. */
  readonly reserve?: (
    tx: SqlExecutor,
    input: CampaignRevision & { tenantId: string; total: number },
  ) => Promise<void>;
  /** Unknown outcomes retain their unit. Runs once in the closing transaction. */
  readonly settle?: (
    tx: SqlExecutor,
    input: CampaignRevision & { tenantId: string; used: number; released: number },
  ) => Promise<void>;
}

export function instant(value: Date, path: string) {
  if (
    !(value instanceof Date) ||
    !Number.isFinite(value.getTime()) ||
    value.getUTCFullYear() < 1 ||
    value.getUTCFullYear() > 9999
  )
    invalid(path, "invalid_date");
  return value.toISOString();
}
export function key(input: CampaignRevision) {
  checkObject(input, "revision");
  const { subjectId, revision } = input;
  checkId(subjectId, "subjectId");
  checkId(revision, "revision");
  return { subjectId, revision };
}

// Bound traversal even for cyclic or exponentially shared object graphs. A
// review must not accept content that cannot later be published as JSONB.
function payload(input: JsonObject): JsonObject {
  checkObject(input, "payload");
  let budget = 65536;
  function text(value: string) {
    budget -= value.length;
    if (budget < 0 || value.includes("\0") || !value.isWellFormed())
      invalid("payload", "invalid_text");
    return value;
  }
  function copy(value: JsonValue, depth: number): JsonValue {
    if (depth > 64 || --budget < 0) invalid("payload", "too_large");
    if (
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    )
      return value;
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) {
      if (value.length > budget) invalid("payload", "too_large");
      return Array.from(value, (item) => copy(item, depth + 1));
    }
    if (
      typeof value !== "object" ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    )
      invalid("payload", "not_json");
    return Object.fromEntries(
      Object.keys(value).map((k) => [text(k), copy((value as JsonObject)[k]!, depth + 1)]),
    );
  }
  const result = copy(input, 0) as JsonObject;
  if (new TextEncoder().encode(JSON.stringify(result)).length > 65536)
    invalid("payload", "too_large");
  return result;
}

export function snapshot(input: CampaignReview, max: number) {
  checkObject(input, "review");
  const { subjectId, replaces, content, recipients } = input;
  checkId(subjectId, "subjectId");
  if ("replaces" in input) checkId(replaces, "replaces");
  const sendAt = instant(input.sendAt, "sendAt"),
    expiresAt = instant(input.expiresAt, "expiresAt");
  if (sendAt >= expiresAt) invalid("expiresAt", "invalid_interval");
  checkObject(content, "content");
  const { channel, topic } = content;
  checkId(channel, "channel");
  checkId(topic, "topic");
  if (!Array.isArray(recipients)) invalid("recipients", "not_array");
  checkCount(max, "maxRecipients", 1);
  if (recipients.length > max)
    throw new CampaignsError("AUDIENCE_TOO_LARGE", "Recipient limit exceeded.");
  const ids = new Set<string>();
  let total = 0;
  const rows = Array.from(recipients, (item) => {
    checkObject(item, "recipient");
    const { recipientId, exclusion } = item;
    checkId(recipientId, "recipientId");
    if (ids.has(recipientId)) invalid("recipients", "duplicate");
    ids.add(recipientId);
    if ("exclusion" in item) checkId(exclusion, "exclusion");
    else total++;
    return { recipientId, exclusion };
  });
  return {
    subjectId,
    replaces,
    sendAt,
    expiresAt,
    total,
    excluded: rows.length - total,
    content: JSON.stringify({ channel, topic, payload: payload(content.payload) }),
    rows: JSON.stringify(rows),
  };
}
