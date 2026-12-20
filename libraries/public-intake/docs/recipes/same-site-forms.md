# Forms on your own site

Protect a contact form, a waitlist or a feedback box that lives on your own domain and posts to your own server. This is the simplest setup: the form and the endpoint share an origin, so you don't need CORS. Start with the [first 10 minutes](../../README.md#first-10-minutes) if you haven't created a guard yet.

The examples use these values from your application:

<!-- snippet:preamble -->

```ts
import { createIntakeGuard, DEFAULT_PAYLOAD_BOUNDS } from "@makerkit/public-intake";
import type { RateLimitPort } from "@makerkit/public-intake";
import type { StandardSchemaV1 } from "@standard-schema/spec";

declare const env: { INTAKE_TOKEN_SECRET: string; INTAKE_TOKEN_SECRET_PREVIOUS?: string };
declare const limiter: RateLimitPort;

const guard = createIntakeGuard({
  secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
  tokenTtlSeconds: 60 * 60,
  limiter,
  ingress: { limit: 30, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});

const SITE = "https://example.com";
```

## A contact form

A contact message is longer than a signup, so keep the default 4,000-character string limit and lower the other bounds to what the form really sends. Tight bounds cost nothing and refuse junk before your schema runs.

<!-- snippet:preamble -->

```ts
type ContactMessage = { name: string; email: string; message: string; website: string };
// e.g. z.strictObject({ name: z.string().max(200), email: z.email().max(254),
//   message: z.string().min(1).max(4000), website: z.string().max(0) })
declare const contactSchema: StandardSchemaV1<unknown, ContactMessage>;

const CONTACT_BOUNDS = {
  ...DEFAULT_PAYLOAD_BOUNDS,
  maxBytes: 16 * 1024,
  maxKeys: 8,
  maxDepth: 1,
  maxArrayItems: 0,
};
```

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

declare function deliverMessage(message: ContactMessage): Promise<void>;

export async function contact(request: Request, clientIp: string | null): Promise<Response> {
  const flooding = await guard.ingress(request, clientIp ? `ip:${clientIp}` : "ip:unknown");
  if (flooding) return refusalResponse(flooding);

  const elsewhere = guard.checkOrigin(request, [SITE], { requireHeader: true });
  if (elsewhere) return refusalResponse(elsewhere);

  const raw = await guard.readCapped(request, CONTACT_BOUNDS.maxBytes);
  if (isRefusal(raw)) return refusalResponse(raw);

  const message = guard.parse(raw, contactSchema, CONTACT_BOUNDS);
  if (isRefusal(message)) return refusalResponse(message);

  if (message.website === "") await deliverMessage(message);
  return Response.json({ status: "received" }, { status: 202 });
}
```

`requireHeader: true` refuses a request with neither `Origin` nor `Referer`. Browsers send `Origin` on every `fetch` POST, including same-origin ones, so only scripts and tools omit both. If you also accept submissions from a native app that sends neither header, pass `requireHeader: false` for that route and rely on the token and limits below.

When the platform reports no client IP, every such request shares the `ip:unknown` key. That keeps a missing header from becoming an unlimited bypass. Pick the fallback deliberately: one shared bucket can throttle real visitors if your proxy setup drops the header for everyone.

## Hide the honeypot

The honeypot is a field a person never sees or fills, but a bot that fills every input does. Hide it from sight, from screen readers and from the keyboard, and turn off autofill so a browser never fills it for a real visitor:

```html
<div class="contact-extra" aria-hidden="true">
  <label for="website">Leave this field empty</label>
  <input id="website" name="website" type="text" tabindex="-1" autocomplete="off" />
</div>
<style>
  .contact-extra {
    position: absolute;
    left: -10000px;
    width: 1px;
    height: 1px;
    overflow: hidden;
  }
</style>
```

Avoid `display: none`: some bots skip inputs hidden that way. Give the field a plausible name such as `website` or `company`, not `honeypot`. Answer a filled honeypot exactly as you answer a real submission. A bot that sees a different response learns to leave the field empty.

## Limit each address

The per-IP limit is approximate: many people can share an IP and one person can use many. For a contact form, also limit how often one address can write. Hash the address first, so your limiter's storage never holds it. A SHA-256 digest is enough here because the goal is a stable key, not secrecy against someone who already has your limiter's data:

<!-- snippet:preamble -->

```ts
/** A stable, short limiter key for a value you don't want stored as-is. */
async function hashedKey(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value.trim().toLowerCase()),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
  return `${prefix}:${hex.join("")}`;
}
```

```ts
import { refusalResponse } from "@makerkit/public-intake";

/** Three messages per address per hour; `null` lets the message through. */
export async function limitSender(message: ContactMessage): Promise<Response | null> {
  const limited = await guard.consume({
    key: await hashedKey("contact-email", message.email),
    limit: 3,
    windowSeconds: 60 * 60,
    failClosed: true,
  });
  return limited ? refusalResponse(limited) : null;
}
```

Run this after `parse`, once you have the address. `failClosed: true` means an outage of your limiter stops contact messages rather than letting a flood through. Choose `false` for a form where losing messages during an outage is worse than accepting a burst.

## Catch instant submissions with a token

A honeypot catches bots that fill every field. A token catches bots that submit faster than a person could type. Render a token into the page when you serve the form, and check how long ago it was issued when the form comes back:

```ts
export async function renderContactPage(): Promise<string> {
  const token = await guard.mintToken({
    tenant: "example",
    target: "contact",
    version: "1",
    session: crypto.randomUUID(),
    origin: SITE,
  });
  // escape it like any attribute value; base64url needs no escaping, but your template should
  return `<form data-intake-token="${token}">…</form>`;
}
```

Send the token back with the message, for example as a `token` field in the JSON body. Then verify it and ask for a verdict:

```ts
import { isRefusal, refusalResponse, spamVerdict } from "@makerkit/public-intake";

declare function deliverMessage(message: ContactMessage, o: { held: boolean }): Promise<void>;

export async function acceptMessage(
  message: ContactMessage & { token: string },
): Promise<Response> {
  const claims = await guard.verifyToken(message.token, { target: "contact", origin: SITE });
  // an expired page, a token from another form and a forgery all look the same
  if (isRefusal(claims)) return refusalResponse(claims);

  const verdict = spamVerdict({
    honeypot: message.website !== "",
    msSinceIssue: Date.now() - claims.iat,
    burst: false,
    duplicate: false,
  });
  if (verdict !== "reject") await deliverMessage(message, { held: verdict === "hold" });
  return Response.json({ status: "received" }, { status: 202 });
}
```

`tokenTtlSeconds` bounds how long a page can stay open before its form stops working. An hour suits a contact page. When verification fails, ask the visitor to reload rather than losing what they typed: keep the message in the page and fetch a fresh token. The [tokens recipe](tokens.md#refresh-an-expired-token) shows that refresh.

## Next

- [Embedded forms](embedded-forms.md) take the same guards across origins.
- [Spam](spam.md) adds burst and duplicate detection and a review queue for held messages.
- [Rate limits](rate-limits.md) has the limiter adapters this page assumes.
