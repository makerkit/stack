import { createErrorGuard, invalidInput, StackError } from "./errors.ts";
import type { ErrorGuard, JsonObject } from "./errors.ts";

/**
 * Exponential backoff for worker retries. The delay before attempt `n + 1` is
 * `min(maxDelayMs, initialDelayMs * multiplier ** (n - 1))`, and no attempt follows
 * attempt `maxAttempts`.
 */
export interface RetryPolicy {
  /** Total attempts, including the first. `1` disables retries. A positive integer. */
  readonly maxAttempts: number;
  /** Delay after the first failed attempt, in milliseconds. A non-negative integer. */
  readonly initialDelayMs: number;
  /** Upper bound on any single delay, in milliseconds. At least `initialDelayMs`. */
  readonly maxDelayMs: number;
  /** Growth factor applied per further attempt. A finite number of at least 1. */
  readonly multiplier: number;
}

/**
 * Five attempts, waiting 30 s, 1 min, 2 min and 4 min between them, with single delays
 * capped at one hour. These match the schedules the Stack workers already used.
 */
export const defaultRetryPolicy: RetryPolicy = Object.freeze({
  maxAttempts: 5,
  initialDelayMs: 30_000,
  maxDelayMs: 3_600_000,
  multiplier: 2,
});

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertRetryPolicy(policy: RetryPolicy): void {
  if (!isNonNegativeInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw invalidInput("retry.maxAttempts", "not_positive_integer");
  }
  if (!isNonNegativeInteger(policy.initialDelayMs)) {
    throw invalidInput("retry.initialDelayMs", "not_non_negative_integer");
  }
  if (!isNonNegativeInteger(policy.maxDelayMs) || policy.maxDelayMs < policy.initialDelayMs) {
    throw invalidInput("retry.maxDelayMs", "below_initial_delay");
  }
  if (
    typeof policy.multiplier !== "number" ||
    !Number.isFinite(policy.multiplier) ||
    policy.multiplier < 1
  ) {
    throw invalidInput("retry.multiplier", "below_one");
  }
}

/**
 * Returns how long to wait after failed attempt number `attempt` (1-based), or `null` when
 * the policy allows no further attempt.
 *
 * Throws `INVALID_INPUT` for a malformed policy or attempt number, so a host's bad
 * configuration fails at the first retry rather than scheduling a nonsensical delay.
 */
export function retryDelay(policy: RetryPolicy, attempt: number): number | null {
  assertRetryPolicy(policy);
  if (!isNonNegativeInteger(attempt) || attempt < 1) {
    throw invalidInput("attempt", "not_positive_integer");
  }
  if (attempt >= policy.maxAttempts) return null;

  // A zero delay stays zero; computing it would give 0 * Infinity = NaN at large attempts.
  if (policy.initialDelayMs === 0) return 0;
  const delay = policy.initialDelayMs * policy.multiplier ** (attempt - 1);
  // Large exponents overflow to Infinity, which the cap absorbs.
  return Math.min(policy.maxDelayMs, Math.round(delay));
}

/** Options for a {@link PermanentFailure}. */
export interface PermanentFailureOptions {
  /** JSON-safe context such as a provider status code. No secrets or personal data. */
  details?: JsonObject;
  /** The underlying failure. Never serialized. */
  cause?: unknown;
}

/**
 * Thrown by a host callback (an email sender, a webhook transport) to mark a failure that
 * retrying cannot fix, such as a rejected recipient. Workers record it as failed and skip
 * the remaining attempts. Any other thrown error is treated as transient.
 *
 * @example
 * ```ts
 * if (response.status === 410) throw new PermanentFailure("Endpoint is gone.");
 * ```
 */
export class PermanentFailure extends StackError<"PERMANENT_FAILURE"> {
  override readonly name = "PermanentFailure";

  /** Creates a non-retryable failure with code `PERMANENT_FAILURE`. */
  constructor(
    message = "The operation failed permanently.",
    options: PermanentFailureOptions = {},
  ) {
    super("PERMANENT_FAILURE", message, { ...options, retryable: false });
  }
}

/** Recognizes a {@link PermanentFailure}, including one thrown by another loaded copy. */
export const isPermanentFailure: ErrorGuard<PermanentFailure> =
  createErrorGuard<PermanentFailure>("PermanentFailure");
