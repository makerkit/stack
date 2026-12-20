import { readCappedBody } from "./body.ts";
import type { GuardEvent, GuardName, GuardReason, VerifiedId } from "./events.ts";
import { checkRequestOrigin } from "./origin.ts";
import type { PayloadBounds } from "./payload.ts";
import { parsePayload } from "./payload.ts";
import type { Refusal } from "./refusal.ts";
import { REFUSED, TOO_LARGE, rateLimited } from "./refusal.ts";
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

export interface IntakeGuardOptions {
  /** Current, then previous: each at least 32 bytes of UTF-8. */
  readonly secrets: readonly [string, (string | undefined)?];
  readonly tokenTtlSeconds: number;
  readonly limiter: RateLimitPort;
  /** The approximate per-IP perimeter `ingress` applies; it fails open. */
  readonly ingress: RateLimitRule;
  readonly log: (e: GuardEvent) => void;
  /** Defaults to the host clock. Pass `fakeClock()` from `@makerkit/stack-kit/testing/clock` in tests. */
  readonly clock?: Clock;
}

export interface IntakeGuard {
  /**
   * The per-IP perimeter, before the body is read. Fails open. `key` must be
   * non-empty (it throws otherwise): when the platform gives no client IP,
   * the adapter picks a shared fallback key.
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
 * Guards for anonymous, cross-site public writes. Routes call them in order:
 * ingress → origin → readCapped → parse → verifyToken → consume. Every
 * refusal is generic to the client and logged once at `warn` with ids only.
 */
export function createIntakeGuard(o: IntakeGuardOptions): IntakeGuard {
  const tokens = createTokenSigner({
    secrets: o.secrets,
    ttlSeconds: o.tokenTtlSeconds,
    clock: o.clock ?? systemClock,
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

  return {
    async ingress(req, key) {
      if (req.bodyUsed) {
        throw invalidInput("req", "body_already_read");
      }
      return limit({
        guard: "ingress",
        key,
        rule: o.ingress,
        failClosed: false,
      });
    },

    async readCapped(req, maxBytes) {
      const body = await readCappedBody(req, maxBytes);
      if (body.ok) {
        return body.bytes;
      }
      const refusal = body.reason === "body_unreadable" ? REFUSED : TOO_LARGE;
      return refuse({ guard: "body", reason: body.reason }, refusal);
    },

    checkOrigin(req, allowed, { requireHeader }) {
      const check = checkRequestOrigin(req, allowed, requireHeader);
      return check.ok ? null : refuse({ guard: "origin", reason: check.reason }, REFUSED);
    },

    parse(raw, schema, bounds) {
      const parsed = parsePayload(raw, schema, bounds);
      if (parsed.ok) {
        return parsed.value;
      }
      const refusal = parsed.reason === "payload_too_large" ? TOO_LARGE : REFUSED;
      return refuse({ guard: "payload", reason: parsed.reason }, refusal);
    },

    mintToken: (claims) => tokens.mint(claims),

    async verifyToken<C extends TokenClaims>(
      token: string,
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
    },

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
