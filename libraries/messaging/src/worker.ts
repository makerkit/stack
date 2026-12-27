import { isPermanentFailure, retryDelay } from "@makerkit/stack-kit";
import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type {
  MessagingStore,
  FrequencyLimit,
  DeliveryStep,
  EligibilityCheck,
  EligibilityDecision,
  MessageDelivery,
  MessageSender,
  MessageSettlement,
  ProviderReference,
} from "./index.ts";
import {
  isMessageRejectedError,
  safeProviderCode,
  MessagingError,
  isChannelUnavailableError,
  isMessageNotSentError,
} from "./errors.ts";
import { copyDecision, copyReference } from "./validation.ts";
import { sendTimeoutMs, submissionTimeout } from "./deadline.ts";

function classifyFailure(
  error: unknown,
): "unavailable" | "permanent" | "not_sent" | "unknown" | { code: `PROVIDER_${string}` } {
  // A sender may reject with any value, including a proxy or a throwing getter.
  // Never let inspection leak a second error or grant permission to retry.
  try {
    if (isMessageRejectedError(error, "MESSAGE_REJECTED")) {
      try {
        return { code: `PROVIDER_${safeProviderCode(error.providerCode)}` };
      } catch {
        // The refusal is confirmed even if its diagnostic is unreadable.
        return { code: "PROVIDER_REJECTED" };
      }
    }
    if (isChannelUnavailableError(error, "CHANNEL_UNAVAILABLE")) return "unavailable";
    if (isPermanentFailure(error, "PERMANENT_FAILURE")) return "permanent";
    if (isMessageNotSentError(error, "MESSAGE_NOT_SENT")) return "not_sent";
  } catch {
    return "unknown";
  }
  return "unknown";
}

/** Only an explicit non-submission before timeout can schedule another send. */
export async function attemptDelivery(
  send: MessageSender,
  delivery: MessageDelivery,
  retry: RetryPolicy,
): Promise<MessageSettlement> {
  const { channelAttempt } = delivery;
  const { signal, deadline } = submissionTimeout();
  // Resolve on abort. A synchronous throw can prevent Promise.race from ever
  // attaching a rejection handler to the timer.
  const expired = Promise.withResolvers<null>();
  const onAbort = () => expired.resolve(null);
  signal.addEventListener("abort", onAbort, { once: true });
  // A busy event loop can run the sender's promise continuations before it
  // delivers the abort event, even after the deadline.
  const timedOut = () => signal.aborted || performance.now() >= deadline;

  let result: { reference: ProviderReference } | null;
  try {
    // A sender may ignore cancellation. Never trust a late retry request.
    result = await Promise.race([send(delivery, signal), expired.promise]);
    if (timedOut()) return { state: "unknown", errorCode: "TIMEOUT" };
  } catch (error) {
    const failure = classifyFailure(error);
    if (timedOut()) return { state: "unknown", errorCode: "TIMEOUT" };
    if (typeof failure === "object") return { state: "failed", errorCode: failure.code };
    if (failure === "unavailable") return { state: "fallback", errorCode: "CHANNEL_UNAVAILABLE" };
    if (failure === "permanent") return { state: "failed", errorCode: "PERMANENT_FAILURE" };
    if (failure === "not_sent") {
      const delayMs = retryDelay(retry, channelAttempt);
      return delayMs === null
        ? { state: "failed", errorCode: "MESSAGE_NOT_SENT" }
        : { state: "pending", delayMs, errorCode: "MESSAGE_NOT_SENT" };
    }
    return { state: "unknown", errorCode: "SEND_FAILED" };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }

  // A malformed result after acceptance is ambiguous, even if reading the
  // reference throws the sender's retry marker.
  if (!result) return { state: "unknown", errorCode: "INVALID_REFERENCE" };
  try {
    const reference = copyReference(result.reference);
    if (timedOut()) return { state: "unknown", errorCode: "TIMEOUT" };
    return { state: "sent", reference };
  } catch {
    return { state: "unknown", errorCode: "INVALID_REFERENCE" };
  }
}

