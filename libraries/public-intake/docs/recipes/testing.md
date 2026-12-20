# Testing

Test your intake routes the way a browser and an attacker will call them: with real `Request` objects, a clock you control and a limiter you can break. `createTestPublicIntake` from `@makerkit/public-intake/testing` gives you all three, with no database or network. The examples use `node:test`, and the same assertions work in Vitest or Jest.

## Inject the guard

A route that creates its own guard can't be tested with a fake clock. Build routes from a guard instead, and pass the same clock to anything in the route that reads time, such as the spam timing:

<!-- snippet:preamble -->

```ts
import {
  DEFAULT_PAYLOAD_BOUNDS,
  isRefusal,
  refusalResponse,
  spamVerdict,
} from "@makerkit/public-intake";
import type { IntakeGuard } from "@makerkit/public-intake";
import type { Clock } from "@makerkit/stack-kit";
import type { StandardSchemaV1 } from "@standard-schema/spec";

type Feedback = { token: string; rating: string; website: string };
declare const feedbackSchema: StandardSchemaV1<unknown, Feedback>;

/** The feedback route, built from whatever guard and clock the caller supplies. */
export function feedbackRoute(
  guard: IntakeGuard,
  clock: Clock,
  save: (rating: string, held: boolean) => Promise<void>,
) {
  return async (request: Request): Promise<Response> => {
    const raw = await guard.readCapped(request, 4 * 1024);
    if (isRefusal(raw)) return refusalResponse(raw);
    const body = guard.parse(raw, feedbackSchema, DEFAULT_PAYLOAD_BOUNDS);
    if (isRefusal(body)) return refusalResponse(body);
    const claims = await guard.verifyToken(body.token, { target: "feedback" });
    if (isRefusal(claims)) return refusalResponse(claims);
    const limited = await guard.consume({
      key: `session:${claims.session}`,
      limit: 5,
      windowSeconds: 60,
      failClosed: true,
    });
    if (limited) return refusalResponse(limited);

    const verdict = spamVerdict({
      honeypot: body.website !== "",
      msSinceIssue: clock.now().getTime() - claims.iat,
      burst: false,
      duplicate: false,
    });
    if (verdict !== "reject") await save(body.rating, verdict === "hold");
    return Response.json({ status: "received" }, { status: 202 });
  };
}
```

In production, call `feedbackRoute(guard, systemClock, save)` with `systemClock` from `@makerkit/stack-kit`.

## Set up a test

`createTestPublicIntake` starts its fake clock at 2026-01-01T00:00:00Z and its limiter at `"allowed"`:

<!-- snippet:preamble -->

```ts
import { createTestPublicIntake } from "@makerkit/public-intake/testing";

function setup() {
  const intake = createTestPublicIntake();
  const saved: Array<{ rating: string; held: boolean }> = [];
  const route = feedbackRoute(intake.guard, intake.clock, async (rating, held) => {
    saved.push({ rating, held });
  });
  const token = () =>
    intake.guard.mintToken({
      tenant: "org_1",
      target: "feedback",
      version: "1",
      session: "session_1",
      origin: "https://example.com",
    });
  const post = (body: unknown) =>
    route(
      new Request("https://example.com/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { ...intake, saved, token, post };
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
  const init = { method: "POST", body: endless, duplex: "half" } as RequestInit;

  const result = await guard.readCapped(new Request("https://example.com/feedback", init), 4096);

  assert.equal(isRefusal(result) && result.kind, "too_large");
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

test("guard events never contain the body, headers or limiter keys", async () => {
  const { guard, events, setLimiter } = setup();
  const marker = `MARKER${crypto.randomUUID()}`;
  const hostile = () =>
    new Request("https://example.com/feedback", {
      method: "POST",
      headers: { origin: `https://${marker.toLowerCase()}.example`, "user-agent": marker },
      body: JSON.stringify({ token: marker, rating: marker.repeat(1000), website: marker }),
    });

  guard.checkOrigin(hostile(), ["https://example.com"], { requireHeader: true });
  await guard.verifyToken(marker, {});
  setLimiter("denied");
  await guard.ingress(hostile(), `ip:${marker}`);

  assert.equal(events.length, 3);
  assert.ok(!JSON.stringify(events).toLowerCase().includes(marker.toLowerCase()));
});
```

Compare case-insensitively: a host name reaches the guard lowercased, so a case-sensitive check would miss a leak.
