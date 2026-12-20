# Makerkit Public Intake

Accept writes from people who aren't signed in without letting the endpoint be flooded, forged or probed. Typical cases are a waitlist or contact form on your own site, a form embedded on a customer's site, a booking guest page and a feedback widget.

Each request passes through a fixed set of guards:

- an approximate per-IP limit, before the body is read
- an `Origin` and `Referer` allowlist
- a byte cap, counted while the body streams
- strict JSON with structural bounds, then your schema
- a short-lived signed request token that binds the submission to one target, session and origin
- exact rate limits per target and per session, which refuse when the limiter is down
- a spam verdict from a honeypot, the time since the form loaded, bursts and duplicates

Every refusal gets the same response, so a client can't tell which check failed or whether anything exists. Every guard log holds ids and reason codes only, never a body, an IP or a header value.

The library stores nothing and uses only web platform APIs (Web Crypto, Streams, `Request`, `Response`), so it runs unchanged on Cloudflare Workers, Node, Deno, Bun and in browsers. Your app supplies the routes, the storage and the rate limiter.

Public Intake is not authentication and not a CAPTCHA. It makes anonymous writes expensive to abuse and cheap to reject. It doesn't prove who is writing.

```sh
pnpm add @makerkit/public-intake
```

## First 10 minutes

