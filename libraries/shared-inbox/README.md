# Shared Inbox

![MakerKit Shared Inbox · @makerkit/shared-inbox](../../docs/artwork/shared-inbox/shared-inbox-wide.svg)

`@makerkit/shared-inbox` gives a team an operator queue over Conversations. It adds assignment, customer and team waiting states, closure, and protected replies. Conversations remains the canonical message history.

## Install and migrate

Install `@makerkit/shared-inbox`, `@makerkit/conversations`, `@makerkit/stack-kit` and your PostgreSQL driver. The inbox keeps its tables in a dedicated schema, `shared_inbox` by default, and its foreign keys reference the Conversations tables. Apply the Conversations migrations first, then the inbox's. A rerun is a no-op.

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { InboxAuthorization } from "@makerkit/shared-inbox";
import type { OutboundReply } from "@makerkit/shared-inbox";
import type { ConversationAuthorization, ConversationAccess } from "@makerkit/conversations";
import type { Pool } from "pg";

declare const pool: Pool;
declare const tenantId: string;
declare function authorizeConversation(
  request: ConversationAuthorization,
): Promise<ConversationAccess>;
declare function authorizeInbox(request: InboxAuthorization): Promise<boolean>;
declare function enqueuePublicReply(reply: OutboundReply): Promise<void>;
```

```ts
import { createConversations } from "@makerkit/conversations";
import {
  migrations as conversationsMigrations,
  postgresConversationsStore,
} from "@makerkit/conversations/postgres";
import { createSharedInbox } from "@makerkit/shared-inbox";
import { migrations, postgresSharedInboxStore } from "@makerkit/shared-inbox/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations: conversationsMigrations });
await migrate({ executor, migrations });

const conversations = createConversations({
  store: postgresConversationsStore(executor),
  authorize: authorizeConversation,
});
const inbox = createSharedInbox({
  conversations,
  store: postgresSharedInboxStore(executor),
  authorize: authorizeInbox,
  enqueueReply: enqueuePublicReply,
}).forTenant(tenantId);

const agent = { conversationId: "case/pump-42", actorId: "user_1" };
const customer = { ...agent, actorId: "customer_9" };
await inbox.open(agent, { type: "support-case", id: "pump-42" });
await inbox.execute({
  ...customer,
  type: "receive",
  key: "email:mailbox-a:provider-42",
  body: "The pump is still leaking.",
});
const ticket = await inbox.get(agent);
const transcript = await conversations.forTenant(tenantId).publicContext(agent);
if (ticket && transcript) {
  const result = await inbox.execute({
    ...agent,
    type: "reply",
    key: "reply:18",
    expectedRevision: ticket.revision,
    conversationRevision: transcript.revision,
    body: "We are sending someone to check.",
  });
  console.log(result.status);
}
```

The later examples use the `conversations` service and the tenant's `inbox` client created above, and these values.

<!-- snippet:preamble -->

```ts
import type { ConversationsService, Message } from "@makerkit/conversations";
import type { SharedInboxClient } from "@makerkit/shared-inbox";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

declare const executor: TransactionalSqlExecutor;
declare const conversations: ConversationsService;
declare const inbox: SharedInboxClient;
declare const outboxJob: { messageId: string };
declare function sendEmail(job: { messageId: string }): Promise<string>;
declare function suggestReply(transcript: Message[]): Promise<string>;
```

The version 1 migration stores command result revisions. If a disposable development database recorded an earlier preview checksum, use a fresh inbox schema.

### Choosing schemas

Pass `{ schema }` to `migrate` and to `postgresSharedInboxStore` to place the inbox elsewhere. The inbox migrations reference the Conversations tables by schema name, so when Conversations lives outside `conversations`, pass its schema as `references: { CONVERSATIONS_SCHEMA }` to `migrate` (or build the set with `sharedInboxMigrations({ conversationsSchema })`, which does the same). The reference is rendered after the checksum is computed, so the ledger is the same whichever schema Conversations uses. The store itself needs no Conversations schema, because it reaches Conversations through the service you pass in.

```ts
import {
  migrations as conversationsMigrations,
  postgresConversationsStore,
} from "@makerkit/conversations/postgres";
import { migrations, postgresSharedInboxStore } from "@makerkit/shared-inbox/postgres";
import { migrate } from "@makerkit/stack-kit/sql";

