import { readCappedBody } from "./body.ts";
import { corsHeaders } from "./cors.ts";
import { ipKey } from "./keys.ts";
import type { SpamVerdict } from "./spam.ts";
import { spamVerdict } from "./spam.ts";
import type { GuardEvent, GuardName, GuardReason, VerifiedId } from "./events.ts";
import { checkRequestOrigin, requestOrigin } from "./origin.ts";
import type { PayloadBounds } from "./payload.ts";
import { DEFAULT_PAYLOAD_BOUNDS, parsePayload } from "./payload.ts";
import type { Refusal } from "./refusal.ts";
import { isRefusal, REFUSED, TOO_LARGE, rateLimited, withHeaders } from "./refusal.ts";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Clock } from "@makerkit/stack-kit";
import { systemClock } from "@makerkit/stack-kit";

import { invalidInput } from "./errors.ts";
import type { MintClaims, TokenClaims } from "./token.ts";
import { createTokenSigner } from "./token.ts";

export type RateLimitDecision = "allowed" | "denied" | "unavailable";

/**
 * The app's limiter. `unavailable` means it could not answer (a binding or
 * database fault); the guard decides whether that refuses or allows.
 */
export interface RateLimitPort {
  consume(k: { key: string; limit: number; windowSeconds: number }): Promise<RateLimitDecision>;
}

export interface RateLimitRule {
  readonly limit: number;
  readonly windowSeconds: number;
}

/** How long a token is valid unless `tokenTtlSeconds` says otherwise: 15 minutes. */
export const DEFAULT_TOKEN_TTL_SECONDS = 900;

export interface IntakeGuardOptions {
  /** Current, then previous: each at least 32 bytes of UTF-8. */
  readonly secrets: readonly [string, (string | undefined)?];
  /** Defaults to {@link DEFAULT_TOKEN_TTL_SECONDS}. */
  readonly tokenTtlSeconds?: number;
  readonly limiter: RateLimitPort;
  /** The approximate per-IP perimeter `ingress` applies; it fails open. */
  readonly ingress: RateLimitRule;
  readonly log: (e: GuardEvent) => void;
  /** Defaults to the host clock. Pass `fakeClock()` from `@makerkit/stack-kit/testing/clock` in tests. */
  readonly clock?: Clock;
}

/** An exact limit `accept` applies after the body and token check out. */
export interface LimitRule extends RateLimitRule {
  readonly key: string;
  /** Refuse when the limiter is down. Defaults to `true`: these limits guard writes. */
  readonly failClosed?: boolean;
}

type LimitRules = ReadonlyArray<LimitRule>;

/** A value given as is, or computed from the target the `target` lookup found. */
export type FromTarget<V, G> = V | ((target: G) => V);

interface Admission<G> {
  /** The platform's client IP, such as `cf-connecting-ip`; the per-IP limit keys it with `ipKey`. */
  readonly clientIp: string | null;
  /**
   * Looks up what is being written, such as a form, after the per-IP limit and before the body
   * is read. `null` or `undefined` means unknown or closed, and gets the same refusal as
   * everything else. The
   * target it finds feeds `origins`, the token's `expect` and `limits`, and comes back on the
   * result.
   */
  readonly target?: () => G | null | undefined | Promise<G | null | undefined>;
  /** The sites allowed to write, as browsers send them: `https://example.com`. */
  readonly origins: FromTarget<ReadonlyArray<string>, G>;
}

interface AcceptBase<T, G> extends Admission<G> {
  /** Refuse a request with neither `Origin` nor `Referer`. Defaults to `true`. */
  readonly requireOriginHeader?: boolean;
  readonly schema: StandardSchemaV1<unknown, T>;
  /** Merged over {@link DEFAULT_PAYLOAD_BOUNDS}; `maxBytes` also caps the streamed body. */
  readonly bounds?: Partial<PayloadBounds>;
}

export interface AcceptOptions<T, G = undefined> extends AcceptBase<T, G> {
  readonly limits?: (ctx: {
    readonly body: T;
    readonly target: G;
  }) => LimitRules | Promise<LimitRules>;
}

