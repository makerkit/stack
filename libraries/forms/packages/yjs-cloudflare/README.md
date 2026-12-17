# Makerkit Forms Durable Object rooms

Use `@makerkit/forms-yjs-cloudflare` to host a collaborative authoring draft on Cloudflare Workers. Each draft is one `FormsYjsRoom` Durable Object. It stores the [`@makerkit/forms-yjs`](../yjs/README.md) document in SQLite, syncs editors over hibernating WebSockets, and hands a reviewed snapshot to your server for publishing. Your Worker authenticates each editor and forwards the WebSocket upgrade to the room.

## Install

```sh
pnpm add @makerkit/forms-yjs-cloudflare @makerkit/forms-yjs yjs
```

`yjs` is a peer dependency. `@cloudflare/workers-types` is an optional peer for the Worker's types. Import the room and `formRoomUpgrade` from the package root in the Worker, and the connection helpers from `@makerkit/forms-yjs-cloudflare/client` in the browser.

Bind `FormsYjsRoom` as a SQLite-backed Durable Object using a `new_sqlite_classes` migration. The binding name is yours; the examples use `FORM_ROOMS`. The Worker must export the class under the name the binding gives.

```jsonc
// wrangler.jsonc
{
  "compatibility_date": "2026-04-07",
  "durable_objects": {
    "bindings": [{ "name": "FORM_ROOMS", "class_name": "FormsYjsRoom" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["FormsYjsRoom"] }],
}
```

