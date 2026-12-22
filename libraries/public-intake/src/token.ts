import type { Clock } from "@makerkit/stack-kit";
import { validateId } from "@makerkit/stack-kit";

import { invalidInput } from "./errors.ts";
import { webOrigin } from "./origin.ts";

/**
 * What a request token binds. The caller chooses the ids; the guard sets
 * `iat` and `exp` (epoch milliseconds) from its clock and TTL when minting,
 * so a caller can never mint a token that doesn't expire. Extra claims a
 * caller adds must be strings, finite numbers, booleans or null.
 */
export interface TokenClaims {
  readonly tenant: string;
  readonly target: string;
  readonly version: string;
  readonly session: string;
  readonly origin: string;
  /** Issued at, epoch ms: the spam verdict's "time since issue" reads it. */
  readonly iat: number;
  /** Expires at, epoch ms. */
  readonly exp: number;
}

/**
 * The claims a caller passes to `mintToken`: everything but the times. `session` defaults to a
 * random UUID, a fresh session per token.
 */
export type MintClaims<C extends TokenClaims> = Omit<C, "iat" | "exp" | "session"> & {
  readonly session?: string;
};

export type TokenFailure =
  | "token_malformed"
  | "token_bad_signature"
  | "token_bad_claims"
  | "token_expired"
  | "token_claim_mismatch";

export type VerifiedToken =
  | { readonly ok: true; readonly claims: TokenClaims }
  | {
      readonly ok: false;
      readonly reason: TokenFailure;
      /** Set once the signature has verified: these ids are ours. */
      readonly claims?: TokenClaims;
    };

const MIN_SECRET_BYTES = 32;
// far above any real token; bounds the work an attacker can make us do
const MAX_TOKEN_LENGTH = 4_096;
const SIGNATURE_BYTES = 32;
const ID_CLAIMS = ["tenant", "target", "version", "session", "origin"] as const;
const TIME_CLAIMS = ["iat", "exp"] as const;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * HMAC-SHA-256 request tokens: `base64url(canonical claims).base64url(mac)`.
 * Signs with the current secret; verifies with current or previous, so a
 * rotation never breaks tokens already in respondents' browsers.
 */
export function createTokenSigner(o: {
  secrets: readonly [string, (string | undefined)?];
  ttlSeconds: number;
  clock: Clock;
}) {
  const [current, previous] = o.secrets;
  const signing = hmacKey(current, { path: "secrets[0]", usages: ["sign", "verify"] });
  const verifiers = [signing];
  if (previous !== undefined && previous !== current) {
    verifiers.push(hmacKey(previous, { path: "secrets[1]", usages: ["verify"] }));
  }
  if (!Number.isSafeInteger(o.ttlSeconds) || o.ttlSeconds <= 0) {
    throw invalidInput("tokenTtlSeconds", "not_positive_integer");
  }
  const ttlMs = o.ttlSeconds * 1000;

  async function mint<C extends TokenClaims>(
    claims: MintClaims<C>,
  ): Promise<{ token: string; claims: TokenClaims }> {
    const iat = o.clock.now().getTime();
    if (!Number.isFinite(iat)) {
      throw invalidInput("clock", "invalid_date");
    }
    const full: Record<string, unknown> = {
      ...claims,
      session: claims.session ?? crypto.randomUUID(),
      iat,
      exp: iat + ttlMs,
    };
    assertMintable(full);

    const payload = base64UrlEncode(encoder.encode(canonicalJson(full)));
    const mac = await crypto.subtle.sign("HMAC", await signing(), encoder.encode(payload));
    const token = `${payload}.${base64UrlEncode(new Uint8Array(mac))}`;
    if (token.length > MAX_TOKEN_LENGTH) {
      throw invalidInput("claims", "too_large");
    }
    return { token, claims: full as unknown as TokenClaims };
  }

  async function verify(
    token: unknown,
    expect: Readonly<Record<string, unknown>>,
  ): Promise<VerifiedToken> {
    const parts = splitToken(token);
    if (!parts) {
      return { ok: false, reason: "token_malformed" };
    }

    // crypto.subtle.verify compares in constant time; the payload is read
    // only after a key has vouched for it
    const message = encoder.encode(parts.payload);
    let signed = false;
    for (const key of verifiers) {
      if (await crypto.subtle.verify("HMAC", await key(), parts.mac, message)) {
        signed = true;
        break;
      }
    }
    if (!signed) {
      return { ok: false, reason: "token_bad_signature" };
    }

    const claims = decodeClaims(parts.payload);
    if (!claims) {
      return { ok: false, reason: "token_bad_claims" };
    }
    const now = o.clock.now().getTime();
    // an Invalid Date compares false with everything: refuse, never accept
    if (!Number.isFinite(now) || claims.exp <= now) {
      return { ok: false, reason: "token_expired", claims };
    }
    const actual = claims as unknown as Readonly<Record<string, unknown>>;
    for (const [key, value] of Object.entries(expect)) {
      // a key present with `undefined` (a missing cookie, say) is a mismatch:
      // skipping it would silently drop that binding
      if (actual[key] !== value) {
        return { ok: false, reason: "token_claim_mismatch", claims };
      }
    }
    return { ok: true, claims };
  }

  return { mint, verify };
}