await migrate({ executor, migrations: conversationsMigrations, schema: "support_threads" });
await migrate({
  executor,
  migrations,
  schema: "support_queue",
  references: { CONVERSATIONS_SCHEMA: "support_threads" },
});

const conversationsStore = postgresConversationsStore(executor, { schema: "support_threads" });
const inboxStore = postgresSharedInboxStore(executor, { schema: "support_queue" });
```

## Authorization

Derive the tenant from the authenticated server context and pass it to `forTenant`. The `authorize` hook runs inside each transaction and receives `{ actor, operation, tx, … }` discriminated by `operation`. Return `true` to allow.

| `operation`                                                                              | Asked by                                                  | Also carries                                                        |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| `open`                                                                                   | `open`                                                    | `conversationId`                                                    |
| `read`                                                                                   | `get`, `delivery`                                         | `conversationId`                                                    |
| `review`                                                                                 | `draft`, `pendingDrafts`                                  | `conversationId`                                                    |
| `deliver`                                                                                | `reportDelivery`, `deliveries.*`, externally sent replies | `conversationId`, `method`                                          |
| `list`                                                                                   | `list`                                                    | The queue `query`: `state`, `assigneeId`, `pendingReview`, `order`  |
| `receive`, `note`, `reply`, `propose`, `approve`, `reject`, `close`, `resume_automation` | `execute`                                                 | `conversationId`                                                    |
| `assign`, `handoff`                                                                      | `execute`                                                 | `conversationId` and `assigneeId`; verify the assignee's membership |

Following the Stack conventions, a refusal or a missing ticket returns `null` from reads (`get`, `draft`, `pendingDrafts`, `list`, `delivery`) and throws `SharedInboxError` with code `NOT_FOUND` from commands (`open`, `execute`, `reportDelivery`), so callers cannot tell the two apart.

Read permissions through `tx` where revocation must serialize with writes. A positive `list` decision grants visibility into the tenant's whole requested queue, so a restricted agent can be allowed only their own assignee filter.

Inbox commands also pass through the Conversations `authorize` hook for the messages they write, as the command's actor, so keep both policies consistent. `open` asks it for `create`. `receive`, `note`, `reply` and `approve` ask it for `append`, and `reply` and `approve` also for `guarded_append`. Errors from Conversations, such as its own `NOT_FOUND` or `INVALID_INPUT`, reach you as `SharedInboxError` with the same code and details.

## Commands

`open(actor, resource)` creates the conversation and its ticket and returns `{ status: "created" | "duplicate", id }` or `{ status: "key_conflict" }`, as Conversations' `create` does. A retried `open` still makes sure the ticket exists. A new ticket is in `waiting_for_team` at revision 0.

Route changes to managed threads, including incoming shared messages, through `execute` so the ticket revision stays current. Every command carries `conversationId`, `actorId`, an idempotency `key` and a `type`:

| `type`              | Other fields                                                                | Effect                                                                                                  |
| ------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `receive`           | `body`, `replyTo?`, `source?`                                               | Appends a customer's shared message and moves the ticket to `waiting_for_team`, also when it was closed |
| `note`              | `body`, `replyTo?`, `expectedRevision`                                      | Appends a private staff note. It never invokes the delivery callback                                    |
| `reply`             | `body`, `replyTo?`, `expectedRevision`, `conversationRevision`, `delivery?` | Appends a shared reply, queues it unless already sent and moves the ticket to `waiting_for_customer`    |
| `propose`           | `body`, `expectedRevision`, `conversationRevision`                          | Stores a pending draft. The command key becomes the draft ID                                            |
| `approve`           | `draftId`, `body?`, `expectedRevision`                                      | Sends the draft, or the replacement `body`, as a reply                                                  |
| `reject`            | `draftId`, `expectedRevision`                                               | Marks the draft rejected and sends nothing                                                              |
| `assign`            | `assigneeId` (or `null`), `expectedRevision`                                | Sets or clears the assignee                                                                             |
| `handoff`           | `assigneeId` (or `null`), `expectedRevision`                                | Sets or clears the assignee, moves the ticket to `waiting_for_team` and pauses automation               |
| `resume_automation` | `expectedRevision`                                                          | Clears `automationPaused`                                                                               |
| `close`             | `expectedRevision`                                                          | Closes the ticket                                                                                       |

`expectedRevision` is the ticket `revision` the actor last read; each applied command adds one. `conversationRevision` is the transcript revision from Conversations. `execute` returns one of:

| Status           | Meaning                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `applied`        | The command was written; the result carries `revision`, `messageId` and `draftId` (`null` where they do not apply) |
| `duplicate`      | A replay of the same key and content; the result carries the original values                                       |
| `stale`          | The ticket or the transcript has moved past the revision the command named                                         |
| `key_conflict`   | The key was used before for different content                                                                      |
| `invalid_parent` | `replyTo` names a message that is not in the conversation, or a shared message replies to a private note           |
| `closed`         | A `reply`, `propose`, `approve` or `handoff` addressed a closed ticket                                             |
| `draft_decided`  | The draft was already approved or rejected                                                                         |
| `route_conflict` | The `source` event was first routed to another conversation                                                        |

Two different replies from the same revision race under a row lock: one wins and one returns `stale`. Caller keys cannot start with `source/`.

```ts
import { isSharedInboxError } from "@makerkit/shared-inbox";

