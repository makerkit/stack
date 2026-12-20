# Rate limits

Public Intake doesn't count requests itself. It defines a one-method port, `RateLimitPort`, and calls it with a key and a rule. Your platform's limiter does the counting. This recipe connects the port to Cloudflare's rate-limit bindings or to another limiter, and covers choosing keys and limits.

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

// (k: { key: string; limit: number; windowSeconds: number }) =>
//   Promise<"allowed" | "denied" | "unavailable">
export type Consume = RateLimitPort["consume"];
```

Return `"unavailable"`, or throw, when the limiter can't answer. The guard then decides what happens:

| Call                                        | Limiter says `"denied"` | Limiter is down                      |
| ------------------------------------------- | ----------------------- | ------------------------------------ |
| the per-IP limit (`ingress` rule)           | refused, 429            | allowed, with a `degraded` log event |
| a rule in `limits`                          | refused, 429            | refused, 429                         |
| a rule in `limits` with `failClosed: false` | refused, 429            | allowed, with a `degraded` log event |

A refusal carries `Retry-After` set to the rule's `windowSeconds`, an upper bound on the wait.

## Cloudflare Workers

The [Workers rate-limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) fixes each binding's limit and period in your Wrangler configuration, and a call only names the key. `workersRateLimiter` maps each rule your code uses to the binding configured with the same values, keyed `"<limit>/<windowSeconds>"`:

```jsonc
// wrangler.jsonc
{
  "ratelimits": [
    { "name": "INTAKE_PER_IP", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } },
    { "name": "INTAKE_PER_FORM", "namespace_id": "1002", "simple": { "limit": 600, "period": 60 } },
    {
      "name": "INTAKE_PER_SESSION",
      "namespace_id": "1003",
      "simple": { "limit": 10, "period": 60 },
    },
  ],
}
```

```ts
import { createIntakeGuard, workersRateLimiter } from "@makerkit/public-intake";
import type { WorkersRateLimitBinding } from "@makerkit/public-intake";

declare const env: {
  INTAKE_TOKEN_SECRET: string;
  INTAKE_PER_IP: WorkersRateLimitBinding;
  INTAKE_PER_FORM: WorkersRateLimitBinding;
  INTAKE_PER_SESSION: WorkersRateLimitBinding;
};

export const guard = createIntakeGuard({
  secrets: [env.INTAKE_TOKEN_SECRET],
  limiter: workersRateLimiter({
    "60/60": env.INTAKE_PER_IP,
    "600/60": env.INTAKE_PER_FORM,
    "10/60": env.INTAKE_PER_SESSION,
  }),
  ingress: { limit: 60, windowSeconds: 60 }, // → INTAKE_PER_IP
  log: (event) => console.warn(JSON.stringify(event)),
});
```

A rule with no matching binding answers `"unavailable"`. A typo in a write limit then refuses, and a typo in the per-IP rule logs `degraded` events, instead of either silently applying another binding's limit. Watch for `degraded` events after a deploy.

`WorkersRateLimitBinding` is the shape of Cloudflare's `RateLimit` type, so `env` typed with `@cloudflare/workers-types` fits as it is. Cloudflare counts per location and allows only 10 and 60 second periods, so treat these limits as approximate. They stop floods well. They are not a quota.

## Another limiter

On another platform, adapt the limiter you already run. The adapter translates the call and maps errors to `"unavailable"`. It holds no counts. For a hosted limiter whose client looks like this:

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

/** Your rate-limit service's client, whatever it is. */
interface RateLimitClient {
  hit(key: string, o: { max: number; perSeconds: number }): Promise<{ ok: boolean }>;
}

export function adaptLimiter(client: RateLimitClient): RateLimitPort {
  return {
    async consume({ key, limit, windowSeconds }) {
      try {
        const { ok } = await client.hit(key, { max: limit, perSeconds: windowSeconds });
        return ok ? "allowed" : "denied";
      } catch {
        return "unavailable"; // let the guard decide whether that refuses
      }
    },
  };
}
```

## Choose keys

A key decides who shares a budget. Use a prefix per kind of key, so keys can't collide:

| Key                        | Limits                         | Where it comes from                      |
| -------------------------- | ------------------------------ | ---------------------------------------- |
| `ip:<address or /64>`      | one network, approximately     | `accept` builds it from `clientIp`       |
| `form:<id>`                | every submission to one target | the target your lookup returned          |
| `session:<claims.session>` | one visitor's token            | the verified token                       |
| `contact-email:<sha256>`   | one email address              | the parsed body, hashed with `sha256Key` |

- **Pass `clientIp` from a header your platform sets.** On Cloudflare that is `cf-connecting-ip`. Behind your own proxy, take the address your proxy appended to `x-forwarded-for`, not the first value, which the client controls.
- **IPv6 is grouped by /64.** One subscriber usually holds a whole /64, so a per-address IPv6 key is trivial to rotate. `ipKey` does this, and gives a missing or malformed address one shared `ip:unknown` key.
- **Key exact limits on verified values.** `limits` runs after the token is verified, so key it on `claims` and on the target your lookup returned. A key built from a body field the client chose lets an attacker give every request a fresh budget.
- **Hash personal data before it becomes a key.** An email address or phone number would otherwise sit in your limiter's storage. See [limit each address](same-site-forms.md#limit-each-address).

## Choose limits

Start from what a person can do, then leave room for retries:

| Limit              | Starting point                     | Reason                                                          |
| ------------------ | ---------------------------------- | --------------------------------------------------------------- |
| per IP (`ingress`) | 60 per minute                      | covers offices and mobile carriers that share an address        |
| per session        | 10 per minute                      | a multi-step form with a few retries                            |
| per target         | your expected peak per minute × 10 | stops a flood on one form without capping a successful campaign |
| per email address  | 5 per minute                       | a person rarely writes more often                               |

Then watch the `limit_denied` events by guard (the [operations recipe](operations.md#tune-limits) shows how) and adjust. A rise in `ingress` refusals with no rise in `rate_limit` refusals means bots that never got a valid token.
