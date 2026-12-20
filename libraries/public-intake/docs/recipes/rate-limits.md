# Rate limits

Adapt your limiter to `RateLimitPort`, choose keys that hold up against abuse, and decide which limits refuse when the limiter is down. The guard calls one method:

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

// (k: { key: string; limit: number; windowSeconds: number }) =>
//   Promise<"allowed" | "denied" | "unavailable">
export type Consume = RateLimitPort["consume"];
```

Return `"unavailable"`, or throw, when the limiter can't answer. The guard then decides what happens:

| Call                                  | Limiter says `"denied"` | Limiter is down                      |
| ------------------------------------- | ----------------------- | ------------------------------------ |
| `ingress(request, key)`               | refused, 429            | allowed, with a `degraded` log event |
| `consume({ ..., failClosed: false })` | refused, 429            | allowed, with a `degraded` log event |
| `consume({ ..., failClosed: true })`  | refused, 429            | refused, 429                         |

A refusal carries `Retry-After` set to the rule's `windowSeconds`, an upper bound on the wait.

## One process

For local development, tests and a single long-running server, count in memory with fixed windows. Counts vanish on restart and aren't shared between instances, so don't use this behind a load balancer or on serverless platforms.

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

/** Fixed-window counts in this process's memory. */
export function memoryLimiter(now: () => number = Date.now): RateLimitPort {
  const windows = new Map<string, { start: number; hits: number }>();
  let lastSweep = now();

  return {
    async consume({ key, limit, windowSeconds }) {
      const time = now();
      const span = windowSeconds * 1000;
      const start = Math.floor(time / span) * span;
      const id = `${windowSeconds}:${key}`;

      // drop expired windows now and then, so the map can't grow without bound
      if (time - lastSweep > 60_000) {
        for (const [entry, window] of windows) {
          if (window.start + Number(entry.split(":", 1)[0]) * 1000 <= time) windows.delete(entry);
        }
        lastSweep = time;
      }

      const current = windows.get(id);
      const hits = current && current.start === start ? current.hits + 1 : 1;
      windows.set(id, { start, hits });
      return hits <= limit ? "allowed" : "denied";
    },
  };
}
```

## Cloudflare Workers

The [Workers rate-limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) fixes each binding's limit and period in your Wrangler configuration. A call only names the key. So map each rule your routes use to the binding configured for it, and answer `"unavailable"` for a rule nothing is configured for. A typo then fails closed instead of silently applying another limit.

```jsonc
// wrangler.jsonc
{
  "ratelimits": [
    { "name": "INTAKE_PER_IP", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } },
    {
      "name": "INTAKE_PER_SESSION",
      "namespace_id": "1002",
      "simple": { "limit": 10, "period": 60 },
    },
  ],
}
```

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

/** The shape of a Workers rate-limit binding (`RateLimit` in @cloudflare/workers-types). */
interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Routes each `limit/windowSeconds` rule to the binding configured with those values. */
export function workersLimiter(
  bindings: Record<`${number}/${number}`, RateLimitBinding>,
): RateLimitPort {
  return {
    async consume({ key, limit, windowSeconds }) {
      const binding = bindings[`${limit}/${windowSeconds}`];
      if (!binding) return "unavailable";
      try {
        const { success } = await binding.limit({ key });
        return success ? "allowed" : "denied";
      } catch {
        return "unavailable";
      }
    },
  };
}

// workersLimiter({ "60/60": env.INTAKE_PER_IP, "10/60": env.INTAKE_PER_SESSION })
```

Cloudflare counts per location, and the binding allows only 10 or 60 second periods, so treat it as approximate. It suits the per-IP `ingress` perimeter well. For exact limits that refuse during an outage, use a database counter. The [Cloudflare Workers recipe](cloudflare-workers.md) wires both into one Worker.

## PostgreSQL

A fixed-window counter in PostgreSQL is exact across instances, and an outage surfaces as `"unavailable"`, so `failClosed: true` refuses. It uses the `SqlExecutor` interface from `@makerkit/stack-kit/sql`, so it works with node-postgres, postgres.js and PGlite. Create the table with your migrations:

```sql
CREATE TABLE intake_rate_limit (
  key          text        NOT NULL,
  window_start timestamptz NOT NULL,
  hits         integer     NOT NULL,
  PRIMARY KEY (key, window_start)
);
```

```ts
import type { RateLimitPort } from "@makerkit/public-intake";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