const agent = { conversationId: "case/pump-42", actorId: "user_1" };
const ticket = await inbox.get(agent);
if (ticket) {
  try {
    const result = await inbox.execute({
      ...agent,
      type: "assign",
      key: "assign:71",
      expectedRevision: ticket.revision,
      assigneeId: "user_2",
    });
    switch (result.status) {
      case "applied":
      case "duplicate":
        console.log("Ticket is at revision", result.revision);
        break;
      case "stale":
        console.log("Read the ticket again and retry");
        break;
      default:
        console.log("Nothing was written:", result.status);
    }
  } catch (error) {
    if (isSharedInboxError(error, "NOT_FOUND")) console.log("No such ticket for this actor");
    else throw error;
  }
}
```

A missing ticket or draft, or a refused command, throws `NOT_FOUND`, and a draft's author approving or rejecting it throws `FORBIDDEN` with `details: { reason: "self_review" }`. Commands require READ COMMITTED and throw `UNSUPPORTED_ISOLATION` otherwise. The [errors table](#errors) lists every code.

New receipts store the revision produced by the command. A replay returns that revision even after later changes to the ticket. Older preview receipts have no recorded revision and fall back to the ticket revision at replay time. Custom stores should persist and return `receipt.revision` in both `save` and `saveReceipt`.

## Queues and wait times

`list({ actorId }, { state, assigneeId?, pendingReview?, order?, cursor?, limit? })` returns `{ items, nextCursor }` with an opaque cursor for the same filter and order. Pass `assigneeId` to show a teammate's tickets or `null` for the unassigned queue. Set `pendingReview: true` to show only tickets awaiting review, `false` to exclude them, or omit the filter to include both.

`state` is required: `waiting_for_team`, `waiting_for_customer` or `closed`. `limit` is 1–100 and defaults to 50. `list` returns `null` when `authorize` refuses.

```ts
const query = { state: "waiting_for_team", assigneeId: null, order: "oldest", limit: 25 } as const;
const first = await inbox.list({ actorId: "user_1" }, query);
for (const ticket of first?.items ?? []) {
  console.log(ticket.conversationId, ticket.waitingSince, ticket.pendingReview);
}
const next = first?.nextCursor
  ? await inbox.list({ actorId: "user_1" }, { ...query, cursor: first.nextCursor })
  : null;
console.log(next?.items.length);
```

Each ticket exposes ISO 8601 UTC times:

| Field             | Meaning                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `lastActivityAt`  | The last command of any kind                                                                                                      |
| `waitingSince`    | Set when a customer message arrives with nobody waiting, and cleared by an agent reply or by closing the ticket; `null` otherwise |
| `firstResponseAt` | The first agent reply; `null` until then                                                                                          |

`order: "recent"` (the default) sorts by `lastActivityAt`, newest first. `order: "oldest"` sorts by `waitingSince`, so the longest-waiting customer comes first and assigning or annotating a ticket does not move it; tickets nobody waits on come last. Pass `clock` to `createSharedInbox` to stamp these times from your own clock; the database clock is the default.

## Delivery

Use managed delivery when several workers consume the same queue, a provider reports receipts or operators need explicit retries. The host runs the queue, submits messages and verifies webhooks. For simple delivery reporting, see [the default workflow](#default-delivery-reporting).

### Managed delivery

Apply `migrations` as shown above. Version 2 adds `delivery_attempt` and a message lookup index. Apply version 3 before deploying the new workers. It supports cancelled retries, code-only errors and recovery queries. Drain all older delivery writers, including webhook consumers, retry handlers and reconciliation jobs. Upgrade them together before accepting code-only errors or enabling receipt-based retries. Each submission attempt keeps its own provider binding. The original `delivery` table stays intact. Enable the option only after the outbox accepts a distinct `jobKey` on each retry and workers understand managed jobs.

```ts
import { createSharedInbox } from "@makerkit/shared-inbox";
import { postgresSharedInboxStore } from "@makerkit/shared-inbox/postgres";

