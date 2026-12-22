import { describe, expect, it } from "vite-plus/test";

import { isRefusal, refusalResponse } from "../src/index.ts";
import type { LimitRule, TokenClaims } from "../src/index.ts";
import { TEST_CLAIMS, TEST_ORIGIN } from "../src/testing.ts";
import { strippingObject } from "./schemas.ts";
import { post, responseBytes, setup, trackedStream } from "./support.ts";

const OTHER_ORIGIN = "https://www.example.com";
const submission = strippingObject(["token", "answer", "website"]);
const expect_ = { tenant: TEST_CLAIMS.tenant, target: TEST_CLAIMS.target, version: "1" };

function withToken(
  extra: { limits?: (ctx: { body: unknown; claims: TokenClaims }) => LimitRule[] } = {},
) {
  return {
    clientIp: "203.0.113.7",
    origins: [TEST_ORIGIN, OTHER_ORIGIN],
    schema: submission,
    token: { from: (body: { token: string }) => body.token, expect: expect_ },
    ...extra,
  };
}

describe("accept", () => {
  it("returns the parsed body, the verified claims and CORS headers for the request's origin", async () => {
    const { guard, token, request } = setup();
    const body = { token: await token(), answer: "yes", website: "" };

    const result = await guard.accept(request(body), withToken());

    if (isRefusal(result)) throw new Error("expected acceptance");
    expect(result.body).toEqual(body);
    expect(result.claims.session).toBe(TEST_CLAIMS.session);
    expect(result.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(result.headers.get("vary")).toBe("Origin");
  });

  it("runs the per-IP limit before the target lookup, and the lookup before reading the body", async () => {
    const { guard, limiterReturns } = setup();
    const { stream, state } = trackedStream([new TextEncoder().encode("{}")]);
    const calls: Array<string> = [];
    const target = () => {
      calls.push(`lookup, body pulled ${state.pulled}`);
      return { origins: [TEST_ORIGIN] };
    };

    limiterReturns("denied");
    const flooded = await guard.accept(post(stream, { origin: TEST_ORIGIN }), {
      clientIp: "203.0.113.7",
      target,
      origins: (form) => form.origins,
      schema: submission,
    });
    expect(isRefusal(flooded) && flooded.kind).toBe("rate_limited");
    expect(calls).toEqual([]);

    limiterReturns("allowed");
    await guard.accept(post(stream, { origin: TEST_ORIGIN }), {
      clientIp: "203.0.113.7",
      target,
      origins: (form) => form.origins,
      schema: submission,
    });
    expect(calls).toEqual(["lookup, body pulled 0"]);
  });

  it("refuses an unknown target like any other failure, without reading the body", async () => {
    const { guard, events, request } = setup();
    const req = request({ answer: "yes" });

    const result = await guard.accept(req, {
      clientIp: null,
      target: async () => null,
      origins: [TEST_ORIGIN],
      schema: submission,
    });

    expect(isRefusal(result) && result.kind).toBe("refused");
    expect(req.bodyUsed).toBe(false);
    expect(events.at(-1)).toMatchObject({ guard: "target", reason: "target_unavailable" });
    const response = refusalResponse(result as never);
    expect(response.status).toBe(400);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("grants no CORS read to a site that isn't listed", async () => {
    const { guard, token, request } = setup();
    const req = request({ token: await token() }, { origin: "https://evil.example" });

    const result = await guard.accept(req, withToken());

    const response = refusalResponse(result as never);
    expect(response.status).toBe(400);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("vary")).toBe("Origin");
  });

  it("caps the streamed body at bounds.maxBytes and lets the page read the 413", async () => {
    const { guard } = setup();
    const { stream, state } = trackedStream(
      (function* () {
        for (;;) yield new Uint8Array(512);
      })(),
    );

    const result = await guard.accept(post(stream, { origin: TEST_ORIGIN }), {
      clientIp: null,
      origins: [TEST_ORIGIN],
      schema: submission,
      bounds: { maxBytes: 1024 },
    });

    const response = refusalResponse(result as never);
    expect(response.status).toBe(413);
    expect(response.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(state.cancelled).toBe(true);
  });

  it("binds the token to the origin it was issued for", async () => {
    const { guard, token, request } = setup();
    const issued = await token();

    const moved = await guard.accept(
      request({ token: issued, answer: "", website: "" }, { origin: OTHER_ORIGIN }),
      withToken(),
    );

    expect(isRefusal(moved)).toBe(true);
    // the page on the other origin can still read the refusal and fetch a fresh token
    expect(refusalResponse(moved as never).headers.get("access-control-allow-origin")).toBe(
      OTHER_ORIGIN,
    );
  });

  it("refuses a token for another revision, or none at all", async () => {
    const { guard, token, request, events } = setup();
    const republished = await guard.accept(
      request({ token: await token({ version: "0" }), answer: "", website: "" }),
      withToken(),
    );
    const missing = await guard.accept(request({ token: "", answer: "", website: "" }), {
      ...withToken(),
      token: { from: () => undefined, expect: expect_ },
    });

    expect(isRefusal(republished)).toBe(true);
    expect(isRefusal(missing)).toBe(true);
    expect(events.map((e) => e.reason)).toEqual(["token_claim_mismatch", "token_malformed"]);
  });

  it("passes the body and verified claims to limits, which refuse when the limiter is down", async () => {
    const { guard, token, request, limiterReturns } = setup();
    const seen: Array<string> = [];
    const options = withToken({
      limits: ({ claims }) => {
        seen.push(claims.session);
        return [{ key: `session:${claims.session}`, limit: 10, windowSeconds: 60 }];
      },
    });
    const body = { token: await token(), answer: "", website: "" };

    limiterReturns("throw");
    const result = await guard.accept(request(body), options);

    expect(seen).toEqual([TEST_CLAIMS.session]);
    const response = refusalResponse(result as never);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
  });

  it("lets a fail-open limit through with a degraded event", async () => {
    const { guard, token, request, limiterReturns, events } = setup();
    const body = { token: await token(), answer: "", website: "" };
    limiterReturns("unavailable");

    const result = await guard.accept(request(body), {
      ...withToken(),
      // the per-IP ingress also fails open, so expect two degraded events
      limits: () => [{ key: "form:1", limit: 600, windowSeconds: 60, failClosed: false }],
    });

    expect(isRefusal(result)).toBe(false);
    expect(events.map((e) => [e.guard, e.outcome])).toEqual([
      ["ingress", "degraded"],
      ["rate_limit", "degraded"],
    ]);
  });

  it("accepts a same-site form without a token", async () => {
    const { guard, request } = setup();
    const keys: Array<string> = [];

    const result = await guard.accept(request({ token: "", answer: "hi", website: "" }), {
      clientIp: "2001:db8::1",
      origins: [TEST_ORIGIN],
      schema: submission,
      limits: ({ body }) => {
        keys.push(body.answer);
        return [];
      },
    });

    if (isRefusal(result)) throw new Error("expected acceptance");
    expect(result.body.answer).toBe("hi");
    expect("claims" in result).toBe(false);
    expect(keys).toEqual(["hi"]);
  });

  it("refuses, never throws, when a token must bind an origin the request doesn't have", async () => {
    const { guard, token, request, events } = setup();
    const body = { token: await token(), answer: "", website: "" };

    const bound = await guard.accept(request(body, { origin: null }), {
      ...withToken(),
      requireOriginHeader: false,
    });
    const unbound = await guard.accept(request(body, { origin: null }), {
      ...withToken(),
      requireOriginHeader: false,
      token: { from: (b: { token: string }) => b.token, expect: expect_, bindOrigin: false },
    });

    expect(isRefusal(bound)).toBe(true);
    expect(events.at(-1)).toMatchObject({ guard: "origin", reason: "origin_missing" });
    expect(isRefusal(unbound)).toBe(false);
  });
});

describe("the target lookup", () => {
  const form = {
    id: "target_1",
    tenantId: "tenant_1",
    revision: "1",
    origins: [TEST_ORIGIN],
  };
  const find = async (id: string) => (id === form.id ? form : null);

  it("feeds origins, the token's expectations and limits, and comes back on the result", async () => {
    const { guard, token, request } = setup();
    const keys: Array<string> = [];

    const result = await guard.accept(request({ token: await token(), answer: "", website: "" }), {
      clientIp: null,
      target: () => find("target_1"),
      origins: (f) => f.origins,
      schema: submission,
      token: {
        from: (body) => body.token,
        expect: (f) => ({ tenant: f.tenantId, target: f.id, version: f.revision }),
      },
      limits: ({ target, claims }) => {
        keys.push(`${target.id}/${claims.session}`);
        return [];
      },
    });

    if (isRefusal(result)) throw new Error("expected acceptance");
    expect(result.target).toBe(form);
    expect(keys).toEqual([`target_1/${TEST_CLAIMS.session}`]);
  });

  it("refuses a token for a revision the target no longer has", async () => {
    const { guard, token, request } = setup();

    const result = await guard.accept(
      request({ token: await token({ version: "0" }), answer: "", website: "" }),
      {
        clientIp: null,
        target: () => find("target_1"),
        origins: (f) => f.origins,
        schema: submission,
        token: {
          from: (body) => body.token,
          expect: (f) => ({ tenant: f.tenantId, target: f.id, version: f.revision }),
        },
      },
    );

    expect(isRefusal(result)).toBe(true);
  });

  it("treats a lookup that returns undefined as an unknown target", async () => {
    const { guard, request, events } = setup();
    const forms = new Map([[form.id, form]]);

    const result = await guard.accept(request({ answer: "" }), {
      clientIp: null,
      target: () => forms.get("missing"),
      origins: (f) => f.origins,
      schema: submission,
    });

    expect(isRefusal(result)).toBe(true);
    expect(events.at(-1)).toMatchObject({ guard: "target", reason: "target_unavailable" });
  });

  it("answers every 400 after the origin check with a byte-identical response", async () => {
    const { guard, token, request } = setup();
    const options = {
      clientIp: null,
      target: () => find("target_1"),
      origins: (f: typeof form) => f.origins,
      schema: submission,
      token: {
        from: (body: { token: string }) => body.token,
        expect: (f: typeof form) => ({ tenant: f.tenantId, target: f.id, version: f.revision }),
      },
    };
    const bodies = [
      { token: "forged.token", answer: "", website: "" },
      { token: await token({ version: "0" }), answer: "", website: "" },
      { token: await token({ origin: OTHER_ORIGIN }), answer: "", website: "" },
      { token: await token(), answer: 42, website: "" },
      '{"token": ',
    ];

    const responses = [];
    for (const body of bodies) {
      const result = await guard.accept(request(body), options);
      responses.push(await responseBytes(refusalResponse(result as never)));
    }

    expect(responses[0]?.status).toBe(400);
    for (const response of responses) {
      expect(response).toEqual(responses[0]);
    }
  });

  it("lets issue compute the claims from the target", async () => {
    const { guard, request } = setup();

    const issued = await guard.issue(request(undefined, { method: "GET" }), {
      clientIp: null,
      target: () => find("target_1"),
      origins: (f) => f.origins,
      claims: (f) => ({ tenant: f.tenantId, target: f.id, version: f.revision }),
    });

    if (isRefusal(issued)) throw new Error("expected a token");
    expect(issued.target).toBe(form);
    expect(issued.claims).toMatchObject({ tenant: "tenant_1", target: "target_1", version: "1" });
  });
});

describe("issue", () => {
  it("mints a token bound to the request's origin, with a fresh session and no-store headers", async () => {
    const { guard, request } = setup();
    const req = request(undefined, { method: "GET", origin: OTHER_ORIGIN });

    const issued = await guard.issue(req, {
      clientIp: "203.0.113.7",
      origins: [TEST_ORIGIN, OTHER_ORIGIN],
      claims: { tenant: "tenant_1", target: "target_1", version: "1" },
    });

    if (isRefusal(issued)) throw new Error("expected a token");
    expect(issued.claims.origin).toBe(OTHER_ORIGIN);
    expect(issued.claims.session).toMatch(/^[0-9a-f-]{36}$/);
    expect(issued.headers.get("access-control-allow-origin")).toBe(OTHER_ORIGIN);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const verified = await guard.verifyToken(issued.token, { origin: OTHER_ORIGIN });
    expect(isRefusal(verified)).toBe(false);
  });

  it("refuses an unknown target, an unlisted site and a request with no origin", async () => {
    const { guard, request, events } = setup();
    const claims = { tenant: "tenant_1", target: "target_1", version: "1" };
    const get = (origin: string | null) => request(undefined, { method: "GET", origin });

    const results = [
      await guard.issue(get(TEST_ORIGIN), {
        clientIp: null,
        target: () => null,
        origins: [TEST_ORIGIN],
        claims,
      }),
      await guard.issue(get("https://evil.example"), {
        clientIp: null,
        origins: [TEST_ORIGIN],
        claims,
      }),
      await guard.issue(get(null), { clientIp: null, origins: [TEST_ORIGIN], claims }),
    ];

    expect(results.every(isRefusal)).toBe(true);
    expect(events.map((e) => [e.guard, e.reason])).toEqual([
      ["target", "target_unavailable"],
      ["origin", "origin_mismatch"],
      ["origin", "origin_missing"],
    ]);
  });

  it("carries custom claims through to the verified token", async () => {
    interface SurveyClaims extends TokenClaims {
      readonly variant: "short" | "long";
    }
    const { guard, request } = setup();

    const issued = await guard.issue<SurveyClaims>(request(undefined, { method: "GET" }), {
      clientIp: null,
      origins: [TEST_ORIGIN],
      claims: { tenant: "tenant_1", target: "target_1", version: "1", variant: "short" },
    });

    if (isRefusal(issued)) throw new Error("expected a token");
    const verified = await guard.verifyToken<SurveyClaims>(issued.token, {});
    expect(isRefusal(verified) ? null : verified.variant).toBe("short");
  });
});

describe("guard.spamVerdict", () => {
  it("times the submission with the guard's clock", async () => {
    const { guard, clock, token } = setup();
    const verified = await guard.verifyToken(await token(), {});
    if (isRefusal(verified)) throw new Error("expected claims");

    clock.advance(500);
    expect(guard.spamVerdict(verified, { honeypot: false })).toBe("hold");
    clock.advance(5_000);
    expect(guard.spamVerdict(verified, { honeypot: false })).toBe("accept");
    expect(guard.spamVerdict(verified, { honeypot: false, duplicate: true })).toBe("hold");
    expect(guard.spamVerdict(verified, { honeypot: true })).toBe("reject");
  });
});

describe("review fixes", () => {
  const form = { id: "target_1", tenantId: "tenant_1", revision: "1", origins: [TEST_ORIGIN] };
  const options = {
    schema: submission,
    token: { from: (body: { token: string }) => body.token, expect: expect_ },
  };

  it("answers an unknown target and an unlisted site with byte-identical responses", async () => {
    const { guard, request } = setup();
    const probe = () => request({ answer: "" }, { origin: "https://attacker.example" });

    const unknown = await guard.accept(probe(), {
      ...options,
      clientIp: null,
      target: () => null,
      origins: (f: typeof form) => f.origins,
    });
    const known = await guard.accept(probe(), {
      ...options,
      clientIp: null,
      target: () => form,
      origins: (f: typeof form) => f.origins,
    });
    const issuedUnknown = await guard.issue(probe(), {
      clientIp: null,
      target: () => null,
      origins: (f: typeof form) => f.origins,
      claims: expect_,
    });
    const issuedKnown = await guard.issue(probe(), {
      clientIp: null,
      target: () => form,
      origins: (f: typeof form) => f.origins,
      claims: expect_,
    });

    const [a, b, c, d] = await Promise.all(
      [unknown, known, issuedUnknown, issuedKnown].map((r) =>
        responseBytes(refusalResponse(r as never)),
      ),
    );
    expect(b).toEqual(a);
    // issue refusals add no-store, which refusalResponse sets anyway
    expect(d).toEqual(c);
    expect(c).toEqual(a);
  });

  it("refuses to run a token check that leaves out tenant, target or version", async () => {
    const { guard, request } = setup();
    const req = () => request({ token: "x", answer: "", website: "" });
    const base = { clientIp: null, origins: [TEST_ORIGIN], schema: submission };

    await expect(
      guard.accept(req(), {
        ...base,
        token: { from: (b: { token: string }) => b.token, expect: {} as never },
      }),
    ).rejects.toMatchObject({ details: { path: "token.expect.tenant", reason: "not_string" } });
    await expect(
      guard.accept(req(), {
        ...base,
        token: {
          from: (b: { token: string }) => b.token,
          expect: { tenant: "tenant_1", target: "target_1" } as never,
        },
      }),
    ).rejects.toMatchObject({ details: { path: "token.expect.version" } });
    await expect(
      guard.accept(req(), {
        ...base,
        target: () => form,
        token: { from: (b: { token: string }) => b.token, expect: (() => undefined) as never },
      }),
    ).rejects.toMatchObject({ details: { path: "token.expect", reason: "not_an_object" } });
  });

  it("refuses a token key spread in as undefined instead of skipping the check", async () => {
    const { guard, request } = setup();
    const spread = { clientIp: null, origins: [TEST_ORIGIN], schema: submission, token: undefined };

    await expect(guard.accept(request({ answer: "" }), spread as never)).rejects.toMatchObject({
      details: { path: "token", reason: "not_an_object" },
    });
  });

  it("refuses function options without a target lookup, before reading anything", async () => {
    const { guard, request, events } = setup();
    const req = request({ answer: "" });

    await expect(
      guard.accept(req, {
        clientIp: null,
        origins: ((f: typeof form) => f.origins) as never,
        schema: submission,
      }),
    ).rejects.toMatchObject({ details: { path: "origins", reason: "function_without_target" } });
    await expect(
      guard.issue(request(undefined, { method: "GET" }), {
        clientIp: null,
        origins: [TEST_ORIGIN],
        claims: ((f: typeof form) => ({
          tenant: f.tenantId,
          target: f.id,
          version: f.revision,
        })) as never,
      }),
    ).rejects.toMatchObject({ details: { path: "claims", reason: "function_without_target" } });
    expect(req.bodyUsed).toBe(false);
    expect(events).toEqual([]);
  });

  it("keeps a default bound when its override is undefined, and rejects a broken one", async () => {
    const { guard, request, events } = setup();
    const long = { token: "", answer: "x".repeat(20_000), website: "" };

    const result = await guard.accept(request(long), {
      clientIp: null,
      origins: [TEST_ORIGIN],
      schema: submission,
      bounds: { maxStringLength: undefined } as never,
    });
    expect(isRefusal(result)).toBe(true);
    expect(events.at(-1)?.reason).toBe("string_too_long");

    await expect(
      guard.accept(request(long), {
        clientIp: null,
        origins: [TEST_ORIGIN],
        schema: submission,
        bounds: { maxKeys: -1 },
      }),
    ).rejects.toMatchObject({ details: { path: "bounds.maxKeys" } });
  });

  it("checks the origin before reading the body", async () => {
    const { guard, request, events } = setup();
    const req = request({ answer: "" }, { origin: "https://evil.example" });

    await guard.accept(req, { clientIp: null, origins: [TEST_ORIGIN], schema: submission });

    expect(req.bodyUsed).toBe(false);
    expect(events.map((e) => e.reason)).toEqual(["origin_mismatch"]);
  });

  it("issues a token from a Referer-only request, bound to the Referer's origin", async () => {
    const { guard } = setup();
    const req = new Request("https://intake.test/config", {
      headers: { referer: `${OTHER_ORIGIN}/pricing?x=1` },
    });

    const issued = await guard.issue(req, {
      clientIp: null,
      origins: [TEST_ORIGIN, OTHER_ORIGIN],
      claims: expect_,
    });

    expect(isRefusal(issued) ? null : issued.claims.origin).toBe(OTHER_ORIGIN);
  });

  it("never lets an origin in expect replace the request's origin", async () => {
    const { guard, token, request } = setup();
    const issued = await token({ origin: OTHER_ORIGIN });

    const result = await guard.accept(request({ token: issued, answer: "", website: "" }), {
      clientIp: null,
      origins: [TEST_ORIGIN, OTHER_ORIGIN],
      schema: submission,
      token: {
        from: (b) => b.token,
        expect: { ...expect_, origin: OTHER_ORIGIN } as never,
      },
    });

    expect(isRefusal(result)).toBe(true);
  });
});

describe("re-review fixes", () => {
  const form = { id: "target_1", tenantId: "tenant_1", revision: "1", origins: [TEST_ORIGIN] };
  const probe = { answer: "" };
  const elsewhere = "https://evil.example";

  it("throws on broken bounds even for a request the origin check would refuse", async () => {
    const { guard, request, events } = setup();
    const req = request(probe, { origin: elsewhere });

    await expect(
      guard.accept(req, {
        clientIp: null,
        origins: [TEST_ORIGIN],
        schema: submission,
        bounds: { maxDepth: 1.5 },
      }),
    ).rejects.toMatchObject({ details: { path: "bounds.maxDepth" } });
    expect(req.bodyUsed).toBe(false);
    expect(events).toEqual([]);
  });

  it("throws on an incomplete static expect before reading the body", async () => {
    const { guard, request, events } = setup();
    const req = request(probe, { origin: elsewhere });

    await expect(
      guard.accept(req, {
        clientIp: null,
        origins: [TEST_ORIGIN],
        schema: submission,
        token: { from: (b) => b.token, expect: { tenant: "tenant_1" } as never },
      }),
    ).rejects.toMatchObject({ details: { path: "token.expect.target" } });
    expect(req.bodyUsed).toBe(false);
    expect(events).toEqual([]);
  });

  it("treats a target that isn't a function like a missing lookup", async () => {
    const { guard, request } = setup();
    const origins = ((f: typeof form) => f.origins) as never;

    await expect(
      guard.accept(request(probe), {
        clientIp: null,
        target: null as never,
        origins,
        schema: submission,
      }),
    ).rejects.toMatchObject({ details: { path: "origins", reason: "function_without_target" } });
    await expect(
      guard.accept(request(probe), {
        clientIp: null,
        target: form as never,
        origins: [TEST_ORIGIN],
        schema: submission,
      }),
    ).rejects.toMatchObject({ details: { path: "target", reason: "not_a_function" } });
  });
});
