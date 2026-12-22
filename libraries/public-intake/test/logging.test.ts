import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_PAYLOAD_BOUNDS, isRefusal, refusalResponse } from "../src/index.ts";
import type { GuardEvent, Refusal, TokenClaims } from "../src/index.ts";
import { strippingObject } from "./schemas.ts";
import { bytes, guardLoggingTo, post, setup } from "./support.ts";

const PRINTABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A random value that can't occur in an event by chance. */
function marker(label: string) {
  const random = crypto.getRandomValues(new Uint8Array(16));
  const suffix = Array.from(random, (b) => PRINTABLE[b % PRINTABLE.length]).join("");
  return `${label}${suffix}`;
}

const answer = strippingObject(["text"], 20);

/**
 * Runs every guard once in a way that refuses, with markers planted in each
 * piece of respondent input, and returns the refusals and captured events.
 */
async function refuseEverything() {
  const m = {
    body: marker("BODY"),
    origin: marker("ORIGIN"),
    referer: marker("REFERER"),
    agent: marker("AGENT"),
    ip: `203.0.113.${marker("IP")}`,
    session: marker("SESSION"),
  };
  const headers = {
    origin: `https://${m.origin.toLowerCase()}.example`,
    referer: `https://${m.referer.toLowerCase()}.example/${m.body}`,
    "user-agent": m.agent,
  };
  const { guard, events, limiterReturns } = setup();
  const token = await guard.mintToken<TokenClaims>({
    tenant: "org_1",
    target: "dest_1",
    version: "rev_1",
    session: "sess_1",
    origin: "https://founder.example",
  });

  const refusals: Array<unknown> = [];
  // events per guard call, so a double emit can't hide a missed one
  const emitted: Array<number> = [];
  const record = async (run: () => unknown) => {
    const before = events.length;
    refusals.push(await run());
    emitted.push(events.length - before);
  };

  await record(() =>
    guard.checkOrigin(post("{}", headers), ["https://founder.example"], {
      requireHeader: true,
    }),
  );
  await record(() => guard.readCapped(post(`"${m.body.repeat(20)}"`, headers), 16));
  for (const body of [
    JSON.stringify({ text: m.body.repeat(10) }), // schema: too long
    JSON.stringify({ text: "ok", [m.body]: m.body }), // unknown key
    `{"text":"${m.body}`, // invalid JSON
    JSON.stringify({ text: m.body.repeat(1_000) }), // over the string bound
  ]) {
    await record(() => guard.parse(bytes(body), answer, DEFAULT_PAYLOAD_BOUNDS));
  }
  await record(() => guard.verifyToken(`${m.body}.${m.session}`, {}));
  await record(() => guard.verifyToken(token, { session: m.session }));
  // accept and issue: an unknown target, an unlisted site, a token with no origin to bind
  await record(() =>
    guard.accept(post(JSON.stringify({ text: m.body }), headers), {
      clientIp: m.ip,
      target: async () => null,
      origins: ["https://founder.example"],
      schema: answer,
    }),
  );
  await record(() =>
    guard.accept(post(JSON.stringify({ text: "ok" }), headers), {
      clientIp: m.ip,
      origins: ["https://founder.example"],
      schema: answer,
    }),
  );
  await record(() =>
    guard.accept(post(JSON.stringify({ text: "ok" }), { "user-agent": m.agent }), {
      clientIp: m.ip,
      origins: ["https://founder.example"],
      requireOriginHeader: false,
      schema: answer,
      token: {
        from: () => m.session,
        expect: { tenant: "org_1", target: "dest_1", version: "rev_1" },
      },
    }),
  );
  await record(() =>
    guard.issue(new Request("https://intake.test/config", { headers }), {
      clientIp: m.ip,
      origins: ["https://founder.example"],
      claims: { tenant: "org_1", target: "dest_1", version: "rev_1" },
    }),
  );
  limiterReturns("denied");
  await record(() => guard.ingress(post("{}", headers), m.ip));
  await record(() =>
    guard.consume({
      key: `dest_1:${m.ip}`,
      limit: 1,
      windowSeconds: 60,
      failClosed: true,
    }),
  );
  limiterReturns("throw");
  await record(() =>
    guard.consume({
      key: `token:${m.session}`,
      limit: 1,
      windowSeconds: 60,
      failClosed: true,
    }),
  );

  return { refusals, events, emitted, markers: Object.values(m) };
}

describe("guard events", () => {
  it("emits exactly one warn event per refusal", async () => {
    const { refusals, events, emitted } = await refuseEverything();

    expect(refusals.every(isRefusal)).toBe(true);
    expect(emitted).toEqual(refusals.map(() => 1));
    for (const event of events) {
      expect(event).toMatchObject({ level: "warn", outcome: "refused" });
    }
  });

  it("never carries a body, header value, IP or claim other than verified ids", async () => {
    for (let run = 0; run < 5; run++) {
      const { refusals, events, markers } = await refuseEverything();
      // case-insensitive: hosts reach the guard lowercased
      const logged = JSON.stringify(events).toLowerCase();
      const answered = (
        await Promise.all(refusals.map((r) => refusalResponse(r as Refusal).text()))
      )
        .join("")
        .toLowerCase();

      for (const value of markers) {
        expect(logged).not.toContain(value.toLowerCase());
        expect(answered).not.toContain(value.toLowerCase());
      }
    }
  });

  it("names the verified target and tenant only for a token this server signed", async () => {
    const { events } = await refuseEverything();
    const tokenEvents = events.filter((e) => e.guard === "token");

    expect(tokenEvents).toEqual<Array<GuardEvent>>([
      {
        level: "warn",
        outcome: "refused",
        guard: "token",
        reason: "token_malformed",
      },
      {
        level: "warn",
        outcome: "refused",
        guard: "token",
        reason: "token_claim_mismatch",
        tenant: "org_1" as never,
        target: "dest_1" as never,
      },
    ]);
  });

  it("keeps refusing cleanly when an async logger rejects", async () => {
    const guard = guardLoggingTo(() => Promise.reject(new Error("log sink down")) as never);

    const result = await guard.readCapped(post("x".repeat(20)), 10);

    expect(isRefusal(result)).toBe(true);
  });

  it("keeps refusing cleanly when the logger throws", async () => {
    const guard = guardLoggingTo(() => {
      throw new Error("log sink down");
    });

    const result = await guard.readCapped(post("x".repeat(20)), 10);

    expect(isRefusal(result)).toBe(true);
  });
});
