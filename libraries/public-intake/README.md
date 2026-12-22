# Makerkit Public Intake

![MakerKit Public Intake · @makerkit/public-intake](../../docs/artwork/public-intake/public-intake-wide.svg)

Accept writes from people who aren't signed in without letting the endpoint be flooded, forged or probed. Typical cases are a waitlist or contact form on your own site, a form embedded on a customer's site, a booking guest page and a feedback widget.

One call, `guard.accept(request, …)`, runs every guard a public write needs, in order:

1. an approximate per-IP limit, before anything else
2. a lookup of the sites allowed to write to the target, refusing unknown or closed targets
3. an `Origin` and `Referer` allowlist
4. a byte cap, counted while the body streams
5. strict JSON with structural bounds, then your schema
6. a short-lived signed request token, bound to the target, a session and the page's origin
7. exact rate limits, which refuse when the limiter is down

It returns the parsed body and the verified token claims, or a refusal. Every refusal gets the same status and body, so a client can't tell which check failed. The one difference is the CORS grant: once a target is found, its refusals carry `Access-Control-Allow-Origin` for a listed site, which a browser needs to read them. Every guard log holds ids and reason codes only, never a body, an IP or a header value.

The library stores nothing and uses only web platform APIs (Web Crypto, Streams, `Request`, `Response`), so it runs unchanged on Cloudflare Workers, Node, Deno, Bun and in browsers. It defines a rate-limit port and adapts Cloudflare Workers rate-limit bindings to it. It ships no limiter of its own.

