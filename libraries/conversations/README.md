# Conversations

![MakerKit Conversations · @makerkit/conversations](../../docs/artwork/conversations/conversations-wide.svg)

`@makerkit/conversations` provides tenant-scoped threads on product records. Use it for an internal work-order discussion or a customer-facing conversation. The SDK owns message order, visibility, reply relationships, and idempotent writes.

## Install and migrate

Install `@makerkit/conversations`, `@makerkit/stack-kit` and your PostgreSQL driver. Conversations keeps its tables in a dedicated schema, `conversations` by default. Apply its migrations with `migrate` from `@makerkit/stack-kit/sql`, at deploy time or on startup; a rerun is a no-op.

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { ConversationAuthorization, ConversationAccess } from "@makerkit/conversations";
import type { Pool } from "pg";

declare const pool: Pool;
declare const tenantId: string;
declare function authorizeConversation(
  request: ConversationAuthorization,
): Promise<ConversationAccess>;
```

```ts
import { createConversations } from "@makerkit/conversations";
import { migrations, postgresConversationsStore } from "@makerkit/conversations/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations }); // or { schema: "support_threads" }

const conversations = createConversations({
  store: postgresConversationsStore(executor),
  authorize: authorizeConversation,
});

const thread = conversations.forTenant(tenantId);
const staff = { conversationId: "work-order/42", actorId: "user_1" };

const created = await thread.create(staff, { type: "work-order", id: "42" });
if (created.status === "created" || created.status === "duplicate") {
  const appended = await thread.append({
    ...staff,
    key: "message:123",
    visibility: "staff",
    body: "Inspect the pump.",
  });
  if (appended.status === "appended" || appended.status === "duplicate") {
    console.log(appended.messageId);
  }
}

const page = await thread.page(staff, { limit: 25 });
const next = page?.nextCursor ? await thread.page(staff, { cursor: page.nextCursor }) : null;
console.log(next?.items.length);
```

Derive the tenant from the authenticated server context and pass it to `forTenant`. Every call names an actor, `{ conversationId, actorId }`.

## Authorization and visibility

The `authorize` hook receives `{ actor, operation, conversationId, resource, tx }` and returns `staff`, `participant`, or `denied`. Any other answer counts as `denied`. `resource` is the record the conversation is attached to, or `null` when the conversation does not exist. The hook runs inside the operation's transaction, so read permissions through `tx` where revocation must serialize with writes.

| `operation`      | Asked by                                         | What the answer allows                                                              |
| ---------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `create`         | `create`                                         | `staff` creates the conversation                                                    |
| `append`         | `append`                                         | `staff` posts any message; `participant` posts `shared` messages only               |
| `guarded_append` | `append` with `expectedRevision`, after `append` | `staff` only                                                                        |
| `patch_metadata` | `patchMessageMetadata`                           | `staff` patches one message when metadata is enabled                                |
| `read`           | `page`, `message`, `resource`, `revision`        | `staff` reads everything; `participant` reads shared messages and the resource only |
| `context`        | `publicContext`                                  | `staff` only                                                                        |

A message is `shared`, visible to participants, or `staff`, a private note. A shared reply cannot reference a private note. Single-message reads and pagination enforce the same visibility rules, and a denied read returns `null`.

```ts
import type { ConversationAuthorization, ConversationAccess } from "@makerkit/conversations";

