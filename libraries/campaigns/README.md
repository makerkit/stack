# MakerKit Campaigns

![MakerKit Campaigns](../../docs/artwork/campaigns/campaigns-wide.svg)

Send a notice to a fixed audience through your own worker. A recipient can opt
out after the list freezes. A provider might accept a request and lose its
reply. Campaigns separates the recipients you may try again from the ones that
need investigation.

[Run a broadcast](#run-a-broadcast) · [Connect a worker](#connect-a-worker) · [Settle usage](#settle-usage) · [API reference](https://makerkit.dev/docs/stack/api/campaigns)

## Run a broadcast

**Source preview.** In a Stack checkout with Node.js 24.11 or later in the 24.x
line and the repository's pinned pnpm version, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/campaigns...' build
node libraries/campaigns/examples/broadcast.ts
```

The [example](examples/broadcast.ts) simulates four devices. The phone receives
the notice, the tablet opts out and the watch loses its response. Only the
kiosk, which explicitly refused the first request, receives a second attempt.
Three units count toward usage and one is released. No external calls are made.

Campaigns is an ESM library with one runtime dependency, `@makerkit/stack-kit`,
for errors, IDs and retry policies. You can use email, push, a webhook or an
internal notification transport. Your application owns the database, queues,
delivery deadlines, consent rules and provider credentials. The library has
no migrations, database driver, timers or test database.

## Freeze the audience

```ts
import { snapshotAudience } from "@makerkit/campaigns";

const audience = snapshotAudience({
  tenantId: "museum",
  campaignId: "late-opening",
  recipientIds: ["phone", "tablet", "watch", "kiosk"],
  maxRecipients: 100,
});
```

The function copies an ordered list of distinct IDs into an immutable object.
It rejects duplicate IDs and oversize lists. Keep personal addresses out of
the snapshot. Resolve current addresses and preferences at claim time.

Start the campaign in a transaction. Derive the tenant from the signed-in
user, lock the draft, recheck permissions and store the approved content
revision. Insert one row per recipient with a stable message ID. Enforce
uniqueness per tenant, campaign and recipient. Persist the actual total,
reserve usage and enqueue the first job together. A zero-person campaign
can finish immediately.

For large audiences, use an equivalent database snapshot. Select at most
your cap plus one row from the authorized list. Roll back the whole start if
the actual inserted total exceeds the cap. A live filter or a preview count
can change between review and insertion.

## Connect a worker

```ts
import { runCampaignBatch, type CampaignBatch } from "@makerkit/campaigns";

type Notice = { contentRevision: string };
type Transport = Pick<CampaignBatch<Notice>, "claim" | "send" | "settle">;

async function deliver(job: { tenantId: string; campaignId: string }, transport: Transport) {
  return runCampaignBatch({
    ...job,
    ...transport,
    limit: 50,
    retry: { maxAttempts: 3, initialDelayMs: 60000, maxDelayMs: 300000, multiplier: 2 },
  });
}
```

Bind the job to a trusted scope. Each callback has a distinct responsibility.

1. **Claim** one row inside a transaction. Lock the campaign, check the live
   tenant and expected step, and enforce any shared rate limit. Recheck
   membership and suppression under the same lock used by opt-outs. Commit
   `sending` and increment the attempt **before** returning `claimed` with
   tenant, campaign, recipient, message ID, attempt and transport payload.
   Return `skipped` for a committed exclusion, `unknown` for an abandoned
   submission you closed, `idle` for no available work or `gone` for a
   removed or outdated job.
2. **Send** once outside the transaction. Set a bounded timeout and disable
   implicit retries in the transport. Use a stable provider idempotency key
   if supported. Only one worker system should own submission for a message.
3. **Settle** in a new transaction. Match the tenant, campaign, recipient,
   message ID, attempt and current `sending` state. Persist the outcome
   and return `{ status: "settled" }`. Return `{ status: "stale" }` for a
   lost claim. Reject if the commit outcome is unclear. On restart, close an
   expired `sending` claim as `unknown`, even if the crash might have
   happened before submission.

| Sender result                               | Settlement                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `sent`                                      | Accepted by the provider. Delivery may still fail later.                                                  |
| `failed`                                    | Definitive refusal. No automatic retry.                                                                   |
| `not_sent`                                  | Confirmed temporary refusal. Persist `pending` with the supplied delay or `failed` when attempts run out. |
| `unknown`, thrown error or invalid response | Submission may have succeeded. Never automatically resend.                                                |

For an unsuccessful result, choose a fixed code such as `BUSY`. Use 1–64
uppercase letters, digits or underscores beginning with a letter. Keep raw
provider messages out of codes. Return exactly `{ status: "not_sent", code }`
to grant a retry. The worker treats additional fields on this result as an
ambiguous response. The default retry policy allows five attempts
with delays of 30 seconds, one minute, two minutes and four minutes. A
`not_sent` response stops the batch. Enforce the retry delay in storage as
well as the queue so another worker cannot immediately claim the row.

The limit counts **all** claim calls, including skips. It bounds work and the
two sets used to catch repeated message or recipient IDs within one invocation.
Your database enforces uniqueness across workers and invocations. A batch
reports the number of provider submissions and why it stopped. `done` and
`idle` can both leave other rows outstanding. `retry` carries a delay,
`lease_lost` reports a stale settlement and `gone` ends an outdated job.
A claim or settlement exception rejects the batch. Use durable state to
recover. There is no exactly-once delivery guarantee.

## Settle usage

```ts
import { summarizeCampaign } from "@makerkit/campaigns";

const result = summarizeCampaign({
  total: 4,
  counts: { sent: 2, unknown: 1, skipped: 1 },
});
// { status: "complete", used: 3, released: 1 }
```

Read counts grouped by status in one consistent snapshot. Omit zero counts.
Any `pending` or `sending` row keeps the campaign active. On completion,
`sent` and `unknown` consume a unit each while `failed` and `skipped` release
one each. The host decides how to price those outcomes. In one transaction,
conditionally advance the current step and enqueue its successor, or finish
the campaign and settle the hold. Retain audience rows through settlement.

Catch `CampaignsError` with `isCampaignsError(error, code)`. Fix invalid inputs
(`INVALID_INPUT`), reduce oversize lists (`AUDIENCE_TOO_LARGE`) and investigate
missing or duplicated records (`INCONSISTENT_TOTAL`) before settling usage.
