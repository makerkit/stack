# Embedded forms

Accept submissions from a form that runs on someone else's site: a survey your customer embeds on their pricing page, a booking widget on a clinic's site, a feedback box in a partner's app. The page and your endpoint live on different origins, so this recipe adds CORS, a per-form origin allowlist and a request token on top of the [same-site setup](same-site-forms.md).

The flow has three requests:

1. **Configuration.** The embedded script fetches the form's configuration. Your server checks the page's origin against the form's allowlist and returns a token bound to the form, its current revision, a fresh session and that origin.
2. **Preflight.** The browser asks whether it may `POST` JSON across origins. Your server answers yes only for the form's origins.
3. **Submission.** The script posts the answers with the token. Your server runs every guard and writes the submission under the token's session.

<!-- snippet:lib dom -->

The examples use these values from your application:

<!-- snippet:preamble -->

```ts
import { createIntakeGuard } from "@makerkit/public-intake";
import type { RateLimitPort } from "@makerkit/public-intake";
import type { StandardSchemaV1 } from "@standard-schema/spec";

declare const env: { INTAKE_TOKEN_SECRET: string; INTAKE_TOKEN_SECRET_PREVIOUS?: string };
declare const limiter: RateLimitPort;

const guard = createIntakeGuard({
  secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
  tokenTtlSeconds: 15 * 60,
  limiter,
  ingress: { limit: 60, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});

/** A form a customer embedded, as your database stores it. */
interface EmbeddedForm {
  readonly id: string;
  readonly tenantId: string;
  /** Changes on every publish, so tokens issued for an older revision stop verifying. */
  readonly revision: string;
  readonly status: "open" | "paused" | "closed";
  /** Bare origins, such as "https://customer.example", stored as `new URL(input).origin`. */
  readonly origins: ReadonlyArray<string>;
}

declare function findForm(formId: string): Promise<EmbeddedForm | null>;
```

## Store each form's origins

Each form carries its own allowlist, because each customer embeds it on their own site. Normalize an origin when the customer registers it, so the stored value is exactly what a browser sends:

```ts
/** Turns what a customer typed into the origin a browser sends, or null if it isn't one. */
export function toOrigin(input: string): string | null {
  try {
    const url = new URL(input.includes("://") ? input : `https://${input}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

// toOrigin("Customer.example/pricing") === "https://customer.example"
```

Ask customers for every origin that hosts the form, including `www.` and staging hosts. `https://customer.example` and `https://www.customer.example` are different origins.

## Answer CORS only for the form's origins

The browser lets the embedded script read a response only when it carries `Access-Control-Allow-Origin` with the page's exact origin. Send that header only for an allowed origin, and always send `Vary: Origin` so a cache never serves one site's answer to another:

<!-- snippet:preamble -->

```ts
/** CORS headers for an allowed origin; an unlisted origin gets no grant. */
function corsHeaders(request: Request, form: EmbeddedForm | null): Headers {
  const headers = new Headers({ vary: "Origin" });
  const origin = request.headers.get("origin");
  if (form && origin !== null && form.origins.includes(origin)) {
    headers.set("access-control-allow-origin", origin);
  }
  return headers;
}
```

The guard's `refusalResponse` takes these headers as its second argument. Send them on refusals too: with them, the script can read the refusal and react; without them, the browser hides the response.

## Serve the configuration and a token

The configuration route runs the cheap guards, looks up the form and mints a token. Treat an unknown, paused and closed form the same way: answer with the library's generic `REFUSED`, so nobody can probe which form ids exist.