const leaseMs = 120_000;
async function checkEligibility(canSend: EligibilityCheck, delivery: MessageDelivery) {
  const deadline = performance.now() + sendTimeoutMs;
  const signal = AbortSignal.timeout(sendTimeoutMs);
  const timeout = Promise.withResolvers<null>();
  const abort = () => timeout.resolve(null);
  signal.addEventListener("abort", abort, { once: true });
  let result: EligibilityDecision | null;
  try {
    result = await Promise.race([canSend(structuredClone(delivery), signal), timeout.promise]);
  } catch {
    throw new MessagingError(
      "ELIGIBILITY_FAILED",
      "The eligibility check failed before submission.",
    );
  } finally {
    signal.removeEventListener("abort", abort);
  }
  if (signal.aborted || performance.now() >= deadline || result === null)
    throw new MessagingError("ELIGIBILITY_FAILED", "The eligibility check did not complete.");
  let decision: EligibilityDecision;
  try {
    decision = copyDecision(result);
  } catch (error) {
    if (error instanceof MessagingError && error.code === "INVALID_INPUT") throw error;
    throw new MessagingError("ELIGIBILITY_FAILED", "The eligibility decision was unreadable.");
  }
  if (signal.aborted || performance.now() >= deadline)
    throw new MessagingError("ELIGIBILITY_FAILED", "The eligibility check did not complete.");
  return decision;
}

export async function deliver(
  store: MessagingStore,
  send: MessageSender,
  retry: RetryPolicy,
  clock?: Clock,
  canSend?: EligibilityCheck,
  limit?: FrequencyLimit,
): Promise<DeliveryStep> {
  const token = crypto.randomUUID();
  const started = performance.now();
  const now = clock?.now() ?? null;
  const startedAt = now?.getTime();
  const elapsed = () =>
    clock && startedAt !== undefined
      ? clock.now().getTime() - startedAt
      : performance.now() - started;
  const check = canSend !== undefined || (limit ? "frequency" : false);
  const claim = await store.claim(token, now, leaseMs, check);
  if (claim.status === "idle") return claim;
  if (claim.status === "expired")
    return {
      status: "failed",
      tenantId: claim.tenantId,
      messageId: claim.messageId,
      outcome: "unknown",
    };
  if (claim.status === "deadline")
    return { status: "expired", tenantId: claim.tenantId, messageId: claim.messageId };
  const { delivery } = claim;
  const identity = { tenantId: delivery.tenantId, messageId: delivery.id };
  if (elapsed() >= leaseMs) return { status: "lease_lost", ...identity };
  let deadline = claim.remainingMs;
  if ((canSend || limit) && claim.status !== "checking") {
    throw new MessagingError(
      "ELIGIBILITY_FAILED",
      "The store did not reserve an eligibility check.",
    );
  }
  if (claim.status === "checking") {
    if (!canSend && !limit)
      throw new MessagingError("ELIGIBILITY_FAILED", "A preflight check is required.");
    const decision: EligibilityDecision = canSend
      ? await checkEligibility(canSend, delivery)
      : { action: "send" };
    const before = elapsed();
    if (before >= leaseMs) return { status: "lease_lost", ...identity };
    const result = await store.decide(token, decision, clock, limit);
    if (result.status !== "sending") return { status: result.status, ...identity };
    deadline = result.remainingMs === null ? null : before + result.remainingMs;
  }
  // Count the entire database round trip when using database time. Fail closed
  // if a delayed acknowledgement could have outlived the lease or deadline.
  const age = elapsed();
  if (age >= leaseMs) return { status: "lease_lost", ...identity };
  const expired =
    clock && delivery.expiresAt !== null
      ? clock.now().getTime() >= Date.parse(delivery.expiresAt)
      : deadline !== null && age >= deadline;
  const settlement: MessageSettlement = expired
    ? { state: "expired" }
    : await attemptDelivery(send, delivery, retry);
  const { status } = await store.settle(token, settlement, clock);
  if (status === "reference_conflict") return { status: "failed", outcome: "unknown", ...identity };
  if (status === "failed") return { status: "failed", outcome: "failed", ...identity };
  if (status !== "settled") return { status, ...identity };
  switch (settlement.state) {
    case "sent":
      return { status: "done", ...identity };
    case "expired":
      return { status: "expired", ...identity };
    case "fallback":
      return { status: "fallback", ...identity };
    case "pending":
      return { status: "retry", ...identity };
    case "failed":
    case "unknown":
      return { status: "failed", ...identity, outcome: settlement.state };
  }
}
