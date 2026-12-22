import { describe, expect, it } from "vite-plus/test";

import { corsHeaders, preflightResponse, REFUSED, refusalResponse } from "../src/index.ts";
import { rateLimited, withHeaders } from "../src/refusal.ts";

const from = (origin: string | null, method = "OPTIONS") =>
  new Request("https://intake.test/forms/1/submit", {
    method,
    headers: origin === null ? {} : { origin },
  });

describe("corsHeaders", () => {
  it("echoes a listed origin and always varies on Origin", () => {
    const headers = corsHeaders(from("https://example.com"), ["https://Example.com/pricing"]);

    expect(headers.get("access-control-allow-origin")).toBe("https://example.com");
    expect(headers.get("access-control-expose-headers")).toBe("Retry-After");
    expect(headers.get("vary")).toBe("Origin");
  });

  it("grants nothing to an unlisted, opaque or missing origin", () => {
    for (const origin of ["https://evil.example", "null", "https://example.com.evil", null]) {
      const headers = corsHeaders(from(origin), ["https://example.com"]);
      expect(headers.get("access-control-allow-origin")).toBeNull();
      expect(headers.get("vary")).toBe("Origin");
    }
  });

  it("never treats a Referer as a CORS origin", () => {
    const req = new Request("https://intake.test/x", {
      headers: { referer: "https://example.com/page" },
    });

    expect(corsHeaders(req, ["https://example.com"]).has("access-control-allow-origin")).toBe(
      false,
    );
  });
});

describe("preflightResponse", () => {
  it("answers 204 with the defaults for a listed origin", () => {
    const response = preflightResponse(from("https://example.com"), ["https://example.com"]);

    expect(response.status).toBe(204);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "access-control-allow-origin": "https://example.com",
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "600",
      vary: "Origin",
    });
  });

  it("takes custom methods, headers and cache time", () => {
    const response = preflightResponse(from("https://example.com"), ["https://example.com"], {
      methods: ["POST", "PUT"],
      headers: ["content-type", "x-request-id"],
      maxAgeSeconds: 60,
    });

    expect(response.headers.get("access-control-allow-methods")).toBe("POST, PUT");
    expect(response.headers.get("access-control-allow-headers")).toBe("content-type, x-request-id");
    expect(response.headers.get("access-control-max-age")).toBe("60");
  });

  it("answers an unlisted origin, or an unknown target, with the generic refusal", async () => {
    const unlisted = preflightResponse(from("https://evil.example"), ["https://example.com"]);
    const unknown = preflightResponse(from("https://example.com"), []);

    for (const response of [unlisted, unknown]) {
      expect(response.status).toBe(400);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
      expect(await response.text()).toBe('{"error":"unavailable"}');
    }
  });
});

describe("refusal headers", () => {
  it("sends a refusal's own headers, lets cors override them, and protects the rest", () => {
    const refusal = withHeaders(
      rateLimited(30),
      new Headers({
        "access-control-allow-origin": "https://example.com",
        "content-type": "text/html",
        "retry-after": "0",
        "cache-control": "public",
      }),
    );

    const response = refusalResponse(refusal, {
      "access-control-allow-origin": "https://b.example",
    });

    expect(response.headers.get("access-control-allow-origin")).toBe("https://b.example");
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("retry-after")).toBe("30");
  });

  it("varies every refusal on Origin, keeping any vary the caller adds", () => {
    expect(refusalResponse(REFUSED).headers.get("vary")).toBe("Origin");
    expect(refusalResponse(REFUSED, { vary: "Accept-Encoding, origin" }).headers.get("vary")).toBe(
      "Origin, Accept-Encoding",
    );
  });

  it("keeps the grant from a one-shot iterable", () => {
    const grant = new Headers({ "access-control-allow-origin": "https://example.com" });

    // runtimes accept any iterable of pairs; the type only names arrays, records and Headers
    const response = refusalResponse(REFUSED, grant.entries() as never);

    expect(response.headers.get("access-control-allow-origin")).toBe("https://example.com");
  });

  it("keeps Retry-After for the guard: never from a caller, only on a rate limit", () => {
    expect(refusalResponse(REFUSED, { "retry-after": "0" }).headers.has("retry-after")).toBe(false);
    const limited = rateLimited(30);
    expect(refusalResponse(limited, { "retry-after": "0" }).headers.get("retry-after")).toBe("30");
  });

  it("leaves expose-headers off a preflight", () => {
    const req = new Request("https://intake.test/submit", {
      method: "OPTIONS",
      headers: { origin: "https://example.com" },
    });

    const response = preflightResponse(req, ["https://example.com"]);

    expect(response.status).toBe(204);
    expect(response.headers.has("access-control-expose-headers")).toBe(false);
  });

  it("leaves the shared REFUSED untouched", () => {
    withHeaders(REFUSED, new Headers({ "x-a": "1" }));

    expect(REFUSED.headers).toBeUndefined();
    expect(Object.isFrozen(withHeaders(REFUSED, new Headers()))).toBe(true);
  });
});