async function authorizeConversation({
  actor,
  resource,
  tx,
}: ConversationAuthorization): Promise<ConversationAccess> {
  if (resource === null) return "denied";
  const { rows } = await tx.query<{ role: string }>(
    "SELECT role FROM record_members WHERE tenant_id = $1 AND record_id = $2 AND user_id = $3",
    [actor.tenantId, resource.id, actor.actorId],
  );
  if (rows[0]?.role === "agent") return "staff";
  return rows[0]?.role === "customer" ? "participant" : "denied";
}
```

## Writing messages

`create(actor, resource)` attaches a conversation to a product record. `append(input)` writes one message. Both return a `status`:

| Call     | Status           | Meaning                                                                                                  |
| -------- | ---------------- | -------------------------------------------------------------------------------------------------------- |
| `create` | `created`        | The conversation was created; the result carries its `id`                                                |
| `create` | `duplicate`      | The conversation already exists for the same resource; the result carries its `id`                       |
| `create` | `key_conflict`   | The conversation ID is attached to another resource                                                      |
| `append` | `appended`       | The message was written; the result carries its `messageId`                                              |
| `append` | `duplicate`      | A retry of the same key and content; the result carries the original `messageId`                         |
| `append` | `key_conflict`   | The key was used before with another author, body, visibility, or parent                                 |
| `append` | `stale`          | `expectedRevision` was passed and the conversation has moved past it                                     |
| `append` | `invalid_parent` | `replyTo` names a message that is not in the conversation, or a shared message replies to a private note |

Following the Stack conventions, reads (`message`, `resource`, `revision`, `page`, `publicContext`) return `null` and commands (`create`, `append`, `patchMessageMetadata`) throw `ConversationsError` with code `NOT_FOUND` when the conversation does not exist or `authorize` refuses, so callers cannot tell the two apart. A participant who posts a `staff` message gets the same `NOT_FOUND`.

Each append takes an idempotency `key`. Reuse the same key for a retry. A body is plain text of at most 32,000 UTF-16 code units and cannot be blank.

The conversation's revision counts its messages: a new conversation is at revision 0 and each appended message adds one. Staff clients can read `revision` and pass `expectedRevision` to reject a stale draft.

The later examples use the `conversations` service created above and these values.

<!-- snippet:preamble -->

```ts
import type { ConversationsService, Message } from "@makerkit/conversations";

declare const conversations: ConversationsService;
declare const parentMessageId: string, generationId: string, mailboxId: string;
declare const emailReferences: string[];
declare function findConversationId(mailboxId: string, reference: string): Promise<string | null>;
declare function generateAnswer(transcript: Message[]): Promise<string>;
```

```ts
import { isConversationsError } from "@makerkit/conversations";

const thread = conversations.forTenant(tenantId);

try {
  const result = await thread.append({
    conversationId: "work-order/42",
    actorId: "customer_9",
    key: "portal:message-8841",
    visibility: "shared",
    body: "The pump is leaking again.",
    replyTo: parentMessageId,
  });
  switch (result.status) {
    case "appended":
    case "duplicate":
      console.log("Stored as", result.messageId);
      break;
    case "key_conflict":
    case "invalid_parent":
    case "stale":
      console.log("Nothing was written:", result.status);
      break;
  }
} catch (error) {
  if (isConversationsError(error, "NOT_FOUND")) console.log("No such conversation for this actor");
  else throw error;
}
```

## Reading messages

| Call                             | Returns                                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `page(actor, options?)`          | `{ items, nextCursor }` of the messages the actor may see, oldest first                         |
| `message(actor, id)`             | One message: `{ id, authorId, createdAt, body, visibility, replyTo }`                           |
| `resource(actor)`                | The attached record, `{ type, id }`                                                             |
| `revision(actor)`                | The current revision, for staff                                                                 |
| `publicContext(actor, options?)` | The latest shared messages with their revision, for a [trusted backend](#ai-chatbot-transcript) |

```ts
const thread = conversations.forTenant(tenantId);
const staff = { conversationId: "work-order/42", actorId: "user_1" };

