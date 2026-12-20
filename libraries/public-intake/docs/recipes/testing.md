# Testing

Test your intake routes the way a browser and an attacker will call them: with real `Request` objects, a clock you control and a limiter you can break. `createTestPublicIntake` from `@makerkit/public-intake/testing` gives you all three, with no database or network. The examples use `node:test`, and the same assertions work in Vitest or Jest.

## Inject the guard

A route that creates its own guard can't be tested with a fake clock. Build routes from a guard instead. Because `accept` and `guard.spamVerdict` read time from the guard, the fake clock reaches every part of the route:

<!-- snippet:preamble -->

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";
import type { IntakeGuard } from "@makerkit/public-intake";
import type { StandardSchemaV1 } from "@standard-schema/spec";

type Feedback = { token: string; rating: string; website: string };
declare const feedbackSchema: StandardSchemaV1<unknown, Feedback>;

/** The feedback route, built from whatever guard the caller supplies. */
export function feedbackRoute(
  guard: IntakeGuard,
  save: (rating: string, held: boolean) => Promise<void>,
) {
  return async (request: Request): Promise<Response> => {
    const intake = await guard.accept(request, {
      clientIp: request.headers.get("cf-connecting-ip"),
      origins: ["https://example.com"],
      schema: feedbackSchema,
      bounds: { maxBytes: 4 * 1024 },
      token: {
        from: (body) => body.token,
        expect: { tenant: "tenant_1", target: "target_1", version: "1" },
      },
      limits: ({ claims }) => [{ key: `session:${claims.session}`, limit: 5, windowSeconds: 60 }],
    });
    if (isRefusal(intake)) return refusalResponse(intake);

    const verdict = guard.spamVerdict(intake.claims, { honeypot: intake.body.website !== "" });
    if (verdict !== "reject") await save(intake.body.rating, verdict === "hold");
    return Response.json({ status: "received" }, { status: 202 });
  };
}
```

## Set up a test

`createTestPublicIntake` starts its fake clock at 2026-01-01T00:00:00Z and its limiter at `"allowed"`. `token()` mints a token from `TEST_CLAIMS`, bound to `TEST_ORIGIN` (`https://example.com`), with your overrides. `request()` builds a POST as a browser on that origin sends it:

<!-- snippet:preamble -->

```ts
import { createTestPublicIntake } from "@makerkit/public-intake/testing";

function setup() {
  const intake = createTestPublicIntake();
  const saved: Array<{ rating: string; held: boolean }> = [];
  const route = feedbackRoute(intake.guard, async (rating, held) => {
    saved.push({ rating, held });
  });
  const post = (body: unknown) => route(intake.request(body));
  return { ...intake, saved, post };
}
```

## Assert outcomes

Each test names the regression it would catch, and asserts what the client and your storage see.

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

test("a submission within two seconds of loading is held, not lost", async () => {
  const { clock, token, post, saved } = setup();
  const issued = await token();
  clock.advance(500);

  const response = await post({ token: issued, rating: "5", website: "" });

  assert.equal(response.status, 202);
  assert.deepEqual(saved, [{ rating: "5", held: true }]);
});

test("a filled honeypot gets the normal answer and is never saved", async () => {
  const { clock, token, post, saved } = setup();
  const issued = await token();
  clock.advance(10_000);

  const response = await post({ token: issued, rating: "5", website: "https://spam.example" });

  assert.equal(response.status, 202);
  assert.deepEqual(saved, []);
});

test("an expired token is refused like any other bad token", async () => {
  const { clock, token, post, saved } = setup();
  const issued = await token();
  clock.advance(15 * 60 * 1000); // the default lifetime

  const response = await post({ token: issued, rating: "5", website: "" });

  assert.equal(response.status, 400);
  assert.equal(await response.text(), '{"error":"unavailable"}');
  assert.deepEqual(saved, []);
});

test("a token issued for another site is refused, and that site can read why", async () => {
  const { guard, token, saved } = setup();
  const route = feedbackRoute(guard, async () => undefined);
  const issued = await token({ origin: "https://other.example" });

  const response = await route(
    new Request("https://intake.test/feedback", {
      method: "POST",
      headers: { origin: "https://example.com", "content-type": "application/json" },
      body: JSON.stringify({ token: issued, rating: "5", website: "" }),
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://example.com");
  assert.deepEqual(saved, []);
});

test("a write is refused while the limiter is down", async () => {
  const { clock, token, post, setLimiter, saved } = setup();
  const issued = await token();
  clock.advance(10_000);
  setLimiter("unavailable");

  const response = await post({ token: issued, rating: "5", website: "" });

  assert.equal(response.status, 429);
  assert.deepEqual(saved, []);
});
```

## Send bodies a browser wouldn't

Attackers don't send what your form sends. Build the hostile requests directly:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

test("a chunked body with no Content-Length is cut off at the cap", async () => {
  const { guard } = setup();
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024));
    },
  });
  // `duplex` is required for a streamed request body, and missing from older type definitions
  const init = {
    method: "POST",
    headers: { origin: "https://example.com" },
    body: endless,
    duplex: "half",
  } as RequestInit;

  const response = await feedbackRoute(
    guard,
    async () => undefined,
  )(new Request("https://example.com/feedback", init));

  assert.equal(response.status, 413);
  assert.ok(pulled <= 6, "the stream is cancelled, not drained");
});

test("a key the schema doesn't know is refused, even if the schema would strip it", async () => {
  const { clock, token, post } = setup();
  const issued = await token();
  clock.advance(10_000);

  const response = await post({ token: issued, rating: "5", website: "", admin: true });

  assert.equal(response.status, 400);
});
```

## Prove logs never carry input

Plant a unique marker in every part of a hostile request, then check that it appears in no guard event:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

test("guard events never contain the body, headers or the client IP", async () => {
  const { guard, events, setLimiter } = setup();
  const route = feedbackRoute(guard, async () => undefined);
  const marker = `MARKER${crypto.randomUUID()}`;
  const hostile = (origin: string) =>
    new Request("https://example.com/feedback", {
      method: "POST",
      headers: {
        origin,
        "user-agent": marker,
        "cf-connecting-ip": `203.0.113.${marker}`,
      },
      body: JSON.stringify({ token: marker, rating: marker.repeat(1000), website: marker }),
    });

  await route(hostile(`https://${marker.toLowerCase()}.example`)); // origin refused
  await route(hostile("https://example.com")); // payload refused
  setLimiter("denied");
  await route(hostile("https://example.com")); // per-IP limit refused

  assert.equal(events.length, 3);
  assert.ok(!JSON.stringify(events).toLowerCase().includes(marker.toLowerCase()));
});
```

Compare case-insensitively: a host name reaches the guard lowercased, so a case-sensitive check would miss a leak.