const managed = createSharedInbox({
  conversations,
  store: postgresSharedInboxStore(executor, { managedDeliveries: true }),
  deliveryLeaseMs: 60_000,
  authorize: authorizeInbox,
  async enqueueReply({ tenantId, conversationId, messageId, jobKey, tx }) {
    await tx.query(
      "INSERT INTO outbound_chat (tenant_id, conversation_id, message_id, job_key) VALUES ($1, $2, $3, $4)",
      [tenantId, conversationId, messageId, jobKey ?? null],
    );
  },
}).forTenant(tenantId);
```

New replies and approved drafts now enqueue managed jobs. Give the outbox a unique key on tenant and job key. If it also holds legacy jobs, restrict any uniqueness constraint on tenant, conversation and message to rows where `job_key IS NULL` so retries can create distinct jobs. A legacy job has no `jobKey` and still uses `delivery` and `reportDelivery`. Those methods cannot read or overwrite managed rows. Drain existing jobs on their original path. On rollback, disable the option on the client creating new replies. Keep a separate client with `managedDeliveries: true` for outstanding attempts and receipts. Never pass an externally sent reply to an older library version that ignores `delivery`.

All methods under `deliveries` require `operation: "deliver"` for the ticket. Use `request.method` in `authorize` to grant support staff `get`, `list` and `retry` while reserving `claim`, `settle`, `receipt`, `reconcile` and `recordSent` for trusted services. The separate checks for legacy reporting and externally sent replies use `reportDelivery` and `reply`. A missing or refused `get` returns `null`. The recovery list omits inaccessible rows and can return an empty page. Commands throw `NOT_FOUND` on refusal except for unmatched webhooks. Calls on a store without managed support fail with `INVALID_INPUT`.

<!-- snippet:preamble -->

```ts
import type { DeliveryClaim, SendOutcome } from "@makerkit/shared-inbox";

