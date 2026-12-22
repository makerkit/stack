import type { RateLimitPort } from "./guard.ts";

/**
 * A Cloudflare Workers rate-limit binding: `RateLimit` in `@cloudflare/workers-types`, written
 * out here so the package needs no Cloudflare types.
 */
export interface WorkersRateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Adapts Workers rate-limit bindings to the guard's limiter port. A binding's limit and period
 * live in the Wrangler configuration, not in the call, so each rule a route uses maps to the
 * binding configured with the same values, keyed `"<limit>/<windowSeconds>"`. A rule with no
 * binding answers `unavailable`: a typo then refuses (or degrades, for a fail-open rule) instead
 * of silently applying another limit.
 */
export function workersRateLimiter(
  bindings: Readonly<Record<`${number}/${number}`, WorkersRateLimitBinding>>,
): RateLimitPort {
  return {
    async consume({ key, limit, windowSeconds }) {
      const binding = bindings[`${limit}/${windowSeconds}`];
      if (!binding) {
        return "unavailable";
      }
      try {
        const { success } = await binding.limit({ key });
        return success ? "allowed" : "denied";
      } catch {
        return "unavailable";
      }
    },
  };
}
