# Embedded forms

Accept submissions from a form that runs on someone else's site: a survey your customer embeds on their pricing page, a booking widget on a clinic's site, a feedback box in a partner's app. The page and your endpoint live on different origins, so this recipe adds CORS, a per-form list of allowed sites and a request token on top of the [same-site setup](same-site-forms.md).

The flow has three requests:

1. **Configuration.** The embedded script fetches the form's configuration. `guard.issue` checks the page's origin against the form's sites and returns a token bound to the form, its current revision, a fresh session and that origin.
2. **Preflight.** The browser asks whether it may `POST` JSON across origins. `preflightResponse` answers yes only for the form's sites.
3. **Submission.** The script posts the answers with the token. `guard.accept` runs every guard, and you write the submission under the token's session.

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
  /** Bare origins, such as "https://customer.example", stored as `new URL(input).origin`. */
  readonly origins: ReadonlyArray<string>;
}

/** The form if it exists and is open; `null` for unknown, paused and closed alike. */
declare function findOpenForm(formId: string): Promise<EmbeddedForm | null>;
```

## Store each form's sites

Each form carries its own list of allowed sites, because each customer embeds it on their own site. Normalize a site when the customer registers it, so the stored value is exactly what a browser sends:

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

## Serve the configuration and a token

`issue` runs the per-IP limit, then your `target` lookup, then checks the page's origin, and mints a token bound to that origin with a fresh session. An unknown, paused and closed form all get the generic refusal, so nobody can probe which form ids exist:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

export async function formConfig(
  request: Request,
  formId: string,
  clientIp: string | null,
): Promise<Response> {
  const issued = await guard.issue(request, {
    clientIp,
    target: () => findOpenForm(formId),
    origins: (form) => form.origins,
    claims: (form) => ({ tenant: form.tenantId, target: form.id, version: form.revision }),
  });
  if (isRefusal(issued)) return refusalResponse(issued);

  // headers: CORS for the page's origin, and no-store so no cache shares a session
  return Response.json(
    { token: issued.token, revision: issued.claims.version },
    { headers: issued.headers },
  );
}
```

## Answer the preflight

A `POST` with `content-type: application/json` is not a "simple" request, so the browser first sends `OPTIONS`. `preflightResponse` grants it only to the form's sites. Pass an empty list for a form that isn't open, so the answer is the same as for an unlisted site:

```ts
import { preflightResponse } from "@makerkit/public-intake";

export async function submitPreflight(request: Request, formId: string): Promise<Response> {
  const form = await findOpenForm(formId);
  return preflightResponse(request, form?.origins ?? []);
}
```

It allows `POST` with a `content-type` header and lets the browser cache the grant for 600 seconds. Pass `{ methods, headers, maxAgeSeconds }` to change that.

To save the preflight round trip, the script can send the JSON as `content-type: text/plain`, which browsers treat as a simple request. The guard reads the bytes and ignores the content type. The cost is that any page can then post to you without asking first, so the origin check and the token carry all of the weight. Keep the preflight unless latency on the first submission matters.

## Guard the submission

The submit route passes everything to `accept`. The token's expectations come from the form your database returns, not from the request: the form's tenant, id and current revision. `accept` adds the request's origin itself.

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
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

export async function submit(
  request: Request,
  formId: string,
  clientIp: string | null,
): Promise<Response> {
  const intake = await guard.accept(request, {
    clientIp,
    target: () => findOpenForm(formId),
    origins: (form) => form.origins,
    schema: submissionSchema,
    token: {
      from: (body) => body.token,
      expect: (form) => ({ tenant: form.tenantId, target: form.id, version: form.revision }),
    },
    // exact limits, keyed by verified values; they refuse while the limiter is down
    limits: ({ target: form, claims }) => [
      { key: `form:${form.id}`, limit: 600, windowSeconds: 60 },
      { key: `session:${claims.session}`, limit: 10, windowSeconds: 60 },
    ],
  });
  // every refusal from the origin check on carries the CORS headers, so the page can read it
  if (isRefusal(intake)) return refusalResponse(intake);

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

The [spam recipe](spam.md) adds burst and duplicate signals to `spamVerdict`.

### The order `accept` runs in

- **The per-IP limit first.** It costs one limiter call and reads nothing.
- **The form lookup before the body.** An unknown or closed form is refused without reading up to 32 KB, and the lookup runs once: `origins`, `expect` and `limits` all receive the form it returned, and so does the result.
- **The body before the token.** The token lives in the body. Verifying costs an HMAC, which is cheap, but bounds and schema checks are cheaper and reject most junk.
- **Exact limits last.** Their keys come from verified claims, so an attacker can't spread requests across made-up session keys.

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