declare const managed: SharedInboxClient;
declare const job: { conversationId: string; messageId: string; jobKey: string };
declare function submitOnce(
  input: Pick<DeliveryClaim, "tenantId" | "conversationId" | "messageId" | "idempotencyKey">,
): Promise<SendOutcome>;
```

```ts
const worker = { conversationId: job.conversationId, actorId: "chat-worker" };
const { deliveries } = managed;
const claim = await deliveries.claim(worker, job);
if (claim.status === "claimed" && Date.now() < Date.parse(claim.expiresAt)) {
  const { tenantId, conversationId, messageId, idempotencyKey } = claim;
  let result: SendOutcome;
  try {
    result = await submitOnce({ tenantId, conversationId, messageId, idempotencyKey });
  } catch {
    result = { status: "unknown" };
  }
  const settlement = await deliveries.settle(worker, claim, result);
  if (settlement.status === "stale") {
    // Reconcile with the provider before deciding whether the message can be retried.
  }
}
```

- **Claim** on a root client. The lease must commit before sending. A joined claim fails with `INVALID_INPUT`. A competing job sees `in_flight`, `settled` with the submission outcome, or `stale` for a previous job key. Pass the entire job to prevent an old job from claiming a newer attempt. Calling with just `{ messageId }` targets the latest attempt. An explicit `jobKey: undefined` is invalid.
- **Send once** after verifying the exact shared message and checking that the claim has time left before `expiresAt`. Use the provider's idempotency mechanism when available. Return `{ status: "sent", reference: { mailbox, providerId } }` when accepted. Use `failed` only for definite non-submission or rejection. Use `unknown` for timeouts or uncertainty. Preserve the provider reference whenever available so callbacks can be matched. Both allow a redacted `error: { code, message? }`. Supply a short ID as code. Settlement and failed receipts replace control characters and line breaks with spaces, repair malformed Unicode and truncate to 1,000 UTF-16 units. Empty details are omitted. This does not redact personal data. Never pass credentials or raw provider responses.
- **Settle** with the original claim. A lost database acknowledgement permits repeating the identical settlement. Never resubmit to recover it. Keep the claim token private. A repeated settlement returns `duplicate` while its submission outcome stands. A conflicting or expired claim returns `stale`, as does a settlement superseded by a reconciliation or a receipt that changed the submission outcome. At expiry the submission becomes `unknown`, even if the worker never reached the provider. Reads project this state and the next claim, settlement, retry or reconciliation persists it. The default lease is 60 seconds.
- **Reconcile** an unknown outcome using provider evidence and the revision from `deliveries.get(worker, messageId)`. Call `deliveries.reconcile(worker, { messageId, expectedRevision, status: "sent", reference })` for confirmed acceptance, or pass `status: "failed"` for confirmed non-submission. A known reference stays bound to the attempt. Before confirming non-submission, make sure the original worker can no longer submit. Lease expiry alone cannot stop a provider request.
- **Retry** a failed submission or a verified failed receipt with `deliveries.retry(worker, { messageId, expectedRevision })`. Success returns `queued`, adds an attempt with a fresh job key and invokes `enqueueReply` in the same transaction. If enqueue fails, the previous failure remains. Replays return `duplicate` or `stale`. No automatic resend occurs.

### Provider receipts

Verify the webhook in the host, resolve its tenant and supply a trusted actor. The mailbox must identify the namespace of the provider's ID, including the provider account or chat where needed. Each tenant, mailbox and provider ID tuple belongs to one attempt.

```ts
const result = await managed.deliveries.receipt(
  { actorId: "verified-webhook" },
  { reference: { mailbox: "whatsapp/support", providerId: "msg-42" }, status: "read" },
);
if (result.status === "unmatched") {
  // Persist the event for bounded replay. The sender might still be settling.
}
```

A missing or inaccessible binding returns `unmatched`. A new receipt returns `recorded`. Equal states return `duplicate`. An earlier attempt’s `delivered` or `read` receipt records the evidence and cancels any still-queued retry under the same ticket lock used by `claim`. The queued job will see `settled` with outcome `cancelled`. A claim that committed first cannot be recalled, but the evidence prevents another retry. A late `sent` also cancels a queued retry after a submission failure unless that provider has already reported a failed receipt. If the acceptance is later followed by `failed`, refresh the recovery queue and explicitly retry with the new revision. The cancelled job never becomes runnable again.

Receipt precedence is `sent` → `failed` → `delivered` → `read`, allowing skipped steps. A failed receipt can carry its own redacted error. An accepted submission remains `sent` even if its receipt reports failure. A positive receipt can confirm acceptance of a submission marked `unknown` or `failed`. For example, a delayed `sent` after a `failed` receipt returns `recorded` if it confirms acceptance, preserves the failure receipt and advances the revision. Otherwise backwards changes return `stale`. Use `delivery.receipt?.status ?? delivery.status` for display. A verified failed receipt permits an explicit retry. Check the provider error and correct the cause first.

### Find attempts after a worker restart

Call `deliveries.list({ actorId }, { status: "unknown", limit: 25 })` on the tenant client. Use `status: "failed"` for failed submissions and failure receipts. Only the latest attempt per message is returned. The service checks `deliver/list` on each ticket before exposing results. Continue with `nextCursor` and the same status. Pages use conversation ID then message ID, and omit job keys and claim tokens.

Use `retryable` to decide whether to show a resend action. It describes the delivery state. Your authorization policy still decides who may retry. `priorReceiptStatus` shows the strongest receipt across earlier attempts, ordered `read`, `delivered`, `sent`, then `failed`. A failed attempt after an earlier successful delivery remains visible with `retryable: false`. A cancelled retry can reappear with `retryable: true` when the older acceptance turns into a confirmed failure.

At the exact lease deadline, `get` and `list` show an unknown outcome even without a running worker. Reads do not write. Use the returned conversation, message ID and revision for reconciliation after verifying the provider outcome. An unknown submission with a verified failure receipt can appear under both filters.

If you implemented the preview `DeliveryAttemptStore` yourself, replace `hasDelivered` with the `priorReceiptStatus` projection on attempt reads. The `issues` query now returns conversation and message ID pairs in ascending order, strictly after the supplied pair. Include a failed predecessor when all its successors were cancelled. The service authorizes each ticket before loading the current attempt.

### Replies already sent by the host

For a new template or bot response, include its reference in the reply command. Omit `delivery` entirely to queue a new send. An explicit `delivery: undefined` is invalid. Both `reply` and `deliver` must be allowed. The message, ticket and sent attempt commit together without enqueueing. Reuse the original key and reference to replay.

```ts
await managed.execute({
  actorId: "bot",
  conversationId: "case/pump-42",
  key: "template/42",
  type: "reply",
  body: "An engineer is on the way.",
  expectedRevision: 1,
  conversationRevision: 1,
  delivery: { status: "sent", reference: { mailbox: "whatsapp/support", providerId: "msg-43" } },
});
```

For an existing message appended directly through Conversations, configure `isOutboundReply` on `createSharedInbox` to verify outbound provenance through the provided transaction. Then call `deliveries.recordSent(actor, { messageId, reference })`. The actor needs Conversations read access. Without positive attestation, shared visibility alone is insufficient. Private notes, inbox intake and messages with queued deliveries are ineligible. Repeating the same external binding returns `duplicate` after checking access and provenance again.

### Default delivery reporting

`enqueueReply` receives `{ tenantId, conversationId, messageId, tx }`. Insert a durable outbox job keyed by tenant, conversation and message through `tx`, in that transaction; if it throws, the reply rolls back. The worker should read the exact message, verify it is shared, and use the provider's idempotency mechanism when available.

Before starting a send or reconciliation attempt, read `inbox.delivery` and keep its `revision` with the attempt. Pass that exact value as `expectedRevision` to `inbox.reportDelivery`, which returns `{ status: "recorded" | "duplicate" | "stale" }` and throws `NOT_FOUND` for an unknown or refused delivery. Re-reading the revision when a late callback arrives would let it overwrite a newer outcome. A report's `status` is `sent`, `failed` or `unknown`. A `sent` outcome is terminal. Reconcile an `unknown` outcome with the provider before resending.

```ts
import type { OutboundReply } from "@makerkit/shared-inbox";

