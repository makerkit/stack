import { StackError } from "@makerkit/stack-kit";
import { fakeClock, type FakeClock } from "@makerkit/stack-kit/testing/clock";

// through the public entry, so the build keeps the declarations in index.d.mts
import { createIntakeGuard } from "./index.ts";
import type {
  GuardEvent,
  IntakeGuard,
  IntakeGuardOptions,
  RateLimitDecision,
  RateLimitRule,
} from "./index.ts";

/** Test-only secrets, 32+ bytes each. Never use them outside tests. */
export const TEST_SECRETS = Object.freeze([
  "test-only-current-intake-secret-0000000000",
  "test-only-previous-intake-secret-000000000",
] as const);

export interface TestPublicIntakeOptions {
  /** Defaults to {@link TEST_SECRETS}. */
  readonly secrets?: IntakeGuardOptions["secrets"];
  /** Defaults to 900 (15 minutes). */
  readonly tokenTtlSeconds?: number;
  /** Defaults to 60 requests per 60 seconds. */
  readonly ingress?: RateLimitRule;
  /** Defaults to a fake clock at 2026-01-01T00:00:00Z. */
  readonly clock?: FakeClock;
}

/** A guard wired to a fake clock, a scriptable limiter and a captured log. */
export interface TestPublicIntake {
  readonly guard: IntakeGuard;
  readonly clock: FakeClock;
  /** Every event the guard has logged, oldest first. */
  readonly events: ReadonlyArray<GuardEvent>;
  /**
   * Makes the limiter answer `decision` from now on, or throw for `"throw"`, to test how a
   * route behaves when its limiter denies or is down. It starts as `"allowed"`.
   */
  readonly setLimiter: (decision: RateLimitDecision | "throw") => void;
}

/**
 * Creates an intake guard for consumer tests. Public Intake has no storage, so no database is
 * involved: move the clock to expire tokens, and script the limiter to test refusals.
 */
export function createTestPublicIntake(options: TestPublicIntakeOptions = {}): TestPublicIntake {
  const clock = options.clock ?? fakeClock();
  const events: Array<GuardEvent> = [];
  let decision: RateLimitDecision | "throw" = "allowed";
  const guard = createIntakeGuard({
    secrets: options.secrets ?? TEST_SECRETS,
    tokenTtlSeconds: options.tokenTtlSeconds ?? 900,
    ingress: options.ingress ?? { limit: 60, windowSeconds: 60 },
    limiter: {
      consume() {
        // the limiter's own failure, as a platform binding would raise it
        return decision === "throw"
          ? Promise.reject(
              new StackError("UNAVAILABLE", "Rate limiter unavailable.", { retryable: true }),
            )
          : Promise.resolve(decision);
      },
    },
    log: (event) => events.push(event),
    clock,
  });
  return {
    guard,
    clock,
    events,
    setLimiter: (next) => {
      decision = next;
    },
  };
}
