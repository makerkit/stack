# Spam

Keep bots out of your results without tracking anyone. `spamVerdict` combines four signals your route measures into `accept`, `hold` or `reject`. This recipe shows how to measure each one, how to run a review queue for held submissions, and when to add a challenge. It assumes the submit route from the [embedded forms recipe](embedded-forms.md#guard-the-submission).

The examples use these values from your application:

<!-- snippet:preamble -->

```ts
import type { RateLimitPort, TokenClaims } from "@makerkit/public-intake";

declare const limiter: RateLimitPort;
declare const claims: TokenClaims;
declare const answers: Record<string, string>;
declare const website: string;
```

## The signals

| Signal         | Catches                                       | Measured by                                                                            |
| -------------- | --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `honeypot`     | bots that fill every field                    | a hidden field that arrives non-empty ([markup](same-site-forms.md#hide-the-honeypot)) |
| `msSinceIssue` | bots that submit the moment the form loads    | the time since the token's `iat`                                                       |
| `burst`        | a flood on one form, even from many addresses | the form's submissions per minute against a threshold                                  |
| `duplicate`    | the same text pasted again and again          | a hash of the normalized answers seen recently on the same form                        |

A filled honeypot is `reject`: answer as if accepted, and never store or count the submission. Every other signal is `hold`: people can be fast, go viral or paste a template, so keep the submission and let a person decide.

## Time since the form loaded

The token's `iat` is when your server issued it, so measure against your server's clock:

```ts
const msSinceIssue = Date.now() - claims.iat;
```

Mint the token when the form mounts, not when the page loads. A long page then doesn't hide a fast submission. `SPAM_MIN_MS_SINCE_ISSUE` is 2,000 ms: few people can read a question and answer it faster. For a one-click form, such as a single rating, a fast submission is normal. Skip this signal there by passing `msSinceIssue: Number.MAX_SAFE_INTEGER`, and rely on the others.

## Bursts

Count a form's submissions per minute with your limiter, but treat `"denied"` as a signal instead of a refusal. A burst then holds submissions for review instead of losing them:

```ts
/** Whether this form is receiving more than `perMinute` submissions this minute. */
async function isBurst(formId: string, perMinute: number): Promise<boolean> {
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

A fixed threshold suits most forms. For forms whose traffic varies a lot, derive the threshold from the form's own history, so a campaign that doubles traffic isn't held while a flood still is:

```ts
/** Five times the form's average rate over the last week, and never below 10 per minute. */
function burstThreshold(submissionsLastWeek: number): number {
  const perMinute = submissionsLastWeek / (7 * 24 * 60);
  return Math.max(10, Math.ceil(perMinute * 5));
}
```

## Duplicates

Hash the answers after normalizing them, so changed case and extra spaces don't hide a copy. Then remember the hash for a while on the same form. The limiter can do the remembering: a limit of 1 per window means the second sighting is `"denied"`. Only the hash reaches the limiter's storage, never the text:

```ts
/** A SHA-256 of the answers with sorted keys, trimmed, lowercased and single-spaced. */
async function answersHash(values: Record<string, string>): Promise<string> {
  const normalized = Object.keys(values)
    .sort()
    .map((key) => [key, (values[key] ?? "").trim().toLowerCase().replace(/\s+/g, " ")]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(normalized)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether the same answers reached this form in the last ten minutes. */
async function isDuplicate(formId: string, values: Record<string, string>): Promise<boolean> {
  try {
    const answer = await limiter.consume({
      key: `duplicate:${formId}:${await answersHash(values)}`,
      limit: 1,
      windowSeconds: 10 * 60,
    });
    return answer === "denied";
  } catch {
    return false;
  }
}
```

Skip this signal for forms where identical answers are expected, such as a yes/no poll: every second "yes" would be held.

## Put it together

```ts
import { spamVerdict } from "@makerkit/public-intake";
import type { SpamVerdict } from "@makerkit/public-intake";

declare function isBurst(formId: string, perMinute: number): Promise<boolean>;
declare function isDuplicate(formId: string, values: Record<string, string>): Promise<boolean>;

export async function classify(): Promise<SpamVerdict> {
  // a filled honeypot needs no other signal, and shouldn't count toward bursts
  if (website !== "") return "reject";
  const [burst, duplicate] = await Promise.all([
    isBurst(claims.target, 30),
    isDuplicate(claims.target, answers),
  ]);
  return spamVerdict({
    honeypot: false,
    msSinceIssue: Date.now() - claims.iat,
    burst,
    duplicate,
  });
}
```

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

A challenge such as [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) asks the browser to prove it isn't automated. It adds friction and a third-party request, so use it where the signals above aren't enough, typically on a hosted page that bots target directly. Verify the challenge token on your server and feed the result into the verdict as a burst-like signal, so a failed challenge holds the submission rather than silently dropping a real person's answers:

```ts
/** Asks Turnstile whether the widget's token is valid. */
async function passedChallenge(challengeToken: string, secret: string): Promise<boolean> {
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
