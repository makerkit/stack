# Operations

Run public intake in production: turn guard events into metrics and alerts, rotate secrets, tune limits from real traffic, and know what happens when a dependency fails.

## What the guard logs

`log` receives one `GuardEvent` per refusal, and one per fail-open limiter outage:

```json
{
  "level": "warn",
  "outcome": "refused",
  "guard": "token",
  "reason": "token_claim_mismatch",
  "tenant": "org_1",
  "target": "form_1"
}
```

`guard` names the check that refused (`ingress`, `target`, `origin`, `body`, `payload`, `token` or `rate_limit`). `reason` is one of a fixed set of codes, exported as the `GuardReason` type. The client always gets the generic response, but the log tells you exactly why, including `token_expired` apart from `token_bad_signature`.

- **What it never holds.** An event has no field for a body, an answer, an IP address, a user agent, a header value or a limiter key. Ship events to any log store without redaction rules.
- **Where ids come from.** The `tenant` and `target` come only from a token your server signed, so they are your own ids, never respondent input.
- **What the guard doesn't log.** Accepted requests produce no event. Count them in your route if you want acceptance rates.

## Turn events into metrics

Count events by guard, outcome and reason. These dimensions are small fixed sets, so they are safe as metric labels:

```ts
import type { GuardEvent } from "@makerkit/public-intake";

declare const metrics: {
  increment(name: string, labels: Record<string, string>): void;
};

export function logGuardEvent(event: GuardEvent): void {
  console.warn(JSON.stringify(event));
  metrics.increment("intake_guard_events_total", {
    guard: event.guard,
    outcome: event.outcome,
    reason: event.reason,
  });
}

// createIntakeGuard({ ..., log: logGuardEvent })
```

Keep `tenant` and `target` out of metric labels unless you have few of them: each distinct value creates a new series. Query them from logs instead.

## Alert on what matters

| Watch                                              | Likely cause                                                                | Do                                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| any `outcome: "degraded"`                          | the limiter is down, and the per-IP perimeter is open                       | page someone; writes are being refused too, unless their rule sets `failClosed: false` |
| `token_bad_signature` rising right after a deploy  | instances disagree on secrets, or the current secret was dropped too early  | check every instance has the same `secrets`; see [rotation](tokens.md#rotate-secrets)  |
| `token_bad_signature` rising without a deploy      | someone is forging tokens                                                   | nothing gets through; confirm the per-IP limit holds                                   |
| `token_claim_mismatch` rising for one target       | the form was republished, or a customer moved the form to a new domain      | expected after a publish; otherwise check the form's origins                           |
| `target_unavailable` rising                        | an embed points at a deleted or closed form, or someone is probing form ids | check recent unpublishes; probing gets nothing back and is capped per IP               |
| `origin_mismatch` rising for one customer          | the customer embedded the form on a host they didn't register               | ask them to add the origin                                                             |
| `limit_denied` rising on `rate_limit`              | a flood on one form or session, or a limit set too low                      | compare with your traffic; see [tune limits](#tune-limits)                             |
| `streamed_too_large` or `payload_too_large` rising | a client is probing size limits, or your form grew                          | check whether a real form now sends more; raise its bounds only if so                  |

## When a dependency fails

| Failure                       | What happens                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| the limiter is down           | the per-IP limit and rules with `failClosed: false` let requests through with a `degraded` event; other rules refuse with 429 |
| the logger throws or rejects  | the guard ignores it; the refusal is still returned                                                                           |
| your database is down         | your `target` lookup or save throws; catch it and return `refusalResponse(REFUSED)` rather than a 500 that reveals the outage |
| a client disconnects mid-body | `readCapped` returns a refusal; nothing is written                                                                            |

## Rotate secrets

Rotate the token secret on a schedule and whenever someone who had access leaves. The [tokens recipe](tokens.md#rotate-secrets) has the four-step procedure. Rotation never needs downtime: tokens signed with the previous secret keep verifying until you remove it.

## Tune limits

Start with the [suggested limits](rate-limits.md#choose-limits), then adjust from data:

1. Count `limit_denied` events per guard over a week. `ingress` refusals are per IP; `rate_limit` refusals come from your `limits` rules.
2. Compare with accepted submissions over the same period. If real visitors hit a limit, you'll see refusals during your busiest legitimate hours, not only in short spikes.
3. Raise a limit that refuses real traffic. Lower one that never triggers while spam still gets through to `hold`.

The `Retry-After` a client receives equals the rule's window. A long window with a low limit makes clients wait long after a mistake. Prefer more short windows to one long one for limits people can hit by accident.
