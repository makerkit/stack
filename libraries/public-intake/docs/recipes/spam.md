# Spam

Keep bots out of your results without tracking anyone. `guard.spamVerdict` combines four signals into `accept`, `hold` or `reject`. The guard measures one itself and your route measures the rest. This recipe shows how to measure each one, how to run a review queue for held submissions, and when to add a challenge. It builds on the submit route from the [embedded forms recipe](embedded-forms.md#guard-the-submission).

The examples use these values from your application:

<!-- snippet:preamble -->

```ts
import type { IntakeGuard, RateLimitPort, TokenClaims } from "@makerkit/public-intake";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

declare const guard: IntakeGuard;
declare const limiter: RateLimitPort;
declare const db: SqlExecutor;
```

## The signals

| Signal      | Catches                                       | Measured by                                                                            |
| ----------- | --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `honeypot`  | bots that fill every field                    | a hidden field that arrives non-empty ([markup](same-site-forms.md#hide-the-honeypot)) |
| timing      | bots that submit the moment the form loads    | the guard: its clock against the token's issue time                                    |
| `burst`     | a flood on one form, even from many addresses | the form's submissions per minute against a threshold                                  |
| `duplicate` | the same text pasted again and again          | a hash of the normalized answers seen recently on the same form                        |

A filled honeypot is `reject`: answer as if accepted, and never store or count the submission. Every other signal is `hold`: people can be fast, go viral or paste a template, so keep the submission and let a person decide.

## Time since the form loaded

`guard.spamVerdict(claims, signals)` measures this for you: the guard's clock minus the token's `iat`. Under `SPAM_MIN_MS_SINCE_ISSUE` (2,000 ms) is `hold`, because few people can read a question and answer it faster.

Mint the token when the form mounts, not when the page loads, so a long page doesn't hide a fast submission. For a one-click form, such as a single rating, a fast submission is normal. Use the pure `spamVerdict` there, passing `msSinceIssue: Number.MAX_SAFE_INTEGER`, and rely on the other signals.

## Bursts

Ask your limiter whether the form is over a per-minute threshold, but treat `"denied"` as a signal instead of a refusal. A burst then holds submissions for review instead of losing them. On Cloudflare, configure a binding with the same limit and a 60-second period, `"30/60"` for the threshold below. This calls the limiter directly, not through the guard, so a missing binding logs no `degraded` event: it just never reports a burst.

```ts
/** Whether this form is receiving more than `perMinute` submissions this minute. */
export async function isBurst(formId: string, perMinute: number): Promise<boolean> {
  try {
    const answer = await limiter.consume({
      key: `burst:${formId}`,
      limit: perMinute,
      windowSeconds: 60,
    });
    return answer === "denied";
  } catch {
    return false; // an outage shouldn't hold every submission
  }
}
```

## Duplicates

Hash the answers after normalizing them, so changed case and extra spaces don't hide a copy. Store the hash with each submission, then ask whether the same hash reached the same form recently. Only the hash is compared, never the text:

```sql
ALTER TABLE submission
  ADD COLUMN answers_hash text NOT NULL,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX submission_recent_hash ON submission (form_id, answers_hash, created_at);
```

```ts
/** A SHA-256 of the answers with sorted keys, trimmed, lowercased and single-spaced. */
export async function answersHash(values: Record<string, string>): Promise<string> {
  const normalized = Object.keys(values)
    .sort()
    .map((key) => [key, (values[key] ?? "").trim().toLowerCase().replace(/\s+/g, " ")]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(normalized)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether the same answers reached this form, from another session, in the last ten minutes. */
export async function isDuplicate(formId: string, session: string, hash: string): Promise<boolean> {
  const { rows } = await db.query<{ seen: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM submission
       WHERE form_id = $1 AND answers_hash = $2 AND session <> $3
         AND created_at > now() - interval '10 minutes'
     ) AS seen`,
    [formId, hash, session],
  );
  return rows[0]?.seen === true;
}
```

Excluding the visitor's own session keeps a retried submission from flagging itself. Skip this signal for forms where identical answers are expected, such as a yes/no poll: every second "yes" would be held.

## Put it together

After `accept` returns, measure the signals and ask for the verdict:

```ts
import type { SpamVerdict } from "@makerkit/public-intake";

declare function isBurst(formId: string, perMinute: number): Promise<boolean>;
declare function isDuplicate(formId: string, session: string, hash: string): Promise<boolean>;
declare function answersHash(values: Record<string, string>): Promise<string>;

export async function classify(
  claims: TokenClaims,
  body: { answers: Record<string, string>; website: string },
): Promise<{ verdict: SpamVerdict; hash: string }> {
  const hash = await answersHash(body.answers);
  // a filled honeypot needs no other signal, and shouldn't count toward bursts
  if (body.website !== "") return { verdict: "reject", hash };
  const [burst, duplicate] = await Promise.all([
    isBurst(claims.target, 30),
    isDuplicate(claims.target, claims.session, hash),
  ]);
  return { verdict: guard.spamVerdict(claims, { honeypot: false, burst, duplicate }), hash };
}
```

Save `hash` with the submission, so the next one can be compared against it.

## Review held submissions

Store the verdict with the submission and keep held rows out of every count until someone reviews them:

```sql
ALTER TABLE submission
  ADD COLUMN review_state text NOT NULL DEFAULT 'accepted'
    CHECK (review_state IN ('accepted', 'held', 'rejected')),
  ADD COLUMN reviewed_by text,
  ADD COLUMN reviewed_at timestamptz;

-- results count only accepted rows
SELECT count(*) FROM submission WHERE form_id = $1 AND review_state = 'accepted';

-- and say how many wait for review: "4 held as possible spam"
SELECT count(*) FROM submission WHERE form_id = $1 AND review_state = 'held';

-- a reviewer releases or rejects one, and the decision is recorded
UPDATE submission
SET review_state = $3, reviewed_by = $4, reviewed_at = now()
WHERE form_id = $1 AND session = $2 AND review_state = 'held';
```

Authorize the reviewer in your app as you would any other write. The conditional `review_state = 'held'` makes a double click or two reviewers deciding at once harmless: the second update changes nothing.

Never show held or rejected status to the respondent. They see the same confirmation either way.

## Add a challenge

A challenge such as [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) asks the browser to prove it isn't automated. It adds friction and a third-party request, so use it where the signals above aren't enough, typically on a hosted page that bots target directly. Verify the challenge token on your server and treat a failure like a burst, so it holds the submission rather than silently dropping a real person's answers:

```ts
/** Asks Turnstile whether the widget's token is valid. */
export async function passedChallenge(challengeToken: string, secret: string): Promise<boolean> {
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret, response: challengeToken }),
    });
    const result = (await response.json()) as { success?: boolean };
    return result.success === true;
  } catch {
    return false;
  }
}
```

Then pass `burst: burst || !(await passedChallenge(...))`.