Public Intake is not authentication and not a CAPTCHA. It makes anonymous writes expensive to abuse and cheap to reject. It doesn't prove who is writing. No single layer makes a public endpoint fully safe: [what it doesn't do](#what-public-intake-doesnt-do) lists the protections you still need from your platform, your app and your operations.

```sh
pnpm add @makerkit/public-intake
```

## First 10 minutes

This path guards a waitlist signup on your own site. The [recipes](#recipes) build up from here to forms embedded on other sites.

### 1. Create a guard

Create one guard per process and reuse it for every request.

- **`secrets` signs request tokens.** Generate at least 32 random bytes, for example with `openssl rand -base64 48`, and keep the value in your secret store.
- **`limiter` is your rate limiter.** On Cloudflare Workers, `workersRateLimiter` adapts the platform's rate-limit bindings. Elsewhere, implement the one-method `RateLimitPort` over the limiter you already run. The [rate-limit recipe](docs/recipes/rate-limits.md) covers both.

<!-- snippet:preamble -->

```ts
import { createIntakeGuard } from "@makerkit/public-intake";
import type { RateLimitPort } from "@makerkit/public-intake";

declare const env: { INTAKE_TOKEN_SECRET: string; INTAKE_TOKEN_SECRET_PREVIOUS?: string };
declare const limiter: RateLimitPort;

const guard = createIntakeGuard({
  // the current secret, then the previous one while you rotate
  secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
  limiter,
  // the approximate per-IP limit applied before anything else
  ingress: { limit: 60, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});
```

### 2. Describe the payload

The guard validates with any [Standard Schema](https://standardschema.dev) validator: a Zod, Valibot or ArkType schema works as is. With Zod, for example, `z.strictObject({ email: z.email().max(254), website: z.string().max(0) })`.

<!-- snippet:preamble -->

```ts
import type { StandardSchemaV1 } from "@standard-schema/spec";

// The honeypot is a field people never see, so it should arrive empty.
type Signup = { email: string; website: string };
declare const signupSchema: StandardSchemaV1<unknown, Signup>;
```

### 3. Guard the route

Pass the request to `accept` and answer a refusal with `refusalResponse`:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

declare function addToWaitlist(email: string): Promise<void>;

export async function joinWaitlist(request: Request, clientIp: string | null): Promise<Response> {
  const signup = await guard.accept(request, {
    clientIp,
    origins: ["https://example.com"], // only your own pages post here
    schema: signupSchema,
    bounds: { maxBytes: 2 * 1024 }, // a signup is tiny: refuse more while it streams
  });
  if (isRefusal(signup)) return refusalResponse(signup);

  // a filled honeypot gets the normal answer, so a bot learns nothing
  if (signup.body.website === "") await addToWaitlist(signup.body.email);
  return Response.json({ status: "received" }, { status: 202 });
}
```

The client sees `{"error":"unavailable"}` with status 413 for a body that is too large, 429 with `Retry-After` for a rate limit, and 400 for everything else. Your log receives one event naming the guard and the reason.

### 4. Test it

`@makerkit/public-intake/testing` gives you a guard with a fake clock, a limiter you can script and the captured log. `request()` builds a request the way a browser on `https://example.com` sends it:

```ts
import { isRefusal } from "@makerkit/public-intake";
import { createTestPublicIntake } from "@makerkit/public-intake/testing";

const intake = createTestPublicIntake();
const join = () =>
  intake.guard.accept(intake.request({ email: "ada@example.com", website: "" }), {
    clientIp: "203.0.113.7",
    origins: ["https://example.com"],
    schema: signupSchema,
  });

intake.setLimiter("denied");
const refused = await join();
// isRefusal(refused) === true
// intake.events[0] is { level: "warn", outcome: "refused", guard: "ingress", reason: "limit_denied" }

void [isRefusal, refused];
```

The [testing recipe](docs/recipes/testing.md) covers expired tokens, limiter outages, oversized and chunked bodies, and asserting that logs never leak input.

## Accept submissions from other sites

A form embedded on a customer's site posts across origins, and anyone can copy its request. Bind each submission to a token your server issued when the form loaded. Each form keeps its own list of allowed sites in your database.

<!-- snippet:preamble -->

```ts
type Submission = { token: string; answers: Record<string, string>; website: string };
declare const submissionSchema: StandardSchemaV1<unknown, Submission>;

/** An open form: its allowed sites, and a revision that changes on publish. */
interface Form {
  id: string;
  tenantId: string;
  revision: string;
  origins: string[];
}
declare function findOpenForm(formId: string): Promise<Form | null>;
```

The configuration route issues the token. `issue` applies the per-IP limit, looks the form up (`null` or `undefined` is refused like everything else), checks the page's origin against the form's sites, and returns a token bound to that origin, with CORS headers to send it under:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

export async function formConfig(request: Request, formId: string, clientIp: string | null) {
  const issued = await guard.issue(request, {
    clientIp,
    target: () => findOpenForm(formId),
    origins: (form) => form.origins,
    claims: (form) => ({ tenant: form.tenantId, target: form.id, version: form.revision }),
  });
  if (isRefusal(issued)) return refusalResponse(issued);
  return Response.json({ token: issued.token }, { headers: issued.headers });
}
```

The submit route checks the token against the form as your database has it now, so a token from another form, another site or an older revision is refused:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

declare function saveSubmission(row: {
  formId: string;
  session: string;
  answers: Record<string, string>;
  held: boolean;
}): Promise<void>;

export async function submit(request: Request, formId: string, clientIp: string | null) {
  const intake = await guard.accept(request, {
    clientIp,
    target: () => findOpenForm(formId), // after the per-IP limit, before the body is read
    origins: (form) => form.origins,
    schema: submissionSchema,
    token: {
      from: (body) => body.token,
      expect: (form) => ({ tenant: form.tenantId, target: form.id, version: form.revision }),
    },
    limits: ({ claims }) => [{ key: `session:${claims.session}`, limit: 10, windowSeconds: 60 }],
  });
  if (isRefusal(intake)) return refusalResponse(intake); // CORS headers included

  const { body, claims, target: form } = intake;
  const verdict = guard.spamVerdict(claims, { honeypot: body.website !== "" });
  if (verdict !== "reject") {
    await saveSubmission({
      formId: form.id,
      session: claims.session,
      answers: body.answers,
      held: verdict === "hold",
    });
  }
  return Response.json({ status: "received" }, { status: 202, headers: intake.headers });
}
```

The [embedded forms recipe](docs/recipes/embedded-forms.md) adds the CORS preflight, the browser code and idempotent writes.

## What `accept` refuses

| Step         | Refuses                                                                                                                  | Status |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ | ------ |
| per-IP limit | a client IP over the `ingress` rule (fails open when the limiter is down)                                                | 429    |
| target       | a `target` lookup that finds nothing                                                                                     | 400    |
| origin       | an `Origin` not on the list; with no `Origin`, a `Referer` not on the list; neither, unless `requireOriginHeader: false` | 400    |
| size         | a declared `Content-Length` over `bounds.maxBytes`, before reading; a streamed body over it, cancelling the stream       | 413    |
| payload      | invalid UTF-8 or JSON, a payload outside the bounds, a schema rejection, unknown keys                                    | 400    |
| token        | a missing, malformed, forged or expired token, a claim other than `expect`, or a token from another origin               | 400    |
| limits       | a key over its rule; a limiter that is down, unless the rule sets `failClosed: false`                                    | 429    |

- **One response for every refusal.** `refusalResponse` always answers `{"error":"unavailable"}` with `Cache-Control: no-store`, adding `Retry-After` on a 429. Only the guard log records the reason. `REFUSED` is the same generic refusal, for your own checks.
- **CORS headers ride on refusals.** Once the target's sites are known, `accept` and `issue` attach `corsHeaders` to every refusal, so the page can read the refusal and fetch a fresh token. Before that (the per-IP limit and an unknown target) a refusal grants no site. So the grant tells a client one thing: whether the origin it sent is listed for an open target. That is what CORS needs to reveal, and a client that guesses a listed site learns no more than the customer's own page already shows.
- **Origin checks are hygiene, not authentication.** Any client outside a browser can send these headers. When `Origin` is present it decides alone, because browsers send it truthfully on cross-site requests. `Origin: null` and non-web origins such as `blob:` never match. The token is what binds a submission to the page that loaded the form.

Each step is also a method of its own (`ingress`, `checkOrigin`, `readCapped`, `parse`, `verifyToken`, `consume`), for a route that needs a different order. Those return `Refusal | null` or `T | Refusal`, and you attach CORS headers yourself with the second argument of `refusalResponse`.

## What Public Intake doesn't do

Public Intake guards one request at a time, inside your handler, with no storage of its own. Everything below sits outside that boundary. Treat the list as a checklist: each item is a gap the library leaves open on purpose, and full protection needs all of them covered by something else. Even then, a determined attacker with real browsers and many addresses can still get some submissions through. The aim is to make that expensive and visible, not impossible.

### At the edge, before your code runs

| Gap                                                | Why the library can't cover it                                                                                                                 | Cover it with                                                                         |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Network and large HTTP floods (DDoS)               | The per-IP limit runs inside your handler, so every request has already reached you and cost a call to your limiter                            | Your CDN or host's DDoS protection, and WAF rate-limiting rules in front of the route |
| Blocking known-bad networks                        | The library keys limits by IP but never blocks an address, range or country                                                                    | WAF rules, IP reputation lists, bot management at the edge                            |
| Slow or oversized requests before the body is read | Slow uploads and huge headers are handled by the server or platform before `accept` runs, and the byte cap applies only once it reads the body | Your server's or proxy's timeouts and header and body limits                          |
| Transport security                                 | The library never sees TLS                                                                                                                     | HTTPS only, HSTS                                                                      |

### Rate limiting

| Gap                                  | Why the library can't cover it                                                        | Cover it with                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Counting requests                    | `RateLimitPort` is an interface. The library stores no counts                         | Cloudflare rate-limit bindings via `workersRateLimiter`, or your own limiter behind an adapter |
| Exact or long-window limits          | Cloudflare bindings count per location over 10 or 60 seconds, so they are approximate | A limiter with global counts, if you need exact per-hour or per-day caps                       |
| Quotas and billing caps per customer | Rate limits throttle abuse. They don't enforce a plan                                 | [`@makerkit/limits`](../limits/README.md) or your own quota checks                             |
| Trusting the client IP               | `accept` takes whatever `clientIp` you pass                                           | Read it from a header your platform sets (`cf-connecting-ip`), never one the client controls   |

### Bots and spam

| Gap                                 | Why the library can't cover it                                                                                                                    | Cover it with                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Proving a person is present         | The spam verdict is a heuristic: a honeypot, timing, and the burst and duplicate signals you measure. Bots driving real browsers pass all of them | A challenge such as Cloudflare Turnstile on targets that bots pursue (see the [spam recipe](docs/recipes/spam.md#add-a-challenge)) |
| Measuring bursts and duplicates     | `spamVerdict` combines signals but measures only timing                                                                                           | Your route, using your limiter and your stored submissions                                                                         |
| Content moderation                  | The library checks shape and size, never meaning: links, phishing, abuse and spam text pass                                                       | Moderation, a review queue for held submissions, link scanning                                                                     |
| Abuse of what a submission triggers | A valid signup can name someone else's email address, and each one you accept can send mail                                                       | Double opt-in, and a limit on mail per recipient address, not only per sender                                                      |

### Identity, tokens and replay

| Gap                                            | Why the library can't cover it                                                        | Cover it with                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Who is writing                                 | Anonymous by design. A token proves your server served the page, not who filled it in | Sign-in, or email or phone verification, wherever a submission must belong to a person                                              |
| Single-use tokens                              | A token can be replayed until it expires, from the origin it names                    | Writes keyed by `(target, claims.session)`, a per-session limit, and your own used-token record if one submission per token matters |
| Cross-site request forgery on signed-in routes | The origin check is hygiene for anonymous writes. It isn't CSRF protection            | `SameSite` cookies and CSRF tokens on any route that acts on a session cookie                                                       |
| Secret storage and rotation                    | The library takes secrets. It doesn't store, generate or rotate them                  | Your secret store, and the [rotation runbook](docs/recipes/tokens.md#rotate-secrets)                                                |

### The data you keep

| Gap                                   | Why the library can't cover it                                      | Cover it with                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Injection when storing                | The library hands you parsed values and never touches your database | Parameterized queries, and tenant scope derived from server context, never from the body                             |
| Script injection when showing answers | A validated string can still contain HTML or script                 | Encode on output wherever answers are shown, and a Content Security Policy in your admin views                       |
| Files                                 | The library parses JSON only                                        | A separate upload path with type and size checks, and malware scanning                                               |
| Personal data                         | The library never stores or logs answers, but your app does         | Consent, retention limits, deletion on request, encryption at rest                                                   |
| Who can read and review submissions   | Reading and reviewing happen in your signed-in app                  | Your app's authorization                                                                                             |
| The embed script itself               | A customer's page runs whatever your script URL serves              | A locked-down build and release process for that script, and subresource integrity where customers can pin a version |

### Operations

| Gap                                    | Why the library can't cover it                              | Cover it with                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Noticing an attack or a broken limiter | The library emits events but sends them nowhere             | A log sink, metrics and the alerts in the [operations recipe](docs/recipes/operations.md#alert-on-what-matters) |
| Responding to an attack                | The library has no switch to close a form or block a source | A way to pause a form (your `target` lookup returning `null`), and WAF rules you can deploy fast                |

## CORS

`corsHeaders(request, origins)` echoes the request's `Origin` when it is on the list, exposes `Retry-After` to the page, and always sets `Vary: Origin`. `refusalResponse` sets `Vary: Origin` on every refusal too, with or without a grant, and keeps any `vary` you add, so the header itself never tells a prober whether a target exists. `preflightResponse(request, origins, options?)` answers an `OPTIONS` preflight: 204 with the grant for a listed site, the generic refusal otherwise. It defaults to `POST`, `content-type` and a 600-second cache. Pass an empty list for an unknown or closed target.

## Payload bounds

`accept` merges `bounds` over `DEFAULT_PAYLOAD_BOUNDS`. `maxBytes` caps the streamed body and the parsed payload alike:

| Bound             | Default | Counts                                        |
| ----------------- | ------- | --------------------------------------------- |
| `maxBytes`        | 32 KB   | UTF-8 bytes of the whole body                 |
| `maxStringLength` | 4,000   | characters (code points) in any string or key |
| `maxKeys`         | 64      | keys in any one object                        |
| `maxDepth`        | 6       | nested objects and arrays (`{}` is depth 1)   |
| `maxArrayItems`   | 256     | items in any one array                        |

The bounds run before your schema, so a validator never walks an oversized value. Validation is synchronous, so a schema that validates asynchronously is refused.

Unknown keys are refused even when your schema would strip them. A plain `z.object`, for example, drops unknown keys silently. To do this, every key of every input object must survive into the validated output, which has two consequences:

- A schema that passes unknown keys through (`z.looseObject`) keeps them, so use strict or stripping object schemas.
- A transform that renames keys is refused.

## Request tokens

A token is `base64url(claims).base64url(HMAC-SHA-256)` over the claims with their keys sorted. It carries `tenant`, `target`, `version`, `session` and `origin`, any extra claims you add, and the `iat` and `exp` the guard stamps in epoch milliseconds.

- **Issuing.** `issue` takes the origin from the request and a fresh random `session` unless you pass one. `mintToken` does the same for the session and takes the origin from you, for a page your server renders. Tokens last `tokenTtlSeconds`, 15 minutes by default.
- **Verification.** `accept` checks the signature in constant time, then the expiry against the guard's clock, then every claim in `expect`, then that the token's origin is the request's. A claim passed as `undefined` is a mismatch, never a wildcard. Your claims type `C` is trusted as declared: the guard checks the values you expect, not the shape of extra claims, so read custom claims you didn't put in `expect` as data your server signed, not as validated input.
- **Rotation.** Tokens signed with either secret verify, so a rotation doesn't break forms already open in respondents' browsers.
- **Replay.** A token can be replayed until it expires. Limit each session and make writes idempotent.

The [tokens recipe](docs/recipes/tokens.md) covers custom claims, choosing a lifetime, rotating secrets and multi-step submissions.

## Rate limits

`RateLimitPort` is one method your app implements over its own limiter. It answers `"allowed"`, `"denied"` or `"unavailable"`, and a thrown error counts as `"unavailable"`. The library ships no limiter, only `workersRateLimiter`, which adapts Cloudflare Workers rate-limit bindings to the port.

- **The per-IP limit fails open.** It is the approximate perimeter, and a limiter outage must not take down every form. `accept` keys it with `ipKey(clientIp)`, which drops a port or brackets, keys IPv4-mapped IPv6 addresses as IPv4, groups other IPv6 addresses by /64, and gives a missing or malformed address one shared key. A /64 is still coarse: a client holding a /48 can rotate through 65,536 of them, which is why exact limits key on verified values instead.
- **`limits` fail closed by default.** They protect a write, so a limiter outage refuses. Set `failClosed: false` on a rule to let it degrade instead.
- **Fail-open runs** emit a `degraded` warning, so a limiter that has stopped working is visible.

The guard never logs a key. `sha256Key(prefix, value)` hashes a value, such as an email address, that your limiter's storage shouldn't hold as it is. The [rate-limit recipe](docs/recipes/rate-limits.md) covers adapters and choosing keys and limits.

## Spam

`guard.spamVerdict(claims, signals)` classifies a submission. It never fingerprints anyone, stores an IP or sets a cookie. It times the submission with the guard's clock, from when the token was issued:

| Signals                                                               | Verdict  |
| --------------------------------------------------------------------- | -------- |
| `honeypot`: the hidden field is filled                                | `reject` |
| under `SPAM_MIN_MS_SINCE_ISSUE` (2,000 ms) since the token was issued | `hold`   |
| `burst` or `duplicate`, which your route measures                     | `hold`   |
| none of the above                                                     | `accept` |

Answer a `reject` as if it had been accepted, so a bot learns nothing. Keep `hold` submissions out of your counts until a person reviews them. The pure `spamVerdict(signals)` takes the same signals with the interval measured by you. The [spam recipe](docs/recipes/spam.md) shows how to measure bursts and duplicates and how to run a review queue.

## Logs

`log` receives a `GuardEvent` at `warn` level: exactly one per refusal (`outcome: "refused"`), and one each time a fail-open limiter can't answer (`outcome: "degraded"`). An event holds only the guard name, an outcome, a reason code and, for a token whose signature verified, its `tenant` and `target`. The type has no field that could carry a body, an answer, an IP, a user agent or a header value. A logger that throws or rejects never turns a refusal into an error.

The [operations recipe](docs/recipes/operations.md) turns events into metrics and alerts.

## Errors

Respondent input never throws: it is refused. A wiring mistake throws `PublicIntakeError` with code `INVALID_INPUT` and `details: { path, reason }`. Examples:

- a secret under 32 bytes
- a TTL or rate-limit rule that isn't a positive integer
- an empty limiter key
- a `token.expect` without `tenant`, `target` and `version`, or a `token` key that is present but `undefined`
- an `origins`, `expect` or `claims` function without a `target` lookup, or a `target` that isn't a function
- a payload bound that isn't a non-negative integer (an `undefined` bound keeps its default)

These are checked before any guard runs, so a miswired route fails on its first request. An `expect` function is the exception: it reads the target, so it runs after the body is parsed. If it returns a missing id, say from a `null` column, that one target answers 500 while others answer 400. Keep the ids non-null in your schema.

TypeScript reports an `expect` that leaves out `tenant`, `target` or `version` against the last overload, as "'token' does not exist in type 'AcceptOptions'". Check the three ids first when you see that error.

- invalid claims at mint
- a clock that returns an invalid date
- a request whose body was already read

`details` never holds the value, so a secret never reaches an error report. A `target` lookup, `origins`, `expect` or `limits` function that throws passes its error through.

```ts
import { isPublicIntakeError } from "@makerkit/public-intake";

try {
  createIntakeGuard({
    secrets: ["too-short"],
    limiter: { consume: async () => "allowed" },
    ingress: { limit: 60, windowSeconds: 60 },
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

| Recipe                                                    | Covers                                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [Forms on your own site](docs/recipes/same-site-forms.md) | Contact and waitlist forms, a honeypot, per-address limits, and a token to catch instant submissions.                     |
| [Embedded forms](docs/recipes/embedded-forms.md)          | A form on a customer's site: the configuration route, CORS preflight, browser code, and the submit route.                 |
| [Rate limits](docs/recipes/rate-limits.md)                | The port, the Cloudflare Workers adapter, adapting another limiter, choosing keys and limits.                             |
| [Spam](docs/recipes/spam.md)                              | Honeypot markup, burst and duplicate detection, a review queue for held submissions, and adding a challenge.              |
| [Tokens and sessions](docs/recipes/tokens.md)             | Custom claims, choosing a lifetime, rotating secrets, multi-step submissions, and idempotent writes under replay.         |
| [Cloudflare Workers](docs/recipes/cloudflare-workers.md)  | A complete Worker with rate-limit bindings, secrets and CORS.                                                             |
| [Testing](docs/recipes/testing.md)                        | Route tests with the fake clock, scripted limiter and test requests, hostile bodies, and asserting logs never leak input. |
| [Operations](docs/recipes/operations.md)                  | Metrics and alerts from guard events, secret rotation, and tuning limits from production data.                            |

## Where this library departs from the Stack conventions

- **Results are `T | Refusal`, not a `{ status }` union.** A refusal is deliberately opaque, so a `status` field naming the failed check would leak it. `isRefusal` tells them apart, including across two loaded copies of the package.
- **`createIntakeGuard`, not `createPublicIntake`.** It returns a set of request guards, not a tenant-scoped service, so there is no `forTenant`.
- **No storage and no `./postgres` entry.** Rate limiting is a port, and platform limiters such as Cloudflare's do the counting. So `createTestPublicIntake` scripts the limiter instead of running migrations on PGlite.
- **Seconds for `tokenTtlSeconds` and `windowSeconds`.** They match `Retry-After` and the period units of platform rate limiters.
- **`iat` and `exp` are epoch milliseconds, not ISO strings.** They are compact claims inside a signed token, and the spam verdict compares milliseconds.
- **The clock defaults to the host clock.** The library has no database to supply one.
