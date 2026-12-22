# Cloudflare Workers

Run the [embedded forms](embedded-forms.md) routes as one Worker. Cloudflare's rate-limit bindings do the counting, Workers secrets hold the token keys, and the library needs no Node compatibility flags: it uses only Web Crypto, Streams, `Request` and `Response`.

<!-- snippet:types @cloudflare/workers-types -->

## Configure the Worker

Declare one rate-limit binding per rule your code uses. The binding's `limit` and `period` must match the rule's `limit` and `windowSeconds`, because `workersRateLimiter` finds the binding by those values:

```jsonc
// wrangler.jsonc
{
  "name": "intake",
  "main": "src/worker.ts",
  "compatibility_date": "2026-12-01",
  "ratelimits": [
    // the per-IP perimeter (the guard's `ingress` rule)
    { "name": "INTAKE_PER_IP", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } },
    // the exact limits the submit route's `limits` returns
    { "name": "INTAKE_PER_FORM", "namespace_id": "1002", "simple": { "limit": 600, "period": 60 } },
    {
      "name": "INTAKE_PER_SESSION",
      "namespace_id": "1003",
      "simple": { "limit": 10, "period": 60 },
    },
  ],
}
```

Set the token secrets with Wrangler. Generate each one with at least 32 random bytes:

```sh
openssl rand -base64 48 | npx wrangler secret put INTAKE_TOKEN_SECRET
```

During a rotation, also set `INTAKE_TOKEN_SECRET_PREVIOUS`, as the [tokens recipe](tokens.md#rotate-secrets) describes.

## Wire the guard

The Worker reuses the routes from the [embedded forms recipe](embedded-forms.md), with the guard passed in as the first argument.

<!-- snippet:preamble -->

```ts
import type { IntakeGuard } from "@makerkit/public-intake";

interface Env {
  INTAKE_TOKEN_SECRET: string;
  INTAKE_TOKEN_SECRET_PREVIOUS?: string;
  INTAKE_PER_IP: RateLimit;
  INTAKE_PER_FORM: RateLimit;
  INTAKE_PER_SESSION: RateLimit;
}

type Route = (
  guard: IntakeGuard,
  request: Request,
  formId: string,
  clientIp: string | null,
) => Promise<Response>;
declare const formConfig: Route;
declare const submit: Route;
declare function submitPreflight(request: Request, formId: string): Promise<Response>;
```

Create the guard once per isolate rather than per request: it imports the HMAC keys once and reuses them. Bindings and secrets live on `env`, so build the guard on first use and keep it while `env` stays the same:

```ts
import {
  createIntakeGuard,
  REFUSED,
  refusalResponse,
  workersRateLimiter,
} from "@makerkit/public-intake";

const guards = new WeakMap<Env, IntakeGuard>();

function guardFor(env: Env): IntakeGuard {
  let guard = guards.get(env);
  if (!guard) {
    guard = createIntakeGuard({
      secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
      limiter: workersRateLimiter({
        "60/60": env.INTAKE_PER_IP,
        "600/60": env.INTAKE_PER_FORM,
        "10/60": env.INTAKE_PER_SESSION,
      }),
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
    // set by Cloudflare's edge; a client can't spoof it
    const clientIp = request.headers.get("cf-connecting-ip");

    if (action === "config" && request.method === "GET") {
      return formConfig(guardFor(env), request, formId, clientIp);
    }
    if (action === "submit" && request.method === "OPTIONS") {
      return submitPreflight(request, formId);
    }
    if (action === "submit" && request.method === "POST") {
      return submit(guardFor(env), request, formId, clientIp);
    }
    return refusalResponse(REFUSED);
  },
} satisfies ExportedHandler<Env>;
```

Unknown paths and methods get the same generic refusal as everything else, so the Worker reveals nothing about its routes.

## Check the bindings after a deploy

A rule whose `limit/windowSeconds` has no binding answers `"unavailable"`. The per-IP rule then logs a `degraded` event on every request, and a write limit refuses every submission. Both show up at once in Workers Logs: filter on `outcome = "degraded"` or `reason = "limiter_unavailable"` after each deploy that touches `wrangler.jsonc` or the rules in your routes.