function hmacKey(secret: unknown, o: { path: string; usages: Array<"sign" | "verify"> }) {
  const bytes = typeof secret === "string" ? encoder.encode(secret) : null;
  if (!bytes || bytes.byteLength < MIN_SECRET_BYTES) {
    // never echo the secret, or its length, into an error
    throw invalidInput(o.path, "shorter_than_32_bytes");
  }
  let imported: Promise<CryptoKey> | undefined;
  return () => {
    imported ??= crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      o.usages,
    );
    return imported;
  };
}

function assertMintable(claims: Record<string, unknown>): void {
  // ids follow the Stack-wide rule, so an id one library accepts this one does
  for (const key of ["tenant", "target", "version", "session"] as const) {
    const rejection = validateId(claims[key]);
    if (rejection) {
      throw invalidInput(`claims.${key}`, rejection);
    }
  }
  // the origin must be spelled as `requestOrigin` reports it, or no request
  // could ever match the token
  const origin = claims["origin"];
  if (typeof origin !== "string" || webOrigin(origin) !== origin) {
    throw invalidInput("claims.origin", "not_a_web_origin");
  }
  for (const [key, value] of Object.entries(claims)) {
    const primitive =
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value));
    if (!primitive) {
      throw invalidInput(`claims.${key}`, "not_json_primitive");
    }
  }
}

function canonicalJson(claims: Record<string, unknown>): string {
  const sorted = Object.keys(claims)
    .sort((a, b) => (a < b ? -1 : 1))
    .map((key) => [key, claims[key]] as const);
  return JSON.stringify(Object.fromEntries(sorted));
}

function splitToken(token: unknown): { payload: string; mac: Uint8Array<ArrayBuffer> } | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }
  const parts = token.split(".");
  const [payload, mac] = parts;
  if (parts.length !== 2 || !payload || !mac) {
    return null;
  }
  if (!BASE64URL.test(payload)) {
    return null;
  }
  const macBytes = base64UrlDecode(mac);
  if (!macBytes || macBytes.byteLength !== SIGNATURE_BYTES) {
    return null;
  }
  // one spelling per token: unused trailing bits would otherwise give four
  // strings for one signature and slip past a limit keyed by the token
  if (base64UrlEncode(macBytes) !== mac) {
    return null;
  }
  return { payload, mac: macBytes };
}

function decodeClaims(payload: string): TokenClaims | null {
  const bytes = base64UrlDecode(payload);
  if (!bytes) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const shaped =
    ID_CLAIMS.every((key) => typeof record[key] === "string") &&
    TIME_CLAIMS.every((key) => Number.isFinite(record[key]));
  return shaped ? (record as unknown as TokenClaims) : null;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  // a length of 1 mod 4 is never valid base64
  if (!BASE64URL.test(text) || text.length % 4 === 1) {
    return null;
  }
  let binary: string;
  try {
    binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
