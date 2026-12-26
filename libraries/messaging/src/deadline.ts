export const sendTimeoutMs = 30_000;

// A busy event loop can delay abort. Keep the worker's original deadline even
// when a host wraps a provider adapter in additional asynchronous work.
const deadlines = new WeakMap<AbortSignal, number>();

export function submissionTimeout() {
  const deadline = performance.now() + sendTimeoutMs;
  const signal = AbortSignal.timeout(sendTimeoutMs);
  deadlines.set(signal, deadline);
  return { signal, deadline };
}

export function submissionDeadline(signal: AbortSignal) {
  return deadlines.get(signal) ?? performance.now() + sendTimeoutMs;
}