Keep the binding private to Workers that authorize authoring. Use a Workers compatibility date on or after 2026-04-07 for automatic WebSocket close replies. [Cloudflare WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

## Connect an authorized editor

Authenticate the user in the Worker, check the WebSocket upgrade origin, and derive the room name from trusted tenant, form, and draft-generation identifiers. Initialize the room once with the editable definition using the private binding's `initialize()` RPC.

The request flows through three places:

1. The editor opens a WebSocket to a route of your Worker.
2. The Worker authenticates the editor, reads the author's grant version from the room, checks edit permission, and calls `room.fetch(formRoomUpgrade(request, grant))`. `formRoomUpgrade()` builds a new internal request that carries only the `Upgrade` header and the grant, so nothing else from the editor's request reaches the room.
3. The room checks the grant and its own state, accepts the socket, and syncs the document with the editor.

<!-- snippet:types @cloudflare/workers-types -->

The Worker binds the room as `FORM_ROOMS`. Authentication and the permission check are the host's:

<!-- snippet:preamble -->

```ts
import type { FormsYjsRoom } from "@makerkit/forms-yjs-cloudflare";

interface Env {
  FORM_ROOMS: DurableObjectNamespace<FormsYjsRoom>;
}
declare function authenticateEditor(request: Request): Promise<{
  authorId: string;
  tenantId: string;
  formId: string;
  draftGeneration: number;
}>;
declare function requireFormEditor(input: {
  authorId: string;
  tenantId: string;
  formId: string;
}): Promise<void>;
```

Create the room before the first editor connects. `initialize()` returns `{ ok: false, issues }` for a definition that fails validation, and throws when the room is already initialized or retired. A room that has not been initialized reads as `empty`.

```ts
import type { Definition } from "@makerkit/forms-core";

export async function openRoom(
  env: Env,
  draft: { tenantId: string; formId: string; draftGeneration: number },
  definition: Definition,
) {
  const name = JSON.stringify([draft.tenantId, draft.formId, draft.draftGeneration]);
  const room = env.FORM_ROOMS.getByName(name);

  const snapshot = await room.readDraft();
  if (snapshot.kind === "empty") {
    const seeded = await room.initialize(definition);
    if (!seeded.ok) return { status: "invalid_definition" as const, issues: seeded.issues };
  }

  // The editor passes this ID to connectFormRoom().
  return { status: "ready" as const, roomId: room.id.toString() };
}
```

Then forward each authorized upgrade to the room.

```ts
import { formRoomUpgrade } from "@makerkit/forms-yjs-cloudflare";
export { FormsYjsRoom } from "@makerkit/forms-yjs-cloudflare";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { authorId, tenantId, formId, draftGeneration } = await authenticateEditor(request);
    const room = env.FORM_ROOMS.getByName(JSON.stringify([tenantId, formId, draftGeneration]));
    const grantVersion = await room.getAuthorGrantVersion(authorId);
    await requireFormEditor({ authorId, tenantId, formId });

    return room.fetch(
      formRoomUpgrade(request, {
        authorId,
        grantVersion,
        expiresAt: Date.now() + 5 * 60_000,
      }),
    );
  },
};
```

A grant holds the `authorId`, the `grantVersion` read from the room, and `expiresAt` in Unix milliseconds. `expiresAt` must lie in the future and at most 15 minutes ahead, or `formRoomUpgrade()` throws. An author ID is 1 to 128 letters, digits, `_` or `-`. Use bounded, opaque author IDs.

`room.fetch()` answers the upgrade with one of these statuses:

| Status | Meaning                                                                            |
| ------ | ---------------------------------------------------------------------------------- |
| 101    | The room accepted the socket.                                                      |
| 403    | The grant is malformed or expired, or its version is not the author's current one. |
| 409    | The room is not initialized yet, or it is sealed for rollover.                     |
| 410    | The room is retired.                                                               |
| 503    | The room already holds 128 active sockets.                                         |

Read the grant version before checking edit permission so a revocation during the permission check invalidates that version. After committing an access revocation in the host, call `room.disconnectAuthor(authorId)`. It increments the author's grant version durably, closes existing sockets, and returns how many it closed. The room rejects an in-flight upgrade carrying the old version and rejects further traffic on superseded sockets. A restored author can connect with the new version after passing the host's permission check. A grant without `grantVersion` counts as version zero, so it is accepted only for an author who was never disconnected.

```ts
export async function revokeEditor(room: DurableObjectStub<FormsYjsRoom>, authorId: string) {
  // Commit the revocation in your own database first.
  const closedSockets = await room.disconnectAuthor(authorId);
  return { status: "revoked", closedSockets };
}
```

The room keeps the current grant version for revoked authors until the room retires. It closes expired authors on subsequent activity and reclaims their slots before admitting a new socket.

Return the intended room's `room.id.toString()` as `roomId` with the authorized editor descriptor. Derive it from the same trusted tenant, form, and draft generation as the upgrade route. Keep that ID for the lifetime of the editor, including reconnects. [Cloudflare Durable Object IDs](https://developers.cloudflare.com/durable-objects/api/id/)

On the editor, import the framework-free connection from the browser subpath. The editor
examples use the room ID and authorization endpoint from your server, and your own rendering:

<!-- snippet:reset -->
<!-- snippet:preamble -->

```ts
import type {
  FormRoomConnection,
  FormRoomConnectionStatus,
  FormRoomPresenceMember,
} from "@makerkit/forms-yjs-cloudflare/client";

declare const roomId: string, authorizedRoomUrl: string;
declare const connection: FormRoomConnection;
declare function getAuthorizedRoomUrl(input: { signal: AbortSignal }): Promise<string | null>;
declare function renderSyncStatus(status: FormRoomConnectionStatus): void;
declare function renderAuthors(authors: readonly FormRoomPresenceMember[]): void;
```

```ts
import { createYjsFormDraft } from "@makerkit/forms-yjs";
import { connectFormRoom } from "@makerkit/forms-yjs-cloudflare/client";
import { Doc } from "yjs";

const doc = new Doc();
const draft = createYjsFormDraft(doc);
const connection = connectFormRoom(doc, new WebSocket(authorizedRoomUrl), roomId);
const unsubscribe = connection.subscribe(() => {
  const status = connection.getStatus();
  renderSyncStatus(status);
  // Enable editing through `draft` once the status is "synced".
});

// Call when leaving the editor.
unsubscribe();
connection.disconnect();
```

`getStatus()` returns `connecting`, `syncing`, `synced`, `reconnecting` (the retrying helper only) or `disconnected`. `roomId` must be the room's Durable Object ID, and a Yjs document can be bound to one room only. Both are checked when the connection is created, which throws otherwise.

Wait for `synced` before the first edit. The connection verifies the expected room before exchanging Yjs state vectors and reports `synced` when the room has acknowledged the local changes. A room mismatch closes the socket with code `4004`. Use a fresh Yjs document for each generation and scope any local persistence to the same room ID. Dispose the connection when leaving the editor. [Yjs state vectors](https://docs.yjs.dev/api/document-updates)

### Reconnect automatically

Use `connectFormRoomWithRetry()` when the editor should resume after a transient failure or an expired author grant. Supply an `openSocket` factory that obtains authorization for the same room on each attempt.

```ts
import { connectFormRoomWithRetry } from "@makerkit/forms-yjs-cloudflare/client";
import { Doc } from "yjs";

const doc = new Doc();
const connection = connectFormRoomWithRetry(doc, {
  roomId,
  async openSocket(signal) {
    const authorizedUrl = await getAuthorizedRoomUrl({ signal });
    return authorizedUrl ? new WebSocket(authorizedUrl) : null;
  },
});
```

| Option                     | Default  | Purpose                                                                                      |
| -------------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `roomId`                   | required | The Durable Object ID of the room for this draft generation.                                 |
| `openSocket(signal)`       | required | Returns an authorized socket to the same room, or `null` when access is denied.              |
| `retryDelayMs`             | `300`    | First retry delay. Each retry doubles it, with jitter, up to `maxRetryDelayMs`.              |
| `maxRetryDelayMs`          | `10_000` | Longest retry delay.                                                                         |
| `maxRetries`               | `8`      | Consecutive failed attempts before the connection stops. Reaching `synced` resets the count. |
| `handshakeTimeoutMs`       | `15_000` | Time allowed to obtain the socket and complete its first sync.                               |
| `acknowledgementTimeoutMs` | `15_000` | Time allowed for the room to acknowledge each sent update.                                   |

Retries use bounded backoff and stop after the retry budget is exhausted. A room mismatch, a revoked socket, a socket the room closed when it was sealed or retired, an explicit disconnect, or a factory returning `null` also stops retries. The wrapper preserves the document and sends its offline edits after the next handshake. Use the optional local snapshot adapter below to retain edits across reloads. Call `disconnect()` to cancel a pending retry and abort its authorization request.

Both connection helpers allow 15 seconds for the room to acknowledge each sent update. Set `acknowledgementTimeoutMs` to tune this deadline. If the room does not respond, the single-socket helper disconnects and the retrying helper opens a freshly authorized socket. The next state-vector exchange recovers queued edits and avoids resending changes the room already stored.

### Show who is editing

Both connection helpers expose `getPresence()` and `subscribePresence()`.

```ts
const unsubscribePresence = connection.subscribePresence(() => {
  renderAuthors(connection.getPresence());
});
```

The roster reports the authorized author ID and active connection count. A second tab increments the count for that author. Use your application's normal directory to resolve display names and avatars. The room derives the roster from socket attachments, which survive hibernation and disappear when the socket closes. Presence stays outside the persisted Yjs document and Forms revisions.

The adapter allows up to 128 active sockets per room. Closing or revoking a socket updates the roster. Expired grants are checked on room activity. Deploy the room provider before the newer browser client so existing clients can continue to sync during the rollout.

## Save and publish

Use `room.readDraft()` for an author preview. Send the reviewed sequence and a fresh UUID for the publish action. Keep the same room generation, sequence, editable reference, and UUID on retries. Authorize the form and its room before reading either the publication or the draft. The
server examples use the room stub and a tenant-scoped Forms client:

<!-- snippet:reset -->
<!-- snippet:preamble -->

```ts
import type { EditableRef, FormsTenantClient } from "@makerkit/forms";
import type { FormsYjsRoom } from "@makerkit/forms-yjs-cloudflare";

declare const room: DurableObjectStub<FormsYjsRoom>;
declare const oldRoom: DurableObjectStub<FormsYjsRoom>, newRoom: DurableObjectStub<FormsYjsRoom>;
declare const forms: FormsTenantClient;
declare const expectedEditableRef: EditableRef;
declare const publicationId: string, reviewedSequence: number;
```

```ts
export async function publishReviewedDraft() {
  const attempt = { form: expectedEditableRef, publicationId };
  const prior = await forms.getDefinitionPublication(attempt);
  if (prior) return prior;

  const selected = await room.readDraftAt(reviewedSequence);
  if (selected.kind !== "ready") {
    // A concurrent attempt may have published while the room was advancing.
    return (await forms.getDefinitionPublication(attempt)) ?? selected;
  }

  return forms.publishDefinition({ ...attempt, definition: selected.definition });
}
```

Fetch the room snapshot before opening a database transaction. `publishDefinition()` saves and publishes atomically. Its stable UUID is the published revision ID, so a retry can recover the revision after the room advances. If `readDraftAt()` reports a newer draft and the publication is still absent, show the newer draft for review. If the application needs retirement to invalidate an already selected snapshot, serialize publication with the host's generation status in PostgreSQL.

The room stores each accepted document snapshot in SQLite before acknowledging or broadcasting changes. Cloudflare output gates hold the outgoing messages until the storage write commits. The room uses hibernating WebSockets and reloads the snapshot after restart. Frames and encoded room state are capped at 512 KiB. [Cloudflare storage gates](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

## Roll over a long-lived draft

Use `readCapacity()` to monitor encoded snapshot bytes against the room limit. A small live form can accumulate substantial Yjs history. Roll over before that history prevents further edits.

```ts
const { snapshotBytes, limitBytes } = await room.readCapacity();
const shouldRollOver = snapshotBytes > limitBytes * 0.75;
```

1. Review the old room's current draft and reserve a fresh room ID in the host's rollover record. Store the reviewed sequence with the old and new room IDs.
2. Call `oldRoom.sealForRollover(reviewedSequence)`. A `changed` result leaves the room editable for another review. A `sealed` result retains the reviewed definition, closes editor sockets with code `4005`, and refuses new upgrades. Repeating the seal at the same sequence recovers that definition after a restart.
3. Initialize the reserved room with the sealed definition. Serialize rollover attempts for that reservation in the host. If a previous initialization already succeeded, use the reserved room's ready snapshot to resume the switch.
4. Switch the host's active room pointer to the new generation. Editors need a fresh Yjs document and the new room ID. Unsynced edits remain in each editor's old local document for manual recovery.
5. Retire the sealed room after the switch. Keep the sealed snapshot available until the host has confirmed the new room is active.

```ts
export async function rollOverRoom() {
  const sealed = await oldRoom.sealForRollover(reviewedSequence);
  if (sealed.kind !== "sealed") {
    // "changed" means an editor wrote after the review: review the new sequence and try again.
    return { status: "not_sealed" as const, kind: sealed.kind, sequence: sealed.sequence };
  }

  // A retry finds the reserved room already seeded and skips the initialization.
  const next = await newRoom.readDraft();
  if (next.kind === "empty") {
    const seeded = await newRoom.initialize(sealed.definition);
    if (!seeded.ok) return { status: "invalid_definition" as const, issues: seeded.issues };
  }

  // Switch the host's active room pointer to newRoom here, then retire the sealed room.
  await oldRoom.retire();
  return { status: "rolled_over" as const, roomId: newRoom.id.toString() };
}
```

Only the reviewed Forms definition seeds the new room. Its collaboration history starts fresh. The host controls the public routing switch and can resume an interrupted rollout from its rollover record.

## Retire a room

Call `room.retire()` from an authorized draft-retention or deletion path. To guard a manual retirement, pass the sequence from the last reviewed snapshot.

```ts
export async function retireRoom() {
  const snapshot = await room.readDraft();
  const result = await room.retire(snapshot.sequence);
  if (result.kind === "changed") {
    return { status: "review_again", sequence: result.sequence };
  }
  return { status: "retired" };
}
```

Retirement atomically replaces the live draft with a marker, closes connected editors, and rejects future upgrades and initialization for that room. Repeating retirement returns the same result. To start a new collaborative draft, assign a new generation in the host application and create a fresh client document for that generation. Apply the host's retention policy to any independent copies and account for Cloudflare's point-in-time recovery window. [Cloudflare point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)

## Local verification

```sh
pnpm exec vp run -r build
pnpm --filter @makerkit/forms-yjs-cloudflare test:runtime
```

The runtime test connects editors over loopback WebSockets and verifies recovery and retirement. To verify publication as well, point the publication smoke test at disposable PostgreSQL.

```sh
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms \
  pnpm --filter @makerkit/forms-yjs-cloudflare test:publish
```

The publication test holds a PostgreSQL transaction open while a second editor changes the room. It verifies that the selected snapshot becomes the publication, the newer edit remains in the room, and a respondent can finish an older pinned draft.

## Protocol and local recovery

Roll out upgraded rooms first. Pass `protocolVersion: formRoomProtocolVersion`
to either connection helper from the client entry to require an explicit
protocol and generation match before the state-vector exchange. A mismatch
stops retries. The room closes an unsupported protocol with code 4006.
Omitting the option keeps the earlier binding handshake.

After checking access, call `openLocalFormRoom({ key, roomId, ttlMs, storage,
onError })` from the client entry. Use a separate opaque key per tenant,
editor, room generation and tab. Supply synchronous read, write and remove
methods that preserve Uint8Array values. The adapter snapshots the complete
document on each change, including offline edits. Its bound is 512 KiB.
Monitor storage and size failures through onError. Full snapshots can include
private authoring data. Apply the application's retention and storage policies.

A ready result supplies a room-bound `doc` to the draft and connection helpers.
On reload, the state-vector exchange merges edits with the latest server state.
Review any invalid merged definition before publication. A blocked result leaves
the saved record available for inspection. An expired record is removed on open.
Disconnect the socket before calling `close()`. Use `close({ erase: true })`
when access ends, and purge unattended records independently. Never reuse a
previous generation's document with a new room.
