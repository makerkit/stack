# Makerkit Public Intake

Accept anonymous writes from other sites without letting them flood, forge or probe your app. Typical cases are a form embedded on a customer's site, a booking guest page, a contact widget and a waitlist. The library guards one request at a time:

- caps the body size while it streams
- bounds and validates the JSON payload
- checks `Origin` and `Referer`
- verifies a short-lived signed request token
- applies rate limits
- classifies spam

Every refusal looks the same to the client, and every guard log carries ids only.

It stores nothing and depends only on web platform APIs (Web Crypto, Streams, `Request`, `Response`), so it runs unchanged on Cloudflare Workers, Node and in browsers. Your app supplies the rate limiter, the storage and the routes.

```sh
pnpm add @makerkit/public-intake
```

The later examples reuse this `guard`. `limiter` is your rate limiter (see [Rate limits](#rate-limits)) and `submitSchema` is any [Standard Schema](https://standardschema.dev) validator, such as a Zod, Valibot or ArkType schema.

<!-- snippet:preamble -->

```ts
import { createIntakeGuard } from "@makerkit/public-intake";
import type { RateLimitPort } from "@makerkit/public-intake";
import type { StandardSchemaV1 } from "@standard-schema/spec";

declare const env: { INTAKE_TOKEN_SECRET: string; INTAKE_TOKEN_SECRET_PREVIOUS?: string };
declare const limiter: RateLimitPort;
declare const submitSchema: StandardSchemaV1<
  unknown,
  { token: string; answers: Record<string, string>; website: string }
>;

const guard = createIntakeGuard({
  // current, then previous during a rotation; each at least 32 bytes
  secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
  tokenTtlSeconds: 15 * 60,
  limiter,
  // the approximate per-IP perimeter that `ingress` applies
  ingress: { limit: 30, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});
```

## Issue a request token

The page that renders your form first asks your server for its configuration. Answer that request with a token bound to the tenant, the target being written, its version, a fresh session and the origin of the page:

```ts
import { refusalResponse, requestOrigin } from "@makerkit/public-intake";

const allowedOrigins = ["https://customer.example"];

export async function config(request: Request): Promise<Response> {
  const refused = guard.checkOrigin(request, allowedOrigins, { requireHeader: true });
  if (refused) return refusalResponse(refused);

  const token = await guard.mintToken({
    tenant: "org_1",
    target: "form_1",
    version: "revision_3",
    session: crypto.randomUUID(),
    // the origin `checkOrigin` matched, spelled as `verifyToken` will compare it
    origin: requestOrigin(request) ?? "",
  });
  return Response.json({ token });
}
```

`tenant`, `target`, `version` and `session` follow the Stack ID rule. `origin` must be a bare `scheme://host[:port]` origin, as `requestOrigin` returns it. You may add claims of your own (strings, finite numbers, booleans or `null`) by passing a type that extends `TokenClaims`, for example `guard.mintToken<MyClaims>(...)`. The guard sets `iat` and `exp` itself, in epoch milliseconds, from its clock and `tokenTtlSeconds`.

## Guard a submission

Run the guards in this order. Each one returns either its result or a `Refusal`. Answer every refusal with `refusalResponse`:

```ts
import {
  DEFAULT_PAYLOAD_BOUNDS,
  isRefusal,
  refusalResponse,
  requestOrigin,
  spamVerdict,
} from "@makerkit/public-intake";

declare function isDuplicate(target: string, answers: Record<string, string>): Promise<boolean>;
declare function save(o: { target: string; session: string; held: boolean }): Promise<void>;

const allowedOrigins = ["https://customer.example"];

export async function submit(request: Request, clientIp: string | null): Promise<Response> {
  // 1. before the body is read: an approximate per-IP limit that fails open
  const perimeter = await guard.ingress(request, clientIp ?? "unknown-ip");
  if (perimeter) return refusalResponse(perimeter);

  // 2. hygiene, not authentication
  const wrongOrigin = guard.checkOrigin(request, allowedOrigins, { requireHeader: true });
  if (wrongOrigin) return refusalResponse(wrongOrigin);

  // 3. at most 32 KB, counted as it streams
  const raw = await guard.readCapped(request, DEFAULT_PAYLOAD_BOUNDS.maxBytes);
  if (isRefusal(raw)) return refusalResponse(raw);

  // 4. strict UTF-8 and JSON, structural bounds, then your schema
  const body = guard.parse(raw, submitSchema, DEFAULT_PAYLOAD_BOUNDS);
  if (isRefusal(body)) return refusalResponse(body);

  // 5. the token must be ours, unexpired, and bound to this target and origin
  const claims = await guard.verifyToken(body.token, {
    target: "form_1",
    origin: requestOrigin(request) ?? "",
  });
  if (isRefusal(claims)) return refusalResponse(claims);

  // 6. exact limits for a write fail closed
  for (const key of [`target:${claims.target}`, `token:${body.token}`]) {
    const limited = await guard.consume({ key, limit: 20, windowSeconds: 60, failClosed: true });
    if (limited) return refusalResponse(limited);
  }

  // 7. spam: a filled honeypot is answered as if accepted and never stored
  const verdict = spamVerdict({
    honeypot: body.website !== "",
    msSinceIssue: Date.now() - claims.iat,
    burst: false,
    duplicate: await isDuplicate(claims.target, body.answers),
  });
  if (verdict !== "reject") {
    await save({ target: claims.target, session: claims.session, held: verdict === "hold" });
  }
  return Response.json({ status: "received" }, { status: 202 });
}
```

Bind every write to `claims.session`, not to an id from the body. Load the record by its id **and** the token's session, so a respondent can never write to someone else's in-progress submission.

## What each guard refuses

| Guard         | Refuses                                                                                                          | Status |
| ------------- | ---------------------------------------------------------------------------------------------------------------- | ------ |
| `ingress`     | a key over its per-IP limit                                                                                      | 429    |
| `checkOrigin` | an `Origin` not on the list; with no `Origin`, a `Referer` not on the list; neither, when `requireHeader` is set | 400    |
| `readCapped`  | a declared `Content-Length` over the cap, before reading; a streamed body over the cap, cancelling the stream    | 413    |
| `parse`       | invalid UTF-8 or JSON, a payload outside the bounds, a schema rejection, unknown keys                            | 400    |
| `verifyToken` | a malformed, forged, expired or mismatched token                                                                 | 400    |
| `consume`     | a key over its limit; when `failClosed` is set, a limiter that is down                                           | 429    |

`refusalResponse` always answers `{"error":"unavailable"}` with `Cache-Control: no-store`, adding `Retry-After` on a 429. A refusal never says which check failed or whether anything exists. A wrong session, a wrong target, an expired token and a forged token return the same frozen `Refusal`. Only the guard log records the reason. Pass your CORS headers as the second argument. They can't override the content type, caching or `Retry-After`.

`checkOrigin` is hygiene, not authentication: any client outside a browser can send these headers. When `Origin` is present it decides alone, because browsers send it truthfully on cross-site requests. `Origin: null` and non-web origins such as `blob:` never match. The token is what binds a submission to the page that loaded the form.

## Payload bounds

`DEFAULT_PAYLOAD_BOUNDS` allows these limits. Spread it to change one:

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

A token is `base64url(claims).base64url(HMAC-SHA-256)` over the claims with their keys sorted.

- **Rotation.** Pass the new secret first and the old one second. Tokens signed with either secret verify, so a rotation doesn't break forms already open in respondents' browsers. Drop the old secret once `tokenTtlSeconds` has passed.
- **Comparison.** Signatures are compared in constant time by Web Crypto, and the claims are read only after a signature verifies.
- **Spelling.** Each token has exactly one valid spelling, so a per-token rate limit keyed by the token string can't be dodged by re-encoding it.
- **Expectations.** `verifyToken(token, expect)` compares every key you pass. A key passed as `undefined` is a mismatch, never a wildcard: a missing cookie can't silently drop the session binding.
- **Replay.** Within its lifetime, a token can be replayed. Limit each token with `consume` and make your writes idempotent.

## Rate limits

`RateLimitPort` is one method your app implements over its own limiter, such as a Cloudflare rate-limit binding, Redis or a Postgres counter:

```ts
import type { RateLimitPort } from "@makerkit/public-intake";

declare function countAndCheck(key: string, limit: number, windowSeconds: number): Promise<boolean>;

export const postgresLimiter: RateLimitPort = {
  async consume({ key, limit, windowSeconds }) {
    try {
      return (await countAndCheck(key, limit, windowSeconds)) ? "allowed" : "denied";
    } catch {
      return "unavailable";
    }
  },
};
```

`"unavailable"`, or a thrown error, means the limiter could not answer:

- **`ingress`** always fails open. It is the approximate perimeter, and an outage must not take down reads.
- **`consume`** refuses when you pass `failClosed: true`. Use that for the exact limits that protect a write.
- **Fail-open runs** emit a `degraded` warning, so a limiter that has stopped working is visible.

Use the client IP only as the limiter key: the guard never logs a key. A key must be non-empty, so give `ingress` a shared fallback key when your platform reports no client IP.

## Spam

`spamVerdict` is a pure function of signals your route measures. It never fingerprints, stores an IP or sets a cookie:

| Signals                                                               | Verdict  |
| --------------------------------------------------------------------- | -------- |
| the honeypot field is filled                                          | `reject` |
| under `SPAM_MIN_MS_SINCE_ISSUE` (2,000 ms) since the token was issued | `hold`   |
| a burst on the target, or duplicate content                           | `hold`   |
| an interval that is negative, `NaN` or infinite                       | `hold`   |
| none of the above                                                     | `accept` |

Answer a `reject` as if it had been accepted, so a bot learns nothing. Keep `hold` submissions out of your counts until a person reviews them.

## Logs

`log` receives a `GuardEvent` at `warn` level: exactly one per refusal (`outcome: "refused"`), and one per fail-open limiter outage (`outcome: "degraded"`). An event holds only the guard name, an outcome, a reason code and, for a token whose signature verified, its `tenant` and `target`. The type has no field that could carry a body, an answer, an IP, a user agent or a header value. A logger that throws or rejects never turns a refusal into an error.

## Invalid input

Respondent input never throws: it is refused. A wiring mistake throws `PublicIntakeError` with code `INVALID_INPUT` and `details: { path, reason }`. Examples are a secret under 32 bytes, a non-positive TTL or rate-limit rule, an empty limiter key, invalid claims at mint, an invalid clock, or `ingress` called after the body was read. `details` never holds the value, so a secret never reaches an error report.

```ts
import { isPublicIntakeError } from "@makerkit/public-intake";

try {
  createIntakeGuard({
    secrets: ["too-short"],
    tokenTtlSeconds: 900,
    limiter,
    ingress: { limit: 30, windowSeconds: 60 },
    log: () => undefined,
  });
} catch (error) {
  if (isPublicIntakeError(error, "INVALID_INPUT")) {
    console.error(error.details); // { path: "secrets[0]", reason: "shorter_than_32_bytes" }
  }
}
```

## Testing

`createTestPublicIntake` from `@makerkit/public-intake/testing` returns a guard wired to a fake clock, a limiter you can script and a captured log. No database is involved.

<!-- snippet:reset -->

```ts
import { isRefusal } from "@makerkit/public-intake";
import { createTestPublicIntake } from "@makerkit/public-intake/testing";

const { guard, clock, events, setLimiter } = createTestPublicIntake();

const token = await guard.mintToken({
  tenant: "org_1",
  target: "form_1",
  version: "revision_3",
  session: "session_1",
  origin: "https://customer.example",
});
clock.advance(16 * 60 * 1000);
const expired = await guard.verifyToken(token, { target: "form_1" });
// isRefusal(expired) === true, and events holds one "token_expired" event

setLimiter("unavailable");
const refused = await guard.consume({
  key: "form_1",
  limit: 5,
  windowSeconds: 60,
  failClosed: true,
});
// isRefusal(refused) === true

void [isRefusal, expired, refused, events];
```

## Where this library departs from the Stack conventions

- **Results are `T | Refusal`, not a `{ status }` union.** Every route chains the guards with an early return. Wrapping each success in `{ status: "ok", value }` would add an unwrap to every step. A refusal is deliberately opaque, so a `status` field would leak which check failed. `isRefusal` tells them apart, including across two loaded copies of the package.
- **`createIntakeGuard`, not `createPublicIntake`.** It returns a set of request guards, not a tenant-scoped service, so there is no `forTenant`.
- **Seconds for `tokenTtlSeconds` and `windowSeconds`.** They match `Retry-After` and the period units of platform rate limiters.
- **`iat` and `exp` are epoch milliseconds, not ISO strings.** They are compact claims inside a signed token, and `spamVerdict` compares milliseconds.
- **The clock defaults to the host clock.** The library has no database to supply one.
