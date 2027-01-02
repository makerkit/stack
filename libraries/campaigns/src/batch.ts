import { defaultRetryPolicy, retryDelay, type RetryPolicy } from "@makerkit/stack-kit";
import { checkCount, checkId, checkObject, invalid } from "./errors.ts";
import type { CampaignScope } from "./index.ts";

export interface CampaignAttempt extends CampaignScope {
  /** Stable across retries. Use this within the tenant as a provider idempotency key. */
  readonly messageId: string;
  readonly recipientId: string;
  /** Starts at 1. Each new committed claim increments it. */
  readonly attempt: number;
}

export interface CampaignDelivery<Payload> extends CampaignAttempt {
  readonly payload: Payload;
}

export type CampaignClaim<Payload> =
  | ({ readonly status: "claimed" } & CampaignDelivery<Payload>)
  | { readonly status: "skipped" | "unknown" }
  | { readonly status: "idle" | "gone" };

/** Only not_sent confirms both non-submission and permission to try again. */
export type CampaignOutcome =
  | { readonly status: "sent" }
  | { readonly status: "failed" | "unknown" | "not_sent"; readonly code: string };

/** Persist only if the row is still sending under this exact identity and attempt. */
export type CampaignSettlement = CampaignAttempt &
  (
    | { readonly status: "sent" }
    | { readonly status: "failed" | "unknown"; readonly code: string }
    | { readonly status: "pending"; readonly code: string; readonly delayMs: number }
  );

export interface CampaignBatch<Payload> extends CampaignScope {
  /** Maximum claim calls, including skips and abandoned attempts. */
  readonly limit: number;
  readonly retry?: RetryPolicy;
  /**
   * Commit one claim before resolving. Recheck scope, consent and any budget
   * in that transaction. Record abandoned submissions as unknown.
   */
  readonly claim: (scope: CampaignScope) => Promise<CampaignClaim<Payload>>;
  /** Submit once. The host owns transport deadlines and cancellation. */
  readonly send: (delivery: CampaignDelivery<Payload>) => Promise<CampaignOutcome>;
  /** Compare the live attempt in storage. An ambiguous write must reject. */
  readonly settle: (result: CampaignSettlement) => Promise<{ status: "settled" | "stale" }>;
}

export type CampaignBatchResult = {
  /** Provider calls in this batch, including uncertain attempts. */
  readonly submissions: number;
} & (
  | { readonly status: "done" | "idle" | "gone" | "lease_lost" }
  | { readonly status: "retry"; readonly delayMs: number }
);

function policy(retry: RetryPolicy): RetryPolicy {
  checkObject(retry, "retry");
  const { maxAttempts, initialDelayMs, maxDelayMs, multiplier } = retry;
  const copy = { maxAttempts, initialDelayMs, maxDelayMs, multiplier };
  try {
    retryDelay(copy, 1);
  } catch {
    invalid("retry", "invalid_policy");
  }
  return copy;
}

async function submit<Payload>(
  send: CampaignBatch<Payload>["send"],
  delivery: CampaignDelivery<Payload>,
): Promise<CampaignOutcome> {
  // Sender errors and malformed results after submission can never authorize a retry.
  try {
    const outcome = await send(delivery);
    if (
      !outcome ||
      typeof outcome !== "object" ||
      Array.isArray(outcome) ||
      !Object.hasOwn(outcome, "status")
    ) {
      return { status: "unknown", code: "INVALID_OUTCOME" };
    }
    const status = outcome.status;
    if (status === "sent") return { status };
    if (status === "failed" || status === "unknown" || status === "not_sent") {
      // A retry requires one explicit disposition. Never infer permission
      // from a raw provider response with additional or conflicting fields.
      if (
        !Object.hasOwn(outcome, "code") ||
        (status === "not_sent" && Reflect.ownKeys(outcome).length !== 2)
      ) {
        return { status: "unknown", code: "INVALID_OUTCOME" };
      }
      const code = outcome.code;
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return { status, code };
    }
  } catch {
    return { status: "unknown", code: "SEND_FAILED" };
  }
  return { status: "unknown", code: "INVALID_OUTCOME" };
}

function settlement(
  identity: CampaignAttempt,
  outcome: CampaignOutcome,
  retry: RetryPolicy,
): CampaignSettlement {
  if (outcome.status === "sent") return { ...identity, status: "sent" };
  const { status, code } = outcome;
  if (status !== "not_sent") return { ...identity, status, code };
  const delayMs = retryDelay(retry, identity.attempt);
  return delayMs === null
    ? { ...identity, status: "failed", code }
    : { ...identity, status: "pending", code, delayMs };
}

/**
 * Process a bounded batch, stopping on confirmed backpressure, stale ownership or
 * exhaustion. Even a done batch must check the durable counts before closing.
 */
export async function runCampaignBatch<Payload>(
  input: CampaignBatch<Payload>,
): Promise<CampaignBatchResult> {
  checkObject(input, "batch");
  const { tenantId, campaignId, limit, claim, send, settle } = input;
  checkId(tenantId, "tenantId");
  checkId(campaignId, "campaignId");
  checkCount(limit, "limit", 1);
  if (typeof claim !== "function") invalid("claim", "not_function");
  if (typeof send !== "function") invalid("send", "not_function");
  if (typeof settle !== "function") invalid("settle", "not_function");
  const retry = policy(input.retry === undefined ? defaultRetryPolicy : input.retry);
  const scope = Object.freeze({ tenantId, campaignId });
  const messages = new Set<string>();
  const recipients = new Set<string>();
  let submissions = 0;
  for (let i = 0; i < limit; i++) {
    const row = await claim(scope);
    checkObject(row, "claim");
    const status = row.status;
    if (status === "gone" || status === "idle") return { status, submissions };
    if (status === "skipped" || status === "unknown") continue;
    if (status !== "claimed") invalid("claim", "unknown_status");
    if (!Object.hasOwn(row, "payload")) invalid("claim.payload", "missing");
    if (row.tenantId !== tenantId || row.campaignId !== campaignId) invalid("claim", "wrong_scope");
    const { messageId, recipientId, attempt, payload } = row;
    checkId(messageId, "claim.messageId");
    checkId(recipientId, "claim.recipientId");
    checkCount(attempt, "claim.attempt", 1);
    if (attempt > retry.maxAttempts) invalid("claim.attempt", "limit_exceeded");
    if (messages.has(messageId) || recipients.has(recipientId)) invalid("claim", "duplicate");
    messages.add(messageId);
    recipients.add(recipientId);
    const identity = { ...scope, messageId, recipientId, attempt };
    const outcome = await submit(send, { ...identity, payload });
    submissions++;
    const receipt = settlement(identity, outcome, retry);
    const applied = await settle(Object.freeze(receipt));
    if (applied?.status === "stale") return { status: "lease_lost", submissions };
    if (applied?.status !== "settled") invalid("settle", "unknown_status");
    if (receipt.status === "pending")
      return { status: "retry", submissions, delayMs: receipt.delayMs };
    if (outcome.status === "not_sent") break;
  }
  return { status: "done", submissions };
}