const parent = await thread.message(staff, parentMessageId);
const record = await thread.resource(staff);
const revision = await thread.revision(staff);
if (parent && record && revision !== null) {
  console.log(`${record.type} ${record.id} at revision ${revision}: ${parent.body}`);
}
```

Lists take `{ cursor?, limit? }` (1–100, default 50) and return `{ items, nextCursor }`. Cursors are opaque; one that refers to a message the reader cannot see returns no messages. Message `createdAt` values are ISO 8601 UTC strings. Pass `clock` to `createConversations` to stamp them from your own clock; the database clock is the default.

## Staff message metadata

To attach a transcript or handover reason after a message arrives, apply the optional
migration set after the base migrations in the same schema. Then enable staff metadata
on the store. Existing messages start with `{}`. Older callers can still append and read
messages without selecting the new column.

```ts
import { createConversations } from "@makerkit/conversations";
import {
  messageMetadataMigrations,
  migrations,
  postgresConversationsStore,
} from "@makerkit/conversations/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });
await migrate({ executor, migrations: messageMetadataMigrations });
const support = createConversations({
  store: postgresConversationsStore(executor, { messageMetadata: true }),
  authorize: authorizeConversation,
}).forTenant(tenantId);

const staff = { conversationId: "work-order/42", actorId: "user_1" };
await support.create(staff, { type: "work-order", id: "42" });
const recording = await support.append({
  ...staff,
  key: "recording:42",
  visibility: "shared",
  body: "Voice message",
});
if (recording.status === "appended" || recording.status === "duplicate") {
  await support.patchMessageMetadata(staff, recording.messageId, {
    mediaKind: "voice",
    transcript: "The pump is making a noise.",
  });
  const message = await support.message(staff, recording.messageId);
  const transcript = message?.metadata?.transcript;
}
```

Grant `staff` for `patch_metadata` to allow writes. Staff with `read` access see `metadata`
on `message` and `page`. Participant reads and `publicContext` always omit it, even for a
shared message. A missing message or refused patch throws `NOT_FOUND`. Calling the method
on a store without metadata support throws `INVALID_INPUT` for authorized staff.

Each patch is a JSON object up to 64 levels deep. PostgreSQL merges top-level keys in one
update. Concurrent patches preserve unrelated keys. The last write to a key replaces its
whole value, including nested objects. `null` stores JSON null. Patches leave message
order, revision and append retries unchanged. To roll back the feature, disable the store
option and leave the column in place.

## Transactions and locks

The store opens its own transaction per call. To join a host transaction, pass the transaction-bound executor to `inTransaction`:

```ts
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);

await executor.transaction(async (tx) => {
  const thread = conversations.forTenant(tenantId).inTransaction(tx);
  const revision = await thread.lockForWrite("work-order/42");
  if (revision !== null) {
    await thread.append({
      conversationId: "work-order/42",
      actorId: "user_1",
      key: "status:closed",
      visibility: "staff",
      body: "Closed by the technician.",
    });
  }
});
```

Appends and metadata patches authorize with the conversation row locked, so an assignment or policy change that takes the same lock before revoking access is serialized with the write. That needs READ COMMITTED: both throw `UNSUPPORTED_ISOLATION` under any other isolation level. `lockForWrite` is the trusted composition entry point and skips authorization. Take it before locking rows of a library composed on top; Shared Inbox ships its own `lockForWrite` that takes both locks in order.

Pass the executor from the transaction callback. The PostgreSQL store refuses a root or autocommit executor with `TRANSACTION_REQUIRED`. Wrappers must forward `[sqlSession]` from `@makerkit/stack-kit/sql` and the driver's `savepoint` method when present. Calls sharing that token queue their storage operations with `runOnSession`. Await each operation before issuing unrelated SQL on the same connection.

## Email reply routing

After authenticating a provider callback and parsing its headers, pass the normalized reference IDs to `resolveEmailThread`, at most 50 of them. The `lookup` callback you provide should look up each ID in a tenant- and mailbox-scoped index and return the conversation ID or `null`.

```ts
import { resolveEmailThread } from "@makerkit/conversations";