// Pass this as `enqueueReply`. It runs in the reply's transaction.
async function enqueuePublicReply({ tenantId, conversationId, messageId, tx }: OutboundReply) {
  await tx.query(
    "INSERT INTO outbound_email (tenant_id, conversation_id, message_id) VALUES ($1, $2, $3)",
    [tenantId, conversationId, messageId],
  );
}

// In the worker, for one outbox job.
const worker = { conversationId: "case/pump-42", actorId: "outbox-worker" };
const delivery = await inbox.delivery(worker, outboxJob.messageId);
if (delivery?.status === "queued") {
  const providerId = await sendEmail(outboxJob);
  const report = await inbox.reportDelivery(worker, {
    messageId: outboxJob.messageId,
    expectedRevision: delivery.revision,
    status: "sent",
    providerId,
  });
  if (report.status === "stale") console.log("A newer outcome was recorded first");
}
```

### Inbound events

Pass `source: { mailbox, eventId }` on verified inbound events to deduplicate independently of caller keys. If routing changes between deliveries, the command returns `route_conflict`. The route receipt keeps only the tenant, mailbox and event IDs, the original conversation ID and the first receipt time. It survives ticket deletion and blocks replays even if the conversation ID is reused. Delete receipts by tenant at the end of the provider's replay window or when deleting the tenant.

When enabling `source` on existing intake, send the first sourced retry of a legacy delivery with its original request key to the original ticket. A matching receipt binds the provider identity to the existing message without changing the ticket revision.

Only one provider event may claim a legacy message. A different event with the same caller key is a new delivery. Custom stores must exclude messages already linked to a source receipt when `receipt(scope, key, true)` requests unclaimed messages.

## Transactions and lock order

The store opens its own transaction per call. To join a host transaction, for example an outbox that owns it, use `forTenant(tenantId).inTransaction(tx)` with the transaction-bound executor. Every inbox command locks the conversation and then the ticket. A transaction that writes through both Conversations and the inbox must take the locks in the same order, or it can deadlock with a concurrent command. Call `lockForWrite(conversationId)` first: it takes both locks in that order, without authorization, and returns `{ status: "locked", conversationRevision, ticket }`, or `{ status: "unavailable" }` when the conversation or its ticket does not exist. Because it skips authorization, it returns that status rather than throwing `NOT_FOUND`.

```ts
await executor.transaction(async (tx) => {
  const joined = inbox.inTransaction(tx);
  const locked = await joined.lockForWrite("case/pump-42");
  if (locked.status !== "locked") return;
  await conversations.forTenant(tenantId).inTransaction(tx).append({
    conversationId: "case/pump-42",
    actorId: "dispatcher",
    key: "visit:7",
    visibility: "staff",
    body: "Technician booked for Tuesday.",
  });
  await joined.execute({
    conversationId: "case/pump-42",
    actorId: "dispatcher",
    type: "note",
    key: "visit:7",
    expectedRevision: locked.ticket.revision,
    body: "Visit scheduled.",
  });
});
```

Pass the executor from the transaction callback. Root and autocommit executors cause `TRANSACTION_REQUIRED`. Joined operations use `withSerializedSavepoint` from `@makerkit/stack-kit/sql`. A caught review or enqueue failure rolls back the command's changes while preserving earlier host writes. Joined inbox reads wait for rollback before authorizing.

Use the supplied `tx` in every hook, including for Conversations calls. Starting another inbox command from a hook on that executor throws `NESTED_COMMAND`. Forward `[sqlSession]` and any native `savepoint` method through wrappers. Await the operation before running unrelated SQL on the outer executor.

## AI suggestions and human review

For staff-facing replies, pass both the ticket's `expectedRevision` and the transcript's `conversationRevision`. The Conversations append checks the transcript revision again, which also catches a message written directly through Conversations after the agent read the thread.

1. A trusted backend reads `publicContext` and generates a suggestion outside the transaction. Allow the bot actor to `propose` and `handoff`; keep `approve`, `reject` and replies for human reviewers.
2. Submit a `propose` command with the captured revisions. The command key becomes the draft ID. Reviewer-only `pendingDrafts` and `draft` reads expose it. It stays out of the transcript and triggers no delivery.
3. A different actor approves or rejects the draft. Approval may supply replacement text. If the transcript changed after generation, approval returns `stale`. A successful approval commits the public reply, the decision and its outbox job together. Read the exact sent text through the draft's `approvedMessageId`.
4. `handoff` moves an open ticket to `waiting_for_team`, assigns it or leaves it unassigned, and pauses automation until `resume_automation`. Gate any standalone bot send on `automationPaused` under the same lock.

```ts
const bot = { conversationId: "case/pump-42", actorId: "assistant-bot" };
const reviewer = { conversationId: "case/pump-42", actorId: "user_2" };