export interface AcceptWithTokenOptions<T, C extends TokenClaims, G = undefined> extends AcceptBase<
  T,
  G
> {
  readonly token: {
    /** Where the token is in the parsed body, such as `(body) => body.token`. */
    readonly from: (body: T) => unknown;
    /**
     * Claims the token must carry, from your database: never from the request. `tenant`,
     * `target` and `version` are required, so a token can't move between targets; the origin
     * is bound separately.
     */
    readonly expect: FromTarget<TokenExpectation<C>, G>;
    /**
     * Require the token's `origin` to be the request's. Defaults to `true`; turn it off only for
     * clients that send no `Origin` or `Referer`, such as a native app.
     */
    readonly bindOrigin?: boolean;
  };
  readonly limits?: (ctx: {
    readonly body: T;
    readonly claims: C;
    readonly target: G;
  }) => LimitRules | Promise<LimitRules>;
}

/** What `accept` checks a token against: the three ids always, any custom claim optionally. */
export type TokenExpectation<C extends TokenClaims> = Pick<C, "tenant" | "target" | "version"> &
  Partial<Omit<C, "tenant" | "target" | "version" | "origin" | "iat" | "exp">>;

export interface Accepted<T, G = undefined> {
  readonly body: T;
  /** What the `target` lookup found; `undefined` without one. */
  readonly target: G;
  /** CORS headers for the request's origin: send them with your response. */
  readonly headers: Headers;
}

export interface AcceptedWithToken<T, C extends TokenClaims, G = undefined> extends Accepted<T, G> {
  readonly claims: C;
}

/** The claims `issue` mints: the request supplies `origin`, and `session` defaults to a UUID. */
export type IssueClaims<C extends TokenClaims> = Omit<MintClaims<C>, "origin">;

export interface IssueOptions<C extends TokenClaims, G = undefined> extends Admission<G> {
  readonly claims: FromTarget<IssueClaims<C>, G>;
}

export interface Issued<C extends TokenClaims, G = undefined> {
  readonly token: string;
  readonly claims: C;
  readonly target: G;
  /** CORS headers and `cache-control: no-store`: send them with the token. */
  readonly headers: Headers;
}

export interface IntakeGuard {
  /**
   * Every guard a public write needs, in order: the per-IP limit, the target lookup, the
   * target's origins, the streamed size cap, payload bounds and schema, the request token, then
   * exact limits. Returns the parsed body, or a refusal that carries the CORS headers once the
   * origins are known.
   */
  accept<T, C extends TokenClaims = TokenClaims, G = undefined>(
    req: Request,
    o: AcceptWithTokenOptions<T, C, G>,
  ): Promise<AcceptedWithToken<T, C, G> | Refusal>;
  accept<T, G = undefined>(req: Request, o: AcceptOptions<T, G>): Promise<Accepted<T, G> | Refusal>;
  /**
   * A token for the page asking, typically from a form's configuration route: the per-IP limit,
   * the target lookup, the target's origins, then a token bound to the request's origin.
   */
  issue<C extends TokenClaims = TokenClaims, G = undefined>(
    req: Request,
    o: IssueOptions<C, G>,
  ): Promise<Issued<C, G> | Refusal>;
  /** `spamVerdict`, timed by the guard's clock from the token's issue time. */
  spamVerdict(
    claims: TokenClaims,
    s: { readonly honeypot: boolean; readonly burst?: boolean; readonly duplicate?: boolean },
  ): SpamVerdict;
  /**
   * The per-IP perimeter, before the body is read. Fails open. `key` must be
   * non-empty (it throws otherwise): `ipKey` builds one from a client IP.
   */
  ingress(req: Request, key: string): Promise<Refusal | null>;
  readCapped(req: Request, maxBytes: number): Promise<Uint8Array | Refusal>;
  checkOrigin(
    req: Request,
    allowed: ReadonlyArray<string>,
    o: { requireHeader: boolean },
  ): Refusal | null;
  parse<T>(
    raw: Uint8Array,
    schema: StandardSchemaV1<unknown, T>,
    bounds: PayloadBounds,
  ): T | Refusal;
  mintToken<C extends TokenClaims>(claims: MintClaims<C>): Promise<string>;
  /**
   * Every failure (malformed, bad signature, expired, any claim not equal to
   * `expect`) returns the same refusal; only the log says which.
   */
  verifyToken<C extends TokenClaims>(token: string, expect: Partial<C>): Promise<C | Refusal>;
  /** Exact per-target or per-token limits: pass `failClosed: true` for writes. */
  consume(k: {
    key: string;
    limit: number;
    windowSeconds: number;
    failClosed: boolean;
  }): Promise<Refusal | null>;
}

