import { describe, expect, it } from "vite-plus/test";

import {
  REFUSED,
  createIntakeGuard,
  isPublicIntakeError,
  isRefusal,
  refusalResponse,
} from "../src/index.ts";
import type { TokenClaims } from "../src/index.ts";
import { SECRET_A, SECRET_B, SECRET_C, START, responseBytes, setup } from "./support.ts";

interface FormClaims extends TokenClaims {
  readonly placement: string;
}

const claims = {
  tenant: "org_1",
  target: "dest_1",
  version: "rev_3",
  session: "sess_1",
  origin: "https://founder.example",
  placement: "pricing-page",
};

const expected = {
  tenant: "org_1",
  target: "dest_1",
  version: "rev_3",
  session: "sess_1",
  origin: "https://founder.example",
};

const mint = (guard: ReturnType<typeof setup>["guard"]) => guard.mintToken<FormClaims>(claims);

function flipLastChar(token: string) {
  const last = token.at(-1) === "A" ? "Q" : "A";
  return token.slice(0, -1) + last;
}

describe("request tokens", () => {
  it("round-trips typed claims and stamps issue and expiry from the clock", async () => {
    const { guard } = setup();
    const verified = await guard.verifyToken<FormClaims>(await mint(guard), expected);

    expect(verified).toEqual({
      ...claims,
      iat: START.getTime(),
      exp: START.getTime() + 900_000,
    });
  });

  it("verifies a token minted with the previous secret", async () => {
    const before = setup({ secrets: [SECRET_B] });
    const after = setup({ secrets: [SECRET_A, SECRET_B] });

    const verified = await after.guard.verifyToken(await mint(before.guard), expected);

    expect(isRefusal(verified)).toBe(false);
  });

  it("accepts an unset previous secret, as an optional env var gives it", async () => {
    const previous: string | undefined = undefined;
    const { guard } = setup({ secrets: [SECRET_A, previous] });

    expect(isRefusal(await guard.verifyToken(await mint(guard), expected))).toBe(false);
  });

  it("expires by the injected clock", async () => {
    const { guard, clock } = setup();
    const token = await mint(guard);

    clock.set(START.getTime() + 900_000 - 1);
    expect(isRefusal(await guard.verifyToken(token, expected))).toBe(false);
    clock.set(START.getTime() + 900_000);
    expect(isRefusal(await guard.verifyToken(token, expected))).toBe(true);
  });

  it("gives one identical refusal and response for every failure", async () => {
    const { guard, clock } = setup();
    const token = await mint(guard);
    const [payload = "", mac = ""] = token.split(".");
    const stranger = setup({ secrets: [SECRET_C] });

    const failures = [
      guard.verifyToken(await mint(stranger.guard), expected),
      guard.verifyToken(token, { ...expected, session: "sess_2" }),
      guard.verifyToken(token, { ...expected, origin: "https://evil.example" }),
      guard.verifyToken(token, { ...expected, target: "dest_2" }),
      guard.verifyToken<FormClaims>(token, { placement: "other" }),
      guard.verifyToken(token.slice(0, -5), expected),
      guard.verifyToken(flipLastChar(token), expected),
      guard.verifyToken(`${flipLastChar(payload)}.${mac}`, expected),
      guard.verifyToken("", expected),
      guard.verifyToken("not-a-token", expected),
      guard.verifyToken(`${token}.extra`, expected),
    ];
    const refusals = await Promise.all(failures);
    clock.set(START.getTime() + 3_600_000);
    refusals.push(await guard.verifyToken(token, expected));

    // an application's own refusal (an unknown target, say) is the same object
    refusals.push(REFUSED);
    const first = refusals[0];
    for (const refusal of refusals) {
      expect(isRefusal(refusal)).toBe(true);
      expect(refusal).toBe(first);
    }
    const responses = await Promise.all(
      refusals.map((r) => responseBytes(refusalResponse(r as never))),
    );
    for (const response of responses) {
      expect(response).toEqual(responses[0]);
    }
    expect(responses[0]?.status).toBe(400);
  });

  it("treats an expectation present as undefined as a mismatch, not a wildcard", async () => {
    const { guard } = setup();
    // what a caller without exactOptionalPropertyTypes passes for a missing cookie
    const missingSession = { ...expected, session: undefined } as never;

    expect(isRefusal(await guard.verifyToken(await mint(guard), missingSession))).toBe(true);
  });

  it("refuses every token when the clock returns an invalid date", async () => {
    let time = START.getTime();
    const guard = createIntakeGuard({
      secrets: [SECRET_A],
      tokenTtlSeconds: 900,
      limiter: { consume: async () => "allowed" },
      ingress: { limit: 1, windowSeconds: 1 },
      log: () => undefined,
      clock: { now: () => new Date(time) },
    });
    const token = await mint(guard);

    time = Number.NaN;

    expect(isRefusal(await guard.verifyToken(token, expected))).toBe(true);
    await expect(mint(guard)).rejects.toSatisfy((error) =>
      isPublicIntakeError(error, "INVALID_INPUT"),
    );
  });

  it("refuses to mint claims no request could match", async () => {
    const { guard } = setup();
    const refusal = (path: string) =>
      expect.toSatisfy(
        (error) => isPublicIntakeError(error, "INVALID_INPUT") && error.details["path"] === path,
      );

    await expect(guard.mintToken({ ...claims, session: "" })).rejects.toEqual(
      refusal("claims.session"),
    );
    await expect(guard.mintToken({ ...claims, tenant: "org\u0000" })).rejects.toEqual(
      refusal("claims.tenant"),
    );
    for (const origin of [
      "https://founder.example/",
      "https://FOUNDER.example",
      "founder.example",
      "blob:https://founder.example/1",
    ]) {
      await expect(guard.mintToken({ ...claims, origin })).rejects.toEqual(
        refusal("claims.origin"),
      );
    }
    await expect(guard.mintToken({ ...claims, nested: { a: 1 } } as never)).rejects.toEqual(
      refusal("claims.nested"),
    );
  });

  it("refuses a second spelling of the same signature", async () => {
    const { guard } = setup();
    const token = await mint(guard);
    // a 32-byte MAC is 43 base64url characters; the last carries 2 unused bits
    const last = token.at(-1) ?? "";
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const sibling = alphabet[alphabet.indexOf(last) ^ 1] ?? "";

    const verified = await guard.verifyToken(token.slice(0, -1) + sibling, expected);

    expect(isRefusal(verified)).toBe(true);
  });

  it("refuses to construct with a secret under 32 bytes, without echoing it", () => {
    const short = "too-short-secret-value";
    const build = (secrets: readonly [string, string?]) => () =>
      createIntakeGuard({
        secrets,
        tokenTtlSeconds: 900,
        limiter: { consume: async () => "allowed" },
        ingress: { limit: 1, windowSeconds: 1 },
        log: () => undefined,
      });
    const thrown = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    const current = thrown(build([short]));
    const previous = thrown(build([SECRET_A, short]));

    expect(isPublicIntakeError(current, "INVALID_INPUT")).toBe(true);
    expect(current).toMatchObject({
      details: { path: "secrets[0]", reason: "shorter_than_32_bytes" },
    });
    expect(previous).toMatchObject({ details: { path: "secrets[1]" } });
    expect(JSON.stringify(current) + String(current)).not.toContain(short);
    // 16 two-byte characters are 32 bytes
    expect(build(["é".repeat(16)])).not.toThrow();
  });
});