const ticket = await inbox.get(bot);
const transcript = await conversations.forTenant(tenantId).publicContext(bot);
if (ticket && transcript && !ticket.automationPaused) {
  await inbox.execute({
    ...bot,
    type: "propose",
    key: "suggestion:501",
    expectedRevision: ticket.revision,
    conversationRevision: transcript.revision,
    body: await suggestReply(transcript.items),
  });
}

const drafts = await inbox.pendingDrafts(reviewer, { limit: 10 });
const draft = drafts?.items[0];
const current = await inbox.get(reviewer);
if (draft && current) {
  const decided = await inbox.execute({
    ...reviewer,
    type: "approve", // or "reject", which takes no body
    key: `approve:${draft.id}`,
    draftId: draft.id,
    expectedRevision: current.revision,
    body: "A technician will visit on Tuesday.",
  });
  if (decided.status === "applied") {
    const sent = await inbox.draft(reviewer, draft.id);
    console.log("Sent as message", sent?.approvedMessageId);
  }
}
```

`pendingDrafts` takes `{ cursor?, limit? }` (1–100, default 20) and returns `{ items, nextCursor }`, or `null` when the ticket is missing or `authorize` refuses `review`.

### Recording reviews in Approvals

Register a reply workflow in `@makerkit/approvals` with `approved` and `rejected` decisions and pass the result of `bindReplyApprovals` as the inbox's `approvals` option. Every callback receives the inbox transaction. Scope the subject to the full draft identity, because draft IDs repeat across conversations, and persist the link under `(tenantId, conversationId, draft.id)`. The bridge pins `subjectVersion` to the draft's conversation revision. Drafts created before the bridge was enabled get a link on their first decision, in the same transaction, so `prepare` must name their original requester. A refusal from Approvals rolls back the draft decision, the public message and the outbox job.

<!-- snippet:reset -->
<!-- snippet:preamble -->

```ts
import type { ApprovalsService } from "@makerkit/approvals";
import type { ApprovalLink, Draft, SharedInboxOptions } from "@makerkit/shared-inbox";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