/** Exact fixed-window counts in PostgreSQL; a database error answers "unavailable". */
export function postgresLimiter(
  db: SqlExecutor,
  now: () => Date = () => new Date(),
): RateLimitPort {
  return {
    async consume({ key, limit, windowSeconds }) {
      const span = windowSeconds * 1000;
      const windowStart = new Date(Math.floor(now().getTime() / span) * span);
      try {
        // one statement: concurrent requests serialize on the row, so no count is lost
        const { rows } = await db.query<{ hits: number }>(
          `INSERT INTO intake_rate_limit (key, window_start, hits)
           VALUES ($1, $2, 1)
           ON CONFLICT (key, window_start)
           DO UPDATE SET hits = intake_rate_limit.hits + 1
           RETURNING hits`,
          [`${windowSeconds}:${key}`, windowStart.toISOString()],
        );
        const hits = rows[0]?.hits ?? Number.POSITIVE_INFINITY;
        return hits <= limit ? "allowed" : "denied";
      } catch {
        return "unavailable";
      }
    },
  };
}

/** Run from a scheduled job: drops windows older than a day. */
export async function purgeRateLimits(db: SqlExecutor): Promise<void> {
  await db.query(`DELETE FROM intake_rate_limit WHERE window_start < now() - interval '1 day'`, []);
}
```

The window start comes from your clock and is passed as a parameter, so tests can move time and every instance agrees on the boundary. The key includes the window length, so two rules on the same key never share a count.

Don't send IP-based keys to this table: they would be stored, which the per-IP perimeter avoids. Keep `ip:` keys on an ephemeral limiter, as the next section shows.

## Route keys to different limiters

The guard takes one limiter, but you often want two: the approximate, ephemeral one for the per-IP perimeter, and the exact database one for writes. Route by key prefix:

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

/** Sends each key to the limiter registered for its prefix (the text before the first ":"). */
export function routedLimiter(
  routes: Record<string, RateLimitPort>,
  fallback: RateLimitPort,
): RateLimitPort {
  return {
    consume(k) {
      const colon = k.key.indexOf(":");
      const route = colon === -1 ? undefined : routes[k.key.slice(0, colon)];
      return (route ?? fallback).consume(k);
    },
  };
}

// routedLimiter({ ip: workersLimiter(...) }, postgresLimiter(db))
```

## Choose keys

A key decides who shares a budget. Use a prefix per kind of key, so keys can't collide and can be routed:

| Key                        | Limits                         | Where it comes from                  |
| -------------------------- | ------------------------------ | ------------------------------------ |
| `ip:<address or prefix>`   | one network, approximately     | the platform's client IP header      |
| `form:<id>`                | every submission to one target | your database, after the form lookup |
| `session:<claims.session>` | one visitor's token            | the verified token                   |
| `contact-email:<sha256>`   | one email address              | the parsed body, hashed              |

- **Read the client IP from a header your platform sets.** On Cloudflare that is `cf-connecting-ip`. Behind your own proxy, take the address your proxy appended to `x-forwarded-for`, not the first value, which the client controls.
- **Group IPv6 addresses by /64.** One subscriber usually gets a whole /64, so a per-address IPv6 key is trivial to rotate:

```ts
/** The per-IP limiter key: the full IPv4 address, or the /64 prefix of an IPv6 address. */
export function ipKey(address: string | null): string {
  if (!address) return "ip:unknown";
  // IPv4, including the IPv4-mapped IPv6 form ::ffff:203.0.113.7
  if (address.includes(".")) return `ip:${address.slice(address.lastIndexOf(":") + 1)}`;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
    : left;
  return `ip:${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().padStart(4, "0"))
    .join(":")}::/64`;
}

// ipKey("2001:db8:85a3::8a2e:370:7334") === "ip:2001:0db8:85a3:0000::/64"
```

- **Key exact limits on verified values.** A key built from a body field the client chose, such as a session id that isn't from the token, lets an attacker give every request a fresh budget.
- **Hash personal data before it becomes a key.** An email address or phone number would otherwise sit in your limiter's storage. See [limit each address](same-site-forms.md#limit-each-address).

## Choose limits

Start from what a person can do, then leave room for retries:

| Limit              | Starting point          | Reason                                                          |
| ------------------ | ----------------------- | --------------------------------------------------------------- |
| per IP (`ingress`) | 60 per minute           | covers offices and mobile carriers that share an address        |
| per session        | 10 per 15 minutes       | a multi-step form with a few retries                            |
| per target         | your expected peak × 10 | stops a flood on one form without capping a successful campaign |
| per email address  | 3 per hour              | a person rarely writes more often                               |

Then watch the `limit_denied` events by key prefix (the [operations recipe](operations.md#tune-limits) shows how) and adjust. A sudden rise on `ip:` keys with no rise on `session:` keys means bots that never got a token.