```ts
import { REFUSED, refusalResponse, requestOrigin } from "@makerkit/public-intake";

export async function formConfig(
  request: Request,
  formId: string,
  clientIp: string | null,
): Promise<Response> {
  const flooding = await guard.ingress(request, clientIp ? `ip:${clientIp}` : "ip:unknown");
  if (flooding) return refusalResponse(flooding);

  const form = await findForm(formId);
  const cors = corsHeaders(request, form);
  if (!form || form.status !== "open") return refusalResponse(REFUSED, cors);

  const elsewhere = guard.checkOrigin(request, form.origins, { requireHeader: true });
  if (elsewhere) return refusalResponse(elsewhere, cors);

  const token = await guard.mintToken({
    tenant: form.tenantId,
    target: form.id,
    version: form.revision,
    session: crypto.randomUUID(),
    // checkOrigin passed with requireHeader, so the request has an origin
    origin: requestOrigin(request) ?? "",
  });

  cors.set("cache-control", "no-store");
  return Response.json({ token, revision: form.revision }, { headers: cors });
}
```

`cache-control: no-store` matters: each response carries its own session, and a shared cache must never hand one visitor's token to another.

## Answer the preflight

A `POST` with `content-type: application/json` is not a "simple" request, so the browser first sends `OPTIONS`. Grant it only to the form's origins, and let the browser cache the grant for a while:

```ts
import { REFUSED, refusalResponse } from "@makerkit/public-intake";

export async function submitPreflight(request: Request, formId: string): Promise<Response> {
  const form = await findForm(formId);
  const cors = corsHeaders(request, form);
  if (!form || form.status !== "open" || !cors.has("access-control-allow-origin")) {
    return refusalResponse(REFUSED);
  }
  cors.set("access-control-allow-methods", "POST");
  cors.set("access-control-allow-headers", "content-type");
  cors.set("access-control-max-age", "600");
  return new Response(null, { status: 204, headers: cors });
}
```

To save the preflight round trip, the script can send the JSON as `content-type: text/plain`, which browsers treat as a simple request. `parse` reads the bytes and ignores the content type. The cost is that any page can then post to you without asking first, so the origin check and the token carry all of the weight. Keep the preflight unless latency on the first submission matters.

## Guard the submission

The submit route runs every guard. The token's expectations come from your database, not from the request: the form's tenant, id and current revision, plus the origin the request came from.

<!-- snippet:preamble -->

```ts
type Submission = {
  token: string;
  answers: Record<string, string>;
  /** The honeypot: empty when a person submits. */
  website: string;
};
// e.g. z.strictObject({ token: z.string().max(2048),
//   answers: z.record(z.string().max(64), z.string().max(4000)), website: z.string().max(0) })
declare const submissionSchema: StandardSchemaV1<unknown, Submission>;

declare function saveSubmission(o: {
  formId: string;
  session: string;
  answers: Record<string, string>;
  held: boolean;
}): Promise<void>;
```

```ts
import {
  DEFAULT_PAYLOAD_BOUNDS,
  isRefusal,
  REFUSED,
  refusalResponse,
  requestOrigin,
  spamVerdict,
} from "@makerkit/public-intake";

export async function submit(
  request: Request,
  formId: string,
  clientIp: string | null,
): Promise<Response> {
  // 1. before reading the body
  const flooding = await guard.ingress(request, clientIp ? `ip:${clientIp}` : "ip:unknown");
  if (flooding) return refusalResponse(flooding);

  // 2. the form must exist, be open and list this origin
  const form = await findForm(formId);
  const cors = corsHeaders(request, form);
  if (!form || form.status !== "open") return refusalResponse(REFUSED, cors);
  const elsewhere = guard.checkOrigin(request, form.origins, { requireHeader: true });
  if (elsewhere) return refusalResponse(elsewhere, cors);

  // 3. size, then shape
  const raw = await guard.readCapped(request, DEFAULT_PAYLOAD_BOUNDS.maxBytes);
  if (isRefusal(raw)) return refusalResponse(raw, cors);
  const body = guard.parse(raw, submissionSchema, DEFAULT_PAYLOAD_BOUNDS);
  if (isRefusal(body)) return refusalResponse(body, cors);

  // 4. a token this server issued, for this form's current revision, on this origin
  const claims = await guard.verifyToken(body.token, {
    tenant: form.tenantId,
    target: form.id,
    version: form.revision,
    origin: requestOrigin(request) ?? "",
  });
  if (isRefusal(claims)) return refusalResponse(claims, cors);

  // 5. exact limits: a ceiling for the form, and a few writes per session
  const limits = [
    { key: `form:${form.id}`, limit: 600, windowSeconds: 60 * 60 },
    { key: `session:${claims.session}`, limit: 10, windowSeconds: 15 * 60 },
  ];
  for (const rule of limits) {
    const limited = await guard.consume({ ...rule, failClosed: true });
    if (limited) return refusalResponse(limited, cors);
  }

  // 6. spam: reject silently, hold for review, or accept
  const verdict = spamVerdict({
    honeypot: body.website !== "",
    msSinceIssue: Date.now() - claims.iat,
    burst: false,
    duplicate: false,
  });
  if (verdict !== "reject") {
    await saveSubmission({
      formId: form.id,
      session: claims.session,
      answers: body.answers,
      held: verdict === "hold",
    });
  }
  return Response.json({ status: "received" }, { status: 202, headers: cors });
}
```