/**
 * Guards for anonymous, cross-site public writes. `accept` runs them all in order:
 * ingress → target lookup → origin → readCapped → parse → verifyToken → consume; each but the
 * lookup is also a method of its own. Every refusal is generic to the client and logged once at `warn` with ids only.
 */
export function createIntakeGuard(o: IntakeGuardOptions): IntakeGuard {
  const clock = o.clock ?? systemClock;
  const tokens = createTokenSigner({
    secrets: o.secrets,
    ttlSeconds: o.tokenTtlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS,
    clock,
  });
  assertRule(o.ingress);

  function emit(event: GuardEvent): void {
    // a failing logger, sync or async, must not turn a clean refusal into a
    // 500 or an unhandled rejection
    try {
      const pending: unknown = o.log(event);
      if (typeof pending === "object" && pending !== null && "then" in pending) {
        Promise.resolve(pending).catch(() => undefined);
      }
    } catch {
      // see above
    }
  }

  function refuse<R extends Refusal>(
    event: { guard: GuardName; reason: GuardReason; claims?: TokenClaims },
    refusal: R,
  ): R {
    emit({
      level: "warn",
      outcome: "refused",
      guard: event.guard,
      reason: event.reason,
      ...(event.claims ? verifiedIds(event.claims) : {}),
    });
    return refusal;
  }

  async function limit(k: {
    guard: GuardName;
    key: string;
    rule: RateLimitRule;
    failClosed: boolean;
  }): Promise<Refusal | null> {
    assertRule(k.rule);
    if (typeof k.key !== "string" || k.key.length === 0) {
      throw invalidInput("key", "empty");
    }

    let decision: unknown;
    try {
      decision = await o.limiter.consume({
        key: k.key,
        limit: k.rule.limit,
        windowSeconds: k.rule.windowSeconds,
      });
    } catch {
      decision = "unavailable";
    }

    if (decision === "allowed") {
      return null;
    }
    if (decision === "denied") {
      return refuse({ guard: k.guard, reason: "limit_denied" }, rateLimited(k.rule.windowSeconds));
    }
    // 'unavailable', or anything a broken adapter returned
    if (!k.failClosed) {
      emit({
        level: "warn",
        outcome: "degraded",
        guard: k.guard,
        reason: "limiter_unavailable",
      });
      return null;
    }
    return refuse(
      { guard: k.guard, reason: "limiter_unavailable" },
      rateLimited(k.rule.windowSeconds),
    );
  }

  async function ingress(req: Request, key: string): Promise<Refusal | null> {
    if (req.bodyUsed) {
      throw invalidInput("req", "body_already_read");
    }
    return limit({ guard: "ingress", key, rule: o.ingress, failClosed: false });
  }

  async function readCapped(req: Request, maxBytes: number): Promise<Uint8Array | Refusal> {
    const body = await readCappedBody(req, maxBytes);
    if (body.ok) {
      return body.bytes;
    }
    const refusal = body.reason === "body_unreadable" ? REFUSED : TOO_LARGE;
    return refuse({ guard: "body", reason: body.reason }, refusal);
  }

  function checkOrigin(
    req: Request,
    allowed: ReadonlyArray<string>,
    requireHeader: boolean,
  ): Refusal | null {
    const check = checkRequestOrigin(req, allowed, requireHeader);
    return check.ok ? null : refuse({ guard: "origin", reason: check.reason }, REFUSED);
  }

  function parse<T>(
    raw: Uint8Array,
    schema: StandardSchemaV1<unknown, T>,
    bounds: PayloadBounds,
  ): T | Refusal {
    const parsed = parsePayload(raw, schema, bounds);
    if (parsed.ok) {
      return parsed.value;
    }
    const refusal = parsed.reason === "payload_too_large" ? TOO_LARGE : REFUSED;
    return refuse({ guard: "payload", reason: parsed.reason }, refusal);
  }

  async function verifyToken<C extends TokenClaims>(
    token: unknown,
    expect: Partial<C>,
  ): Promise<C | Refusal> {
    const verified = await tokens.verify(token, expect);
    if (verified.ok) {
      return verified.claims as C;
    }
    return refuse(
      {
        guard: "token",
        reason: verified.reason,
        ...(verified.claims ? { claims: verified.claims } : {}),
      },
      REFUSED,
    );
  }

  /** The per-IP limit, then the target lookup and its origins: shared by `accept` and `issue`. */
  async function admit(
    req: Request,
    a: Admission<unknown>,
  ): Promise<{ target: unknown; origins: ReadonlyArray<string> } | Refusal> {
    const flooding = await ingress(req, ipKey(a.clientIp));
    if (flooding) {
      return flooding;
    }
    const lookup = typeof a.target === "function" ? a.target : undefined;
    const target = lookup ? await lookup() : undefined;
    // `undefined` too: Map.get, Array.find and ORM `findFirst` report a miss that way
    if (lookup && (target === null || target === undefined)) {
      return refuse({ guard: "target", reason: "target_unavailable" }, REFUSED);
    }
    return { target, origins: resolve(a.origins, target) };
  }

  async function accept(
    req: Request,
    a: AcceptOptions<unknown, unknown> &
      Partial<AcceptWithTokenOptions<unknown, TokenClaims, unknown>>,
  ): Promise<(Accepted<unknown, unknown> & { claims?: TokenClaims }) | Refusal> {
    assertTargetFunctions(a, { origins: a.origins, "token.expect": a.token?.expect });
    // a spread `{ ...options, token: undefined }` must not silently drop the token check
    if ("token" in a && (typeof a.token !== "object" || a.token === null)) {
      throw invalidInput("token", "not_an_object");
    }
    // check the route's own wiring before any guard runs, so a miswired route fails on the
    // first request of any kind, not only on the ones that get past the origin check
    const bounds = mergeBounds(a.bounds);
    if (a.token && typeof a.token.expect !== "function") {
      expectation(a.token.expect);
    }
    const admitted = await admit(req, a);
    if (isRefusal(admitted)) {
      return admitted;
    }
    const { target, origins } = admitted;
    const headers = corsHeaders(req, origins);
    // from here on the origins are known, so the browser may read the refusal
    const fail = (refusal: Refusal) => withHeaders(refusal, new Headers(headers));

    const elsewhere = checkOrigin(req, origins, a.requireOriginHeader ?? true);
    if (elsewhere) {
      return fail(elsewhere);
    }
    const raw = await readCapped(req, bounds.maxBytes);
    if (isRefusal(raw)) {
      return fail(raw);
    }
    const body = parse(raw, a.schema, bounds);
    if (isRefusal(body)) {
      return fail(body);
    }

    let claims: TokenClaims | undefined;
    if (a.token) {
      const expect = expectation(resolve(a.token.expect, target));
      if (a.token.bindOrigin ?? true) {
        const origin = requestOrigin(req);
        if (origin === null) {
          // only reachable with `requireOriginHeader: false`: a token can't bind no origin
          return fail(refuse({ guard: "origin", reason: "origin_missing" }, REFUSED));
        }
        expect["origin"] = origin;
      }
      const verified = await verifyToken(a.token.from(body), expect);
      if (isRefusal(verified)) {
        return fail(verified);
      }
      claims = verified;
    }

    const rules = a.limits
      ? await a.limits({ body, target, ...(claims ? { claims } : {}) } as never)
      : [];
    for (const rule of rules) {
      const limited = await limit({
        guard: "rate_limit",
        key: rule.key,
        rule,
        failClosed: rule.failClosed ?? true,
      });
      if (limited) {
        return fail(limited);
      }
    }
    return claims ? { body, target, claims, headers } : { body, target, headers };
  }

  return {
    accept: accept as IntakeGuard["accept"],

    async issue<C extends TokenClaims, G>(
      req: Request,
      i: IssueOptions<C, G>,
    ): Promise<Issued<C, G> | Refusal> {
      assertTargetFunctions(i as Admission<unknown>, { origins: i.origins, claims: i.claims });
      const admitted = await admit(req, i as Admission<unknown>);
      if (isRefusal(admitted)) {
        return admitted;
      }
      const target = admitted.target as G;
      const headers = corsHeaders(req, admitted.origins);
      headers.set("cache-control", "no-store");
      const fail = (refusal: Refusal) => withHeaders(refusal, new Headers(headers));
      const elsewhere = checkOrigin(req, admitted.origins, true);
      if (elsewhere) {
        return fail(elsewhere);
      }
      const origin = requestOrigin(req);
      if (origin === null) {
        // checkOrigin matched a header, so this is unreachable; refuse rather than assume
        return fail(refuse({ guard: "origin", reason: "origin_missing" }, REFUSED));
      }
      const claims = resolve(i.claims, target);
      const minted = await tokens.mint({ ...claims, origin } as MintClaims<C>);
      return { token: minted.token, claims: minted.claims as C, target, headers };
    },

    spamVerdict(claims, s) {
      return spamVerdict({
        honeypot: s.honeypot,
        msSinceIssue: clock.now().getTime() - claims.iat,
        burst: s.burst ?? false,
        duplicate: s.duplicate ?? false,
      });
    },

    ingress,
    readCapped,
    checkOrigin: (req, allowed, { requireHeader }) => checkOrigin(req, allowed, requireHeader),
    parse,
    mintToken: async (claims) => (await tokens.mint(claims)).token,
    verifyToken,

    consume({ key, limit: max, windowSeconds, failClosed }) {
      return limit({
        guard: "rate_limit",
        key,
        rule: { limit: max, windowSeconds },
        failClosed,
      });
    },
  };
}