type Definitions = { inbox_reply: { decisions: ["approved", "rejected"] } };
declare const approvals: ApprovalsService<Definitions>;
declare const inboxOptions: SharedInboxOptions;
declare function draftSubjectId(draft: Draft): string;
declare function readApprovalLink(tx: SqlExecutor, draft: Draft): Promise<ApprovalLink | null>;
declare function writeApprovalLink(
  tx: SqlExecutor,
  draft: Draft,
  link: ApprovalLink,
): Promise<void>;
```

```ts
import { bindReplyApprovals, createSharedInbox } from "@makerkit/shared-inbox";

const review = bindReplyApprovals({
  type: "inbox_reply",
  prepare: async (_tx, draft) => ({ subjectId: draftSubjectId(draft), actorId: draft.authorId }),
  getLink: readApprovalLink,
  saveLink: writeApprovalLink,
  forTenant(tenantId, tx) {
    const client = approvals.forTenant(tenantId).inTransaction(tx);
    return {
      async request(input) {
        return (await client.request({ ...input, type: "inbox_reply", key: "request" })).approval;
      },
      async decide(input) {
        const approval = await client.get({ ...input, type: "inbox_reply", id: input.approvalId });
        if (!approval) throw new Error("Approval is unavailable");
        const result = await client.decide({
          ...input,
          type: "inbox_reply",
          expectedRevision: approval.revision,
          key: "decision",
        });
        if (result.status === "stale") throw new Error("Approval changed concurrently");
      },
    };
  },
});

const service = createSharedInbox({ ...inboxOptions, approvals: review });
```

## Errors

Expected refusals throw `SharedInboxError`. Test for a code with `isSharedInboxError(error, code)`.

| Code                    | When                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `NOT_FOUND`             | A command's ticket, conversation, draft or delivery does not exist, or `authorize` refused; reads return `null` instead |
| `CONFLICT`              | A provider reference belongs to another attempt or a reply already has a different delivery                             |
| `FORBIDDEN`             | A draft's author tried to approve or reject it; `details: { reason: "self_review" }`                                    |
| `INVALID_INPUT`         | An argument failed validation; `details: { path, reason }`                                                              |
| `NESTED_COMMAND`        | A hook started another inbox command on the executor of a joined command                                                |
| `TRANSACTION_REQUIRED`  | `inTransaction` received an executor that is not inside a transaction                                                   |
| `UNSUPPORTED_ISOLATION` | A command ran in a transaction that is not READ COMMITTED                                                               |

## Testing

`@makerkit/shared-inbox/testing` exports `createTestSharedInbox`, which runs the real Conversations and inbox migrations on in-process PGlite and records every reply handed to `enqueueReply`. Pass `{ managedDeliveries: true }` to exercise claims, retries and receipts. Install `@electric-sql/pglite` as a dev dependency.

```ts
import { createTestSharedInbox } from "@makerkit/shared-inbox/testing";

const { inbox, conversations, replies, close } = await createTestSharedInbox();
const tenant = inbox.forTenant("tenant_1");
const agent = { conversationId: "case/1", actorId: "agent" };

await tenant.open(agent, { type: "support-case", id: "1" });
await tenant.execute({
  ...agent,
  actorId: "customer",
  type: "receive",
  key: "email:1",
  body: "Help",
});
const ticket = await tenant.get(agent);
const transcript = await conversations.forTenant("tenant_1").publicContext(agent);
if (ticket && transcript) {
  await tenant.execute({
    ...agent,
    type: "reply",
    key: "reply:1",
    expectedRevision: ticket.revision,
    conversationRevision: transcript.revision,
    body: "On it.",
  });
}
console.log(replies); // [{ tenantId: "tenant_1", conversationId: "case/1", messageId }]
await close();
```

Both authorizers allow everything unless you pass `authorize` or `authorizeConversation`. The helper also accepts `approvals` and `clock`; pass `schema` and `conversationsSchema` to test non-default schemas. PGlite is a single session, so prove lock order and concurrency on PostgreSQL.

## Development

```sh
pnpm exec vp run --filter @makerkit/shared-inbox build
pnpm --filter @makerkit/shared-inbox test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/shared-inbox test:postgres
```

`test:postgres` covers a work-order discussion, duplicate inbound email, protected notes, reply contention, draft review through Approvals, the lock-order proof and the preview upgrade.