const route = await resolveEmailThread({
  references: emailReferences,
  lookup: (reference) => findConversationId(mailboxId, reference),
});
if (route.status === "matched") {
  console.log("Reply belongs to", route.conversationId);
} else {
  console.log("Send to review:", route.status); // "unmatched" or "ambiguous"
}
```

A single matching conversation can be routed to the host's inbox handler. Conflicting references return `ambiguous` and missing references return `unmatched`. Send those cases to review or create a new conversation according to host policy.

A matched reference identifies a possible thread. Independently verify that the sender is allowed to write to it. The SDK stores plain text. Escape it when rendering HTML.

## Resources

`thread.resource(actor)` returns the record a conversation is attached to, and the `authorize` hook receives it for existing conversations. For one thread per application record, use a deterministic namespaced conversation ID such as `work-order/42`. Keep a host-owned index if the product needs several threads per record.

## AI chatbot transcript

Conversations can store chatbot messages. Use a stable bot actor and run the model outside the database transaction. From a trusted backend, `publicContext` reads a page of shared messages in display order and returns the revision captured with that page. It needs a `staff` answer for the separate `context` operation, so a bot can read shared context without ordinary transcript reads. Private notes are excluded. To read older history, pass `nextCursor` back as `cursor`, and require the same revision on each page or restart the read.

For a bot that answers directly, write its message with `expectedRevision` set to the captured revision and reuse a stable generation ID as the message key. Revision-guarded appends need a `staff` answer for the `guarded_append` operation, while the bot can keep participant-only `append` access. A newer customer message invalidates the generated reply, so refresh context before generating again. For human review before publication, submit the response as a [Shared Inbox draft](../shared-inbox/README.md#ai-suggestions-and-human-review) instead.

```ts
const thread = conversations.forTenant(tenantId);
const bot = { conversationId: "chat/881", actorId: "assistant-bot" };

const context = await thread.publicContext(bot, { limit: 30 });
if (context) {
  const answer = await generateAnswer(context.items); // outside any database transaction
  const result = await thread.append({
    ...bot,
    key: `generation:${generationId}`,
    visibility: "shared",
    body: answer,
    expectedRevision: context.revision,
  });
  if (result.status === "stale") console.log("A newer message arrived; read the context again");
}
```

The page excludes messages appended after the captured revision, even in the same transaction. A custom store's `recent` query must apply `ordinal <= throughRevision` before ordering and limiting the page. Both `page` and `publicContext` return `null` for a missing conversation and an empty page for a visible conversation with no matching messages. A malformed cursor throws `INVALID_INPUT`.

## Errors

Expected refusals throw `ConversationsError`. Test for a code with `isConversationsError(error, code)`.

| Code                    | When                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `NOT_FOUND`             | A command's conversation does not exist or `authorize` refused; reads return `null` instead |
| `INVALID_INPUT`         | An argument failed validation; `details: { path, reason }`                                  |
| `TRANSACTION_REQUIRED`  | `inTransaction` received an executor that is not inside a transaction                       |
| `UNSUPPORTED_ISOLATION` | An append or metadata patch ran outside READ COMMITTED                                      |

IDs follow the shared Stack rule: 1–255 UTF-16 code units without control characters.

## Testing

`@makerkit/conversations/testing` runs the real migrations on an in-process PGlite database, so consumer tests need no Docker. Install `@electric-sql/pglite` as a dev dependency.

```ts
import { createTestConversations } from "@makerkit/conversations/testing";

const { conversations, close } = await createTestConversations();
const thread = conversations.forTenant("tenant_1");
await thread.create({ conversationId: "c1", actorId: "agent" }, { type: "case", id: "1" });
await close();
```

The authorizer grants `staff` to everyone unless you pass `authorize`. The helper also accepts `clock`, `schema` and `messageMetadata: true`, and its result carries the `executor` for joined transactions. PGlite is a single session, so prove concurrency on PostgreSQL.

## Development

```sh
pnpm exec vp run --filter @makerkit/conversations build
pnpm --filter @makerkit/conversations test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/conversations test:postgres
```

`test:postgres` runs in uniquely named schemas that it drops afterwards. It skips with a hint when `STACK_TEST_DATABASE_URL` is unset and fails when `CI` is set.