/**
 * A function option reads the `target` lookup's result; without a lookup it would receive
 * `undefined` and fail on every request, so refuse the wiring up front.
 */
function assertTargetFunctions(a: Admission<unknown>, options: Record<string, unknown>): void {
  if (typeof a.target === "function") {
    return;
  }
  if (a.target !== undefined && a.target !== null) {
    throw invalidInput("target", "not_a_function");
  }
  for (const [path, value] of Object.entries(options)) {
    if (typeof value === "function") {
      throw invalidInput(path, "function_without_target");
    }
  }
}

/** The token's expected claims; tenant, target and version must be given, as strings. */
function expectation(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw invalidInput("token.expect", "not_an_object");
  }
  const expect: Record<string, unknown> = { ...value };
  for (const key of ["tenant", "target", "version"] as const) {
    if (typeof expect[key] !== "string") {
      throw invalidInput(`token.expect.${key}`, "not_string");
    }
  }
  return expect;
}

/** `bounds` over the defaults; an `undefined` entry keeps the default instead of disabling it. */
function mergeBounds(partial: Partial<PayloadBounds> | undefined): PayloadBounds {
  const merged: Record<string, number> = { ...DEFAULT_PAYLOAD_BOUNDS };
  for (const [key, value] of Object.entries(partial ?? {})) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw invalidInput(`bounds.${key}`, "not_non_negative_integer");
    }
  }
  return merged as unknown as PayloadBounds;
}

function resolve<V, G>(value: FromTarget<V, G>, target: G): V {
  return typeof value === "function" ? (value as (target: G) => V)(target) : value;
}

function assertRule(rule: RateLimitRule): void {
  if (!Number.isSafeInteger(rule.limit) || rule.limit <= 0) {
    throw invalidInput("limit", "not_positive_integer");
  }
  if (!Number.isSafeInteger(rule.windowSeconds) || rule.windowSeconds <= 0) {
    throw invalidInput("windowSeconds", "not_positive_integer");
  }
}

// The ids of a token whose signature verified: we minted them, so they are
// ours and never respondent input.
function verifiedIds(claims: TokenClaims) {
  return {
    tenant: claims.tenant as VerifiedId,
    target: claims.target as VerifiedId,
  };
}
