import { fakeClock } from "@makerkit/stack-kit/testing/clock";

import { createIntakeGuard } from "../src/index.ts";
import type { GuardEvent } from "../src/index.ts";
import { createTestPublicIntake, TEST_SECRETS } from "../src/testing.ts";
import type { TestPublicIntakeOptions } from "../src/testing.ts";

export const [SECRET_A, SECRET_B] = TEST_SECRETS;
export const SECRET_C = "c".repeat(32) + "-unrelated-secret";

export const START = new Date("2026-12-20T10:00:00.000Z");

/** The test harness consumers get from `./testing`, started at {@link START}. */
export function setup(options: TestPublicIntakeOptions = {}) {
  const intake = createTestPublicIntake({ clock: fakeClock(START), ...options });
  return {
    guard: intake.guard,
    events: intake.events,
    clock: intake.clock,
    limiterReturns: intake.setLimiter,
    token: intake.token,
    request: intake.request,
  };
}

/** A guard whose log sink is `log`, for testing a failing logger. */
export function guardLoggingTo(log: (event: GuardEvent) => void) {
  return createIntakeGuard({
    secrets: TEST_SECRETS,
    tokenTtlSeconds: 900,
    ingress: { limit: 60, windowSeconds: 60 },
    limiter: { consume: () => Promise.resolve("allowed") },
    log,
  });
}

/**
 * A body stream that records how far it was read and whether it was
 * cancelled. `chunks` may be a generator for an endless (flooding) body.
 */
export function trackedStream(chunks: Iterable<Uint8Array>) {
  const iterator = chunks[Symbol.iterator]();
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = iterator.next();
        if (next.done) {
          controller.close();
          return;
        }
        state.pulled += 1;
        controller.enqueue(next.value);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

export function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  // `duplex` is required for a stream body in Node and not yet in the DOM types
  return new Request("https://intake.test/submit", {
    method: "POST",
    body,
    headers,
    duplex: "half",
  } as RequestInit);
}

export const bytes = (text: string) => new TextEncoder().encode(text);

export async function responseBytes(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
    body: await response.text(),
  };
}
