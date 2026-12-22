/** Below this many milliseconds between token issue and submit: too fast for a person. */
export const SPAM_MIN_MS_SINCE_ISSUE = 2_000;

export type SpamVerdict = "accept" | "hold" | "reject";

export interface SpamSignals {
  /** The hidden honeypot field was filled. */
  readonly honeypot: boolean;
  /** `clock.now() - claims.iat` of the verified token. */
  readonly msSinceIssue: number;
  /** The target is above its own velocity threshold (the caller measures it). */
  readonly burst: boolean;
  /** The same content arrived on the same target recently (the caller checks). */
  readonly duplicate: boolean;
}

/**
 * `reject`: the route still answers as if accepted, so a bot learns nothing,
 * and the record is never counted. `hold`: kept for a person to review.
 */
export function spamVerdict(s: SpamSignals): SpamVerdict {
  if (s.honeypot) {
    return "reject";
  }
  // a missing, negative or NaN interval is a clock or caller fault: hold it
  // rather than let it fall through as "slow enough"
  const tooFast = !Number.isFinite(s.msSinceIssue) || s.msSinceIssue < SPAM_MIN_MS_SINCE_ISSUE;
  if (tooFast || s.burst || s.duplicate) {
    return "hold";
  }
  return "accept";
}