This path guards a waitlist signup on your own site. The [recipes](#recipes) build up from here to cross-site embedded forms.

### 1. Create a guard

Create one guard per process and reuse it for every request. `secrets` signs request tokens: generate at least 32 random bytes, for example with `openssl rand -base64 48`, and keep the value in your secret store. `limiter` adapts your rate limiter. The [rate-limit recipe](docs/recipes/rate-limits.md) has adapters for Cloudflare Workers, PostgreSQL and a single process.

<!-- snippet:preamble -->

```ts
import { createIntakeGuard } from "@makerkit/public-intake";
import type { RateLimitPort } from "@makerkit/public-intake";

declare const env: { INTAKE_TOKEN_SECRET: string; INTAKE_TOKEN_SECRET_PREVIOUS?: string };
declare const limiter: RateLimitPort;

const guard = createIntakeGuard({
  // the current secret, then the previous one while you rotate
  secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
  tokenTtlSeconds: 15 * 60,
  limiter,
  // the approximate per-IP limit `ingress` applies before reading a body
  ingress: { limit: 30, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});
```

### 2. Describe the payload

`parse` validates with any [Standard Schema](https://standardschema.dev) validator: a Zod, Valibot or ArkType schema works as is. With Zod, for example, `z.strictObject({ email: z.email().max(254), website: z.string().max(0) })`.

<!-- snippet:preamble -->

```ts
import type { StandardSchemaV1 } from "@standard-schema/spec";

// The honeypot is a field people never see, so it should arrive empty.
type Signup = { email: string; website: string };
declare const signupSchema: StandardSchemaV1<unknown, Signup>;
```

### 3. Guard the route

Run the guards in order and answer every refusal with `refusalResponse`. Each guard returns its result or a `Refusal`, and `isRefusal` tells them apart:

```ts
import { DEFAULT_PAYLOAD_BOUNDS, isRefusal, refusalResponse } from "@makerkit/public-intake";

declare function addToWaitlist(email: string): Promise<void>;

export async function joinWaitlist(request: Request, clientIp: string): Promise<Response> {
  // before reading anything: an approximate per-IP limit
  const flooding = await guard.ingress(request, `ip:${clientIp}`);
  if (flooding) return refusalResponse(flooding);

  // only your own pages post here
  const elsewhere = guard.checkOrigin(request, ["https://example.com"], { requireHeader: true });
  if (elsewhere) return refusalResponse(elsewhere);

  // a signup is tiny: refuse anything over 2 KB while it streams
  const raw = await guard.readCapped(request, 2 * 1024);
  if (isRefusal(raw)) return refusalResponse(raw);

  const signup = guard.parse(raw, signupSchema, { ...DEFAULT_PAYLOAD_BOUNDS, maxBytes: 2 * 1024 });
  if (isRefusal(signup)) return refusalResponse(signup);

  // a filled honeypot gets the normal answer, so a bot learns nothing
  if (signup.website === "") await addToWaitlist(signup.email);
  return Response.json({ status: "received" }, { status: 202 });
}
```

The client sees `{"error":"unavailable"}` with status 413 for a body that is too large, 429 with `Retry-After` for a rate limit, and 400 for everything else. Your log receives one event naming the guard and the reason.

### 4. Test it

`@makerkit/public-intake/testing` gives you a guard with a fake clock, a limiter you can script and the captured log. Build `Request` objects as a browser would send them:

<!-- snippet:reset -->

```ts
import { isRefusal } from "@makerkit/public-intake";
import { createTestPublicIntake } from "@makerkit/public-intake/testing";

const { guard, events, setLimiter } = createTestPublicIntake();
const request = () =>
  new Request("https://example.com/waitlist", {
    method: "POST",
    headers: { origin: "https://example.com", "content-type": "application/json" },
    body: JSON.stringify({ email: "ada@example.com", website: "" }),
  });

setLimiter("denied");
const refused = await guard.ingress(request(), "ip:203.0.113.7");
// isRefusal(refused) === true
// events[0] is { level: "warn", outcome: "refused", guard: "ingress", reason: "limit_denied" }

void [isRefusal, refused, events];
```

The [testing recipe](docs/recipes/testing.md) covers expired tokens, limiter outages, oversized and chunked bodies, and asserting that logs never leak input.

## Accept submissions from other sites

A form embedded on a customer's site posts across origins, and anyone can copy its request. Bind each submission to a token your server issued when the form loaded:

1. **Issue a token.** The embedded script fetches its configuration from your server. The response carries a token bound to the tenant, the target being written (a form, a booking page), its version, a fresh session and the page's origin.
2. **Verify it on submit.** The submission sends the token back. `verifyToken` checks the signature, the expiry and every claim you expect.
3. **Limit it.** Exact limits per target and per session refuse when the limiter is down, and `spamVerdict` uses the token's issue time to spot submissions faster than a person.

The [embedded forms recipe](docs/recipes/embedded-forms.md) shows the configuration route, CORS preflight, the browser code and the submit route end to end.

## What each guard refuses

| Guard         | Refuses                                                                                                          | Status |
| ------------- | ---------------------------------------------------------------------------------------------------------------- | ------ |
| `ingress`     | a key over its per-IP limit                                                                                      | 429    |
| `checkOrigin` | an `Origin` not on the list; with no `Origin`, a `Referer` not on the list; neither, when `requireHeader` is set | 400    |
| `readCapped`  | a declared `Content-Length` over the cap, before reading; a streamed body over the cap, cancelling the stream    | 413    |
| `parse`       | invalid UTF-8 or JSON, a payload outside the bounds, a schema rejection, unknown keys                            | 400    |
| `verifyToken` | a malformed, forged, expired or mismatched token                                                                 | 400    |
| `consume`     | a key over its limit; when `failClosed` is set, a limiter that is down                                           | 429    |

- **One response for every refusal.** `refusalResponse` always answers `{"error":"unavailable"}` with `Cache-Control: no-store`, adding `Retry-After` on a 429. A wrong session, a wrong target, an expired token and a forged token return the same frozen `Refusal`. Only the guard log records the reason. Pass your CORS headers as the second argument: they can't override the content type, caching or `Retry-After`.
- **Origin checks are hygiene, not authentication.** Any client outside a browser can send these headers. When `Origin` is present it decides alone, because browsers send it truthfully on cross-site requests. `Origin: null` and non-web origins such as `blob:` never match. The token is what binds a submission to the page that loaded the form.

## Payload bounds

`DEFAULT_PAYLOAD_BOUNDS` allows these limits. Spread it to change one, as the waitlist example does with `maxBytes`:

| Bound             | Default | Counts                                        |
| ----------------- | ------- | --------------------------------------------- |
| `maxBytes`        | 32 KB   | UTF-8 bytes of the whole body                 |
| `maxStringLength` | 4,000   | characters (code points) in any string or key |
| `maxKeys`         | 64      | keys in any one object                        |
| `maxDepth`        | 6       | nested objects and arrays (`{}` is depth 1)   |
| `maxArrayItems`   | 256     | items in any one array                        |

The bounds run before your schema, so a validator never walks an oversized value. `parse` is synchronous and refuses a schema that validates asynchronously.

`parse` refuses unknown keys even when your schema would strip them. A plain `z.object`, for example, drops unknown keys silently. To do this, every key of every input object must survive into the validated output, which has two consequences:

- A schema that passes unknown keys through (`z.looseObject`) keeps them, so use strict or stripping object schemas.
- A transform that renames keys is refused.

## Request tokens

A token is `base64url(claims).base64url(HMAC-SHA-256)` over the claims with their keys sorted. It carries `tenant`, `target`, `version`, `session` and `origin`, any extra claims you add, and the `iat` and `exp` the guard stamps in epoch milliseconds.

- **Verification.** `verifyToken(token, expect)` checks the signature in constant time, then the expiry against the guard's clock, then every key of `expect`. A key passed as `undefined` is a mismatch, never a wildcard.
- **Rotation.** Tokens signed with either secret verify, so a rotation doesn't break forms already open in respondents' browsers.
- **Replay.** A token can be replayed until it expires. Limit each session with `consume` and make writes idempotent.

The [tokens recipe](docs/recipes/tokens.md) covers custom claims, choosing a lifetime, rotating secrets and multi-step submissions.

## Rate limits

`RateLimitPort` is one method your app implements over its own limiter. It answers `"allowed"`, `"denied"` or `"unavailable"`. A thrown error counts as `"unavailable"`.

- **`ingress` fails open.** It is the approximate perimeter, and a limiter outage must not take down reads.
- **`consume` refuses when you pass `failClosed: true`.** Use that for the exact limits that protect a write.
- **Fail-open runs** emit a `degraded` warning, so a limiter that has stopped working is visible.

Use the client IP only as a limiter key: the guard never logs a key. A key must be non-empty, so use a shared fallback key when your platform reports no client IP. The [rate-limit recipe](docs/recipes/rate-limits.md) has adapters and guidance on choosing keys.

## Spam

`spamVerdict` is a pure function of signals your route measures. It never fingerprints anyone, stores an IP or sets a cookie:

| Signals                                                               | Verdict  |
| --------------------------------------------------------------------- | -------- |
| the honeypot field is filled                                          | `reject` |
| under `SPAM_MIN_MS_SINCE_ISSUE` (2,000 ms) since the token was issued | `hold`   |
| a burst on the target, or duplicate content                           | `hold`   |
| an interval that is negative, `NaN` or infinite                       | `hold`   |
| none of the above                                                     | `accept` |

Answer a `reject` as if it had been accepted, so a bot learns nothing. Keep `hold` submissions out of your counts until a person reviews them. The [spam recipe](docs/recipes/spam.md) shows how to measure bursts and duplicates and how to run a review queue.

## Logs

`log` receives a `GuardEvent` at `warn` level: exactly one per refusal (`outcome: "refused"`), and one each time a fail-open limiter can't answer (`outcome: "degraded"`). An event holds only the guard name, an outcome, a reason code and, for a token whose signature verified, its `tenant` and `target`. The type has no field that could carry a body, an answer, an IP, a user agent or a header value. A logger that throws or rejects never turns a refusal into an error.

The [operations recipe](docs/recipes/operations.md) turns events into metrics and alerts.

## Errors

Respondent input never throws: it is refused. A wiring mistake throws `PublicIntakeError` with code `INVALID_INPUT` and `details: { path, reason }`. Examples:

- a secret under 32 bytes
- a TTL or rate-limit rule that isn't a positive integer
- an empty limiter key
- invalid claims at mint
- a clock that returns an invalid date
- `ingress` called after the body was read

`details` never holds the value, so a secret never reaches an error report.

```ts
import { createIntakeGuard, isPublicIntakeError } from "@makerkit/public-intake";

try {
  createIntakeGuard({
    secrets: ["too-short"],
    tokenTtlSeconds: 900,
    limiter: { consume: async () => "allowed" },
    ingress: { limit: 30, windowSeconds: 60 },
    log: () => undefined,
  });
} catch (error) {
  if (isPublicIntakeError(error, "INVALID_INPUT")) {
    console.error(error.details); // { path: "secrets[0]", reason: "shorter_than_32_bytes" }
  }
}
```

## Recipes

Start at the top: each recipe builds on the ones before it.

| Recipe                                                    | Covers                                                                                                                        |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [Forms on your own site](docs/recipes/same-site-forms.md) | Contact and waitlist forms, per-address limits, a honeypot, and adding a token to catch instant submissions.                  |
| [Embedded forms](docs/recipes/embedded-forms.md)          | A form on a customer's site: the configuration route, CORS preflight, browser code, and a submit route with every guard.      |
| [Rate limits](docs/recipes/rate-limits.md)                | Adapters for a single process, Cloudflare Workers and PostgreSQL; choosing keys; when to fail closed.                         |
| [Spam](docs/recipes/spam.md)                              | Honeypot markup, burst and duplicate detection, a review queue for held submissions, and adding a challenge.                  |
| [Tokens and sessions](docs/recipes/tokens.md)             | Custom claims, choosing a lifetime, rotating secrets, multi-step submissions, and idempotent writes under replay.             |
| [Cloudflare Workers](docs/recipes/cloudflare-workers.md)  | A complete Worker with rate-limit bindings, secrets and CORS.                                                                 |
| [Testing](docs/recipes/testing.md)                        | Route tests with the fake clock and scripted limiter, oversized and chunked bodies, and asserting that logs never leak input. |
| [Operations](docs/recipes/operations.md)                  | Metrics and alerts from guard events, secret rotation, and tuning limits from production data.                                |

## Where this library departs from the Stack conventions

- **Results are `T | Refusal`, not a `{ status }` union.** Every route chains the guards with an early return, and wrapping each success in `{ status: "ok", value }` would add an unwrap to every step. A refusal is deliberately opaque, so a `status` field naming the failed check would leak it. `isRefusal` tells them apart, including across two loaded copies of the package.
- **`createIntakeGuard`, not `createPublicIntake`.** It returns a set of request guards, not a tenant-scoped service, so there is no `forTenant`.
- **Seconds for `tokenTtlSeconds` and `windowSeconds`.** They match `Retry-After` and the period units of platform rate limiters.
- **`iat` and `exp` are epoch milliseconds, not ISO strings.** They are compact claims inside a signed token, and `spamVerdict` compares milliseconds.
- **The clock defaults to the host clock.** The library has no database to supply one.
