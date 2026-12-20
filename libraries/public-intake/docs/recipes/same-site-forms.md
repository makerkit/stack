# Forms on your own site

Protect a contact form, a waitlist or a feedback box that lives on your own domain and posts to your own server. This is the simplest setup: the form and the endpoint share an origin, so you don't need CORS. Start with the [first 10 minutes](../../README.md#first-10-minutes) if you haven't created a guard yet.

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
  tokenTtlSeconds: 60 * 60,
  limiter,
  ingress: { limit: 60, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});

const SITE = "https://example.com";

type ContactMessage = { name: string; email: string; message: string; website: string };
// e.g. z.strictObject({ name: z.string().max(200), email: z.email().max(254),
//   message: z.string().min(1).max(4000), website: z.string().max(0) })
declare const contactSchema: StandardSchemaV1<unknown, ContactMessage>;
```

## A contact form

A contact message is longer than a signup, so keep the default 4,000-character string limit and lower the other bounds to what the form really sends. Tight bounds cost nothing and refuse junk before your schema runs.

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

declare function deliverMessage(message: ContactMessage): Promise<void>;

export async function contact(request: Request, clientIp: string | null): Promise<Response> {
  const intake = await guard.accept(request, {
    clientIp,
    origins: [SITE],
    schema: contactSchema,
    bounds: { maxBytes: 16 * 1024, maxKeys: 8, maxDepth: 1, maxArrayItems: 0 },
  });
  if (isRefusal(intake)) return refusalResponse(intake);

  if (intake.body.website === "") await deliverMessage(intake.body);
  return Response.json({ status: "received" }, { status: 202 });
}
```

`accept` refuses a request with neither `Origin` nor `Referer`. Browsers send `Origin` on every `fetch` POST, including same-origin ones, so only scripts and tools omit both. If you also accept submissions from a native app that sends neither header, pass `requireOriginHeader: false` for that route and rely on the limits below.

When the platform reports no client IP, every such request shares the `ip:unknown` limiter key. That keeps a missing header from becoming an unlimited bypass. One shared bucket can throttle real visitors if your proxy setup drops the header for everyone, so make sure it doesn't.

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

The per-IP limit is approximate: many people can share an IP and one person can use many. For a contact form, also limit how often one address can write. `limits` receives the parsed body, and `sha256Key` hashes the address so your limiter's storage never holds it:

```ts
import { isRefusal, refusalResponse, sha256Key } from "@makerkit/public-intake";

declare function deliverMessage(message: ContactMessage): Promise<void>;

export async function contactLimited(request: Request, clientIp: string | null) {
  const intake = await guard.accept(request, {
    clientIp,
    origins: [SITE],
    schema: contactSchema,
    // five messages per address per minute; refuses while the limiter is down
    limits: async ({ body }) => [
      {
        key: await sha256Key("contact-email", body.email.trim().toLowerCase()),
        limit: 5,
        windowSeconds: 60,
      },
    ],
  });
  if (isRefusal(intake)) return refusalResponse(intake);

  if (intake.body.website === "") await deliverMessage(intake.body);
  return Response.json({ status: "received" }, { status: 202 });
}
```

A rule in `limits` refuses when the limiter is down, because it guards a write. Set `failClosed: false` on a rule where losing messages during an outage is worse than accepting a burst.

Pick windows your limiter supports. Cloudflare's rate-limit binding, for example, counts over 10 or 60 seconds only.

## Catch instant submissions with a token

A honeypot catches bots that fill every field. A token catches bots that submit faster than a person could type. Mint a token when you render the page, and check how long ago it was issued when the form comes back:

```ts
export async function renderContactPage(): Promise<string> {
  // the session defaults to a fresh random id
  const token = await guard.mintToken({
    tenant: "example",
    target: "contact",
    version: "1",
    origin: SITE,
  });
  // escape it like any attribute value; base64url needs no escaping, but your template should
  return `<form data-intake-token="${token}">…</form>`;
}
```

Send the token back with the message, for example as a `token` field in the JSON body, and add `token` to the `accept` call. `guard.spamVerdict` then times the submission from when the token was issued:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

type TimedMessage = ContactMessage & { token: string };
declare const timedSchema: StandardSchemaV1<unknown, TimedMessage>;
declare function deliverMessage(message: ContactMessage, o: { held: boolean }): Promise<void>;

export async function acceptMessage(request: Request, clientIp: string | null) {
  const intake = await guard.accept(request, {
    clientIp,
    origins: [SITE],
    schema: timedSchema,
    // an expired page, a token from another form and a forgery all look the same
    token: {
      from: (body) => body.token,
      // the ids renderContactPage minted: a token for another form or revision is refused
      expect: { tenant: "example", target: "contact", version: "1" },
    },
  });
  if (isRefusal(intake)) return refusalResponse(intake);

  const verdict = guard.spamVerdict(intake.claims, { honeypot: intake.body.website !== "" });
  if (verdict !== "reject") await deliverMessage(intake.body, { held: verdict === "hold" });
  return Response.json({ status: "received" }, { status: 202 });
}
```

`tokenTtlSeconds` bounds how long a page can stay open before its form stops working. An hour suits a contact page. When a submission is refused, ask the visitor to reload rather than losing what they typed: keep the message in the page and fetch a fresh token. The [tokens recipe](tokens.md#refresh-an-expired-token) shows that refresh.

## Next

- [Embedded forms](embedded-forms.md) take the same guards across origins.
- [Spam](spam.md) adds burst and duplicate detection and a review queue for held messages.
- [Rate limits](rate-limits.md) connects the guard to your limiter.
