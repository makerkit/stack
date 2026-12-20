# Cloudflare Workers

Run the [embedded forms](embedded-forms.md) routes as one Worker:

- a rate-limit binding guards the per-IP perimeter
- PostgreSQL holds the exact limits that refuse during an outage
- Workers secrets hold the token keys

The library needs no Node compatibility flags: it uses only Web Crypto, Streams, `Request` and `Response`.

<!-- snippet:types @cloudflare/workers-types -->

## Configure the Worker

```jsonc
// wrangler.jsonc
{
  "name": "intake",
  "main": "src/worker.ts",
  "compatibility_date": "2026-12-01",
  "ratelimits": [
    // the per-IP perimeter: approximate, counted per Cloudflare location
    { "name": "INTAKE_PER_IP", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } },
  ],
  // hourly: delete old PostgreSQL rate-limit windows
  "triggers": { "crons": ["17 * * * *"] },
  "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<your Hyperdrive id>" }],
}
```

Set the token secrets with Wrangler. Generate each one with at least 32 random bytes:

```sh
openssl rand -base64 48 | npx wrangler secret put INTAKE_TOKEN_SECRET
```

During a rotation, also set `INTAKE_TOKEN_SECRET_PREVIOUS`, as the [tokens recipe](tokens.md#rotate-secrets) describes.

## Wire the guard

The Worker reuses three pieces from other recipes:

- `workersLimiter`, `postgresLimiter` and `routedLimiter` from the [rate-limit recipe](rate-limits.md)
- `formConfig`, `submitPreflight` and `submit` from the [embedded forms recipe](embedded-forms.md), each taking the guard as its first argument
- `databaseFor`, your app's way to open a `SqlExecutor` over Hyperdrive, for example with `fromPg` from `@makerkit/stack-kit/sql/pg`

<!-- snippet:preamble -->

```ts
import type { IntakeGuard, RateLimitPort } from "@makerkit/public-intake";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

interface Env {
  INTAKE_TOKEN_SECRET: string;
  INTAKE_TOKEN_SECRET_PREVIOUS?: string;
  INTAKE_PER_IP: RateLimit;
  HYPERDRIVE: Hyperdrive;
}

declare function workersLimiter(bindings: Record<string, RateLimit>): RateLimitPort;
declare function postgresLimiter(db: SqlExecutor): RateLimitPort;
declare function routedLimiter(
  routes: Record<string, RateLimitPort>,
  fallback: RateLimitPort,
): RateLimitPort;
declare function databaseFor(env: Env): SqlExecutor;
declare function purgeRateLimits(db: SqlExecutor): Promise<void>;

type Route = (
  guard: IntakeGuard,
  request: Request,
  formId: string,
  clientIp: string | null,
) => Promise<Response>;
declare const formConfig: Route;
declare const submitPreflight: Route;
declare const submit: Route;
```

Create the guard once per isolate rather than per request: it imports the HMAC keys once and reuses them. Bindings and secrets live on `env`, so build the guard on first use and keep it while `env` stays the same:

```ts
import { createIntakeGuard, REFUSED, refusalResponse } from "@makerkit/public-intake";

const guards = new WeakMap<Env, IntakeGuard>();

function guardFor(env: Env): IntakeGuard {
  let guard = guards.get(env);
  if (!guard) {
    guard = createIntakeGuard({
      secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
      tokenTtlSeconds: 15 * 60,
      // ip: keys go to the binding; form: and session: keys to PostgreSQL
      limiter: routedLimiter(
        { ip: workersLimiter({ "60/60": env.INTAKE_PER_IP }) },
        postgresLimiter(databaseFor(env)),
      ),
      ingress: { limit: 60, windowSeconds: 60 },
      // log the object itself: Workers Logs indexes its fields for filtering by guard and reason
      log: (event) => console.warn(event),
    });
    guards.set(env, guard);
  }
  return guard;
}

const ROUTE = /^\/forms\/([^/]{1,255})\/(config|submit)$/;

export default {
  async fetch(request, env): Promise<Response> {
    const match = ROUTE.exec(new URL(request.url).pathname);
    if (!match) return refusalResponse(REFUSED);
    const [, formId = "", action] = match;
    const guard = guardFor(env);
    // set by Cloudflare's edge; a client can't spoof it
    const clientIp = request.headers.get("cf-connecting-ip");

    if (action === "config" && request.method === "GET") {
      return formConfig(guard, request, formId, clientIp);
    }
    if (action === "submit" && request.method === "OPTIONS") {
      return submitPreflight(guard, request, formId, clientIp);
    }
    if (action === "submit" && request.method === "POST") {
      return submit(guard, request, formId, clientIp);
    }
    return refusalResponse(REFUSED);
  },

  // the cron trigger: the PostgreSQL limiter keeps one row per key and window
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(purgeRateLimits(databaseFor(env)));
  },
} satisfies ExportedHandler<Env>;
```

Unknown paths and methods get the same generic refusal as everything else, so the Worker reveals nothing about its routes.
