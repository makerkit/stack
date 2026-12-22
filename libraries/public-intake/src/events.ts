/**
 * Guard logs. Every field is an enum, a boolean or an id the server minted,
 * so no event can carry a body, an answer, an IP, a user agent or a header
 * value. Rate-limit keys (which may hold an IP) are never logged.
 */
export type GuardName =
  | "ingress"
  | "target"
  | "body"
  | "origin"
  | "payload"
  | "token"
  | "rate_limit";

export type GuardReason =
  // target: the `target` lookup of `accept` or `issue` found nothing (null or undefined)
  | "target_unavailable"
  // body
  | "declared_too_large"
  | "streamed_too_large"
  | "body_unreadable"
  // origin
  | "origin_mismatch"
  | "referer_mismatch"
  | "origin_missing"
  // payload
  | "payload_too_large"
  | "invalid_utf8"
  | "invalid_json"
  | "string_too_long"
  | "too_many_keys"
  | "too_deep"
  | "too_many_items"
  | "schema_rejected"
  | "schema_faulted"
  | "unknown_key"
  | "async_schema"
  // token
  | "token_malformed"
  | "token_bad_signature"
  | "token_bad_claims"
  | "token_expired"
  | "token_claim_mismatch"
  // limiter
  | "limit_denied"
  | "limiter_unavailable";

/** A tenant or target id taken from a token this server signed. */
export type VerifiedId = string & { readonly __verifiedId: unique symbol };

interface GuardEventBase {
  readonly level: "warn";
  readonly guard: GuardName;
  readonly reason: GuardReason;
  /** Present only when the ids come from a signature-verified token. */
  readonly tenant?: VerifiedId;
  readonly target?: VerifiedId;
}

/** A request was refused. Exactly one of these is emitted per refusal. */
export interface GuardRefusedEvent extends GuardEventBase {
  readonly outcome: "refused";
}

/**
 * A fail-open limiter could not answer and the request went on: not a
 * refusal, but a guard that silently stopped working must be visible.
 */
export interface GuardDegradedEvent extends GuardEventBase {
  readonly outcome: "degraded";
  readonly reason: "limiter_unavailable";
}

export type GuardEvent = GuardRefusedEvent | GuardDegradedEvent;