The [spam recipe](spam.md) fills in `burst` and `duplicate`.

### Why the order matters

- **`ingress` first.** It costs one limiter call and reads nothing. It must run before `readCapped`, and it throws `INVALID_INPUT` if the body was already read.
- **The form lookup before the body.** An unknown or closed form is refused without reading up to 32 KB.
- **`parse` before `verifyToken`.** The token lives in the body. Verifying costs an HMAC, which is cheap, but bounds and schema checks are cheaper and reject most junk.
- **Exact limits after the token.** Their keys come from verified claims, so an attacker can't spread requests across made-up session keys.

### Bind writes to the session

Write the submission under `(form id, claims.session)`, never under an id taken from the body. A respondent who changes an id in the request then reaches only their own submission. With a unique constraint on that pair, a retried request updates the same row instead of creating a second one:

```sql
CREATE TABLE submission (
  form_id   text NOT NULL,
  session   text NOT NULL,
  answers   jsonb NOT NULL,
  held      boolean NOT NULL,
  PRIMARY KEY (form_id, session)
);

INSERT INTO submission (form_id, session, answers, held)
VALUES ($1, $2, $3, $4)
ON CONFLICT (form_id, session) DO UPDATE SET answers = EXCLUDED.answers, held = EXCLUDED.held;
```

## Load and submit from the browser

The embedded script fetches the configuration when the form mounts, so the token's issue time marks when the visitor first saw the form. On a refusal it fetches a fresh token and retries once. That covers an expired token, and a form republished while the page was open. The script can't tell those apart from other refusals, and that's the point.

```ts
const ENDPOINT = "https://intake.example.com";

async function fetchToken(formId: string): Promise<string | null> {
  const response = await fetch(`${ENDPOINT}/forms/${encodeURIComponent(formId)}/config`);
  if (!response.ok) return null;
  const config = (await response.json()) as { token: string };
  return config.token;
}

export async function mountForm(element: HTMLFormElement, formId: string): Promise<void> {
  let token = await fetchToken(formId);
  if (!token) {
    element.hidden = true; // closed, paused or not allowed here: render nothing
    return;
  }

  element.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(element);
    const website = String(data.get("website") ?? "");
    data.delete("website");
    const answers = Object.fromEntries(
      [...data.entries()].map(([name, value]) => [name, String(value)]),
    );

    const post = (current: string) =>
      fetch(`${ENDPOINT}/forms/${encodeURIComponent(formId)}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: current, answers, website }),
      });

    let response = await post(token ?? "");
    if (response.status === 400) {
      // an expired token or a republished form: fetch a fresh token once
      token = await fetchToken(formId);
      if (token) response = await post(token);
    }
    element.dataset["state"] = response.ok ? "sent" : "failed";
  });
}
```

Keep the visitor's answers on screen when a submission fails, and show a short, generic message such as "Couldn't send, please try again." On a 429, wait for the `Retry-After` seconds before retrying.

## Next

- [Spam](spam.md): burst and duplicate detection, and the review queue for held submissions.
- [Tokens and sessions](tokens.md): multi-step forms, custom claims and secret rotation.
- [Cloudflare Workers](cloudflare-workers.md): this recipe as one Worker with rate-limit bindings.
