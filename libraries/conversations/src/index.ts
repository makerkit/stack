import { assertId, decodeCursor, encodeCursor, validateId } from "@makerkit/stack-kit";
import type { Clock, JsonObject } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { assertReadCommitted, runOnSession } from "@makerkit/stack-kit/sql";
import { copyMetadataPatch } from "./metadata.ts";
import { invalidInput, notFound, rethrowIsolation } from "./errors.ts";

export type { ConversationsErrorCode } from "./errors.ts";
export { ConversationsError, isConversationsError } from "./errors.ts";

/** Identifies one conversation of one tenant. */
export type ConversationScope = { tenantId: string; conversationId: string };
/** The authenticated actor of a tenant-scoped call, and the conversation it addresses. */
export type ConversationActor = { conversationId: string; actorId: string };
export type Visibility = "shared" | "staff";
/** The product record a conversation is attached to. */
export type Resource = { type: string; id: string };
export type Message = {
  id: string;
  authorId: string;
  /** ISO 8601 UTC. */
  createdAt: string;
  body: string;
  visibility: Visibility;
  replyTo: string | null;
  /** Only on staff message and page reads when message metadata is enabled. */
  metadata?: JsonObject;
};
export type AppendInput = ConversationActor & {
  /** Idempotency key: a retry with the same key and content returns `duplicate`. */
  key: string;
  body: string;
  visibility: Visibility;
  replyTo?: string;
  /** Rejects the write as `stale` unless the conversation is still at this revision. */
  expectedRevision?: number;
};
/** A missing conversation or a refused append throws `NOT_FOUND` instead. */
export type AppendResult =
  | { status: "appended" | "duplicate"; messageId: string }
  | { status: "stale" | "key_conflict" | "invalid_parent" };
/** A refused create throws `NOT_FOUND` instead. */
export type CreateResult =
  | { status: "created" | "duplicate"; id: string }
  | { status: "key_conflict" };
export type PageOptions = { cursor?: string | null; limit?: number };
export type MessagePage = { items: Message[]; nextCursor: string | null };
/** Shared messages in display order, with the revision they were read at. */
export type ContextPage = MessagePage & { revision: number };

export type ConversationOperation =
  | "create"
  | "read"
  | "append"
  | "guarded_append"
  | "context"
  | "patch_metadata";
export type ConversationAccess = "staff" | "participant" | "denied";

/** What the host's authorization hook receives. */
export type ConversationAuthorization = {
  actor: { tenantId: string; actorId: string };
  operation: ConversationOperation;
  conversationId: string;
  /** The stored resource, or the one being attached on `create`; `null` if none exists. */
  resource: Resource | null;
  /** The transaction the operation runs in, for transaction-scoped permission reads. */
  tx: SqlExecutor;
};

/** Storage operations bound to one transaction. */
export interface ConversationsStoreTransaction {
  readonly executor: SqlExecutor;
  create(
    scope: ConversationScope,
    resource: Resource,
  ): Promise<{ status: "created" | "duplicate" | "key_conflict" }>;
  revision(scope: ConversationScope, lock?: "shared" | "exclusive"): Promise<number | null>;
  resource(scope: ConversationScope): Promise<Resource | null>;
  /** Limit the page to message ordinals through the captured revision, inclusive. */
  recent(
    scope: ConversationScope,
    options: { before: string | null; limit: number; throughRevision: number },
  ): Promise<Message[]>;
  /** Returns `not_found` when the conversation does not exist. */
  append(
    input: AppendInput & { tenantId: string; createdAt: Date | null },
  ): Promise<AppendResult | { status: "not_found" }>;
  /** Atomically shallow-merge a patch. Return false for a missing message. */
  patchMessageMetadata?(scope: ConversationScope, id: string, patch: JsonObject): Promise<boolean>;
  message(scope: ConversationScope, id: string, staff: boolean): Promise<Message | null>;
  page(
    scope: ConversationScope,
    options: { staff: boolean; after: string | null; limit: number },
  ): Promise<Message[]>;
}

/** Conversations storage; `postgresConversationsStore` from `./postgres` implements it. */
export interface ConversationsStore {
  /** Runs `work` in a new transaction. */
  transaction<T>(work: (tx: ConversationsStoreTransaction) => Promise<T>): Promise<T>;
  /** Binds the store to a host transaction. */
  inTransaction(tx: SqlExecutor): ConversationsStoreTransaction;
}

export type ConversationsOptions = {
  store: ConversationsStore;
  /** Decides each actor's access inside the operation's transaction. */
  authorize(request: ConversationAuthorization): ConversationAccess | Promise<ConversationAccess>;
  /** Stamps message times. Defaults to the database clock. */
  clock?: Clock;
};

/**
 * Tenant-scoped conversation operations. Reads return `null` and commands throw `NOT_FOUND`
 * when the conversation does not exist or `authorize` refuses.
 */
export interface ConversationsClient {
  create(actor: ConversationActor, resource: Resource): Promise<CreateResult>;
  append(input: AppendInput): Promise<AppendResult>;
  /** Staff-only shallow merge. Leaves the conversation revision unchanged. */
  patchMessageMetadata(actor: ConversationActor, id: string, patch: JsonObject): Promise<void>;
  /** The current revision; staff only. */
  revision(actor: ConversationActor): Promise<number | null>;
  message(actor: ConversationActor, id: string): Promise<Message | null>;
  resource(actor: ConversationActor): Promise<Resource | null>;
  /** Latest shared messages for a trusted backend (`context` grant); page back with `cursor`. */
  publicContext(actor: ConversationActor, options?: PageOptions): Promise<ContextPage | null>;
  /** Messages the actor may see, oldest first. */
  page(actor: ConversationActor, options?: PageOptions): Promise<MessagePage | null>;
  /** The same operations inside a host transaction. */
  inTransaction(tx: SqlExecutor): ConversationsTransactionClient;
}

/** A client bound to a host transaction. */
export interface ConversationsTransactionClient extends ConversationsClient {
  /**
   * Trusted composition entry point: locks the conversation row without authorization and
   * returns its revision, or `null` when it does not exist. Take it before any lock of a
   * library composed on top, such as a Shared Inbox ticket.
   */
  lockForWrite(conversationId: string): Promise<number | null>;
}

export interface ConversationsService {
  forTenant(tenantId: string): ConversationsClient;
}

const maxBodyLength = 32000;
const defaultPageSize = 50;
const maxPageSize = 100;
const maxEmailReferences = 50;

const fail = (issue: { path: string; reason: string }) => invalidInput(issue.path, issue.reason);

function assertBody(body: unknown): void {
  if (typeof body !== "string") throw invalidInput("body", "not_string");
  if (body.trim() === "") throw invalidInput("body", "empty");
  if (body.length > maxBodyLength) throw invalidInput("body", "too_long");
  if (body.includes("\0") || !body.isWellFormed()) throw invalidInput("body", "malformed");
}

function assertActor(actor: ConversationActor): void {
  assertId(actor.conversationId, "conversationId", fail);
  assertId(actor.actorId, "actorId", fail);
}

function pageSize(limit: unknown): number {
  if (limit === undefined) return defaultPageSize;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxPageSize
  ) {
    throw invalidInput("limit", "out_of_range");
  }
  return limit;
}

const isPosition = (position: JsonObject): position is { id: string } =>
  validateId(position["id"]) === null;

function parsePage(options: PageOptions) {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw invalidInput("options", "not_object");
  }
  return { limit: pageSize(options.limit), cursor: readCursor(options.cursor) };
}

/** Cursors name the last message returned; readers only page from messages they can see. */
function readCursor(cursor: string | null | undefined): string | null {
  if (cursor === undefined || cursor === null) return null;
  const position = decodeCursor(cursor, isPosition);
  if (position === null) throw invalidInput("cursor", "malformed");
  return position.id;
}

/** Keeps the first `limit` of `limit + 1` rows; the extra row only signals another page. */
function takePage(rows: Message[], limit: number) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor({ id: last.id }) : null;
  return { items, nextCursor };
}

function assertAppendInput(input: AppendInput): void {
  assertActor(input);
  assertId(input.key, "key", fail);
  if (input.replyTo !== undefined) assertId(input.replyTo, "replyTo", fail);
  assertBody(input.body);
  if (input.visibility !== "staff" && input.visibility !== "shared") {
    throw invalidInput("visibility", "unknown");
  }
  const { expectedRevision } = input;
  if (
    expectedRevision !== undefined &&
    !(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0)
  ) {
    throw invalidInput("expectedRevision", "not_revision");
  }
}

// A custom store may include staff metadata even when returning shared messages.
function withoutMetadata(message: Message): Message {
  if (!("metadata" in message)) return message;
  const { metadata: _metadata, ...visible } = message;
  return visible;
}

export function createConversations(options: ConversationsOptions): ConversationsService {
  const { store, clock } = options;

  function messageTime(): Date | null {
    if (!clock) return null;
    const date = clock.now();
    if (
      !(date instanceof Date) ||
      !Number.isFinite(date.getTime()) ||
      date.getUTCFullYear() < 1 ||
      date.getUTCFullYear() > 9999
    ) {
      throw invalidInput("clock", "invalid_date");
    }
    return new Date(date.getTime());
  }

  function forTenant(tenantId: string): ConversationsClient {
    assertId(tenantId, "tenantId", fail);

    /** Operations that run in the bound transaction, or each in a new one. */
    function client(bound: ConversationsStoreTransaction | null): ConversationsClient {
      const run = <T>(work: (tx: ConversationsStoreTransaction) => Promise<T>): Promise<T> =>
        bound ? work(bound) : store.transaction(work);

      const scopeOf = (actor: ConversationActor): ConversationScope => ({
        tenantId,
        conversationId: actor.conversationId,
      });

      /** Asks the host for the actor's permission, treating any unexpected answer as a denial. */
      async function accessFor(
        tx: ConversationsStoreTransaction,
        actor: ConversationActor,
        operation: ConversationOperation,
        resource?: Resource,
      ): Promise<ConversationAccess> {
        // Even creation, which already has a resource, must wait for any pending
        // savepoint rollback before the host can authorize with SQL.
        const subject = await runOnSession(
          tx.executor,
          async () => resource ?? tx.resource(scopeOf(actor)),
        );
        // Pass the host only the actor fields, not the caller's whole request object.
        const access = await options.authorize({
          actor: { tenantId, actorId: actor.actorId },
          operation,
          conversationId: actor.conversationId,
          resource: subject && { ...subject },
          tx: tx.executor,
        });
        if (operation === "read" && !subject) return "denied";
        return access === "staff" || access === "participant" ? access : "denied";
      }

      // Authorize after locking so we see any revocation serialized by the same lock.
      async function lockForCommand(tx: ConversationsStoreTransaction, scope: ConversationScope) {
        await runOnSession(tx.executor, async () => {
          await assertReadCommitted(tx.executor).catch(rethrowIsolation);
          if ((await tx.revision(scope, "exclusive")) === null) throw notFound();
        });
      }

      // Each operation copies its arguments first so that the values it authorizes are the values it uses.
      return {
        async create(request, subject) {
          const actor = { ...request };
          const resource = { ...subject };
          assertActor(actor);
          assertId(resource.type, "resource.type", fail);
          assertId(resource.id, "resource.id", fail);
          return run(async (tx): Promise<CreateResult> => {
            if ((await accessFor(tx, actor, "create", resource)) !== "staff") throw notFound();
            const { status } = await runOnSession(tx.executor, () =>
              tx.create(scopeOf(actor), resource),
            );
            return status === "key_conflict" ? { status } : { status, id: actor.conversationId };
          });
        },
        async append(command) {
          const input = { ...command };
          assertAppendInput(input);
          return run(async (tx): Promise<AppendResult> => {
            await lockForCommand(tx, scopeOf(input));
            const access = await accessFor(tx, input, "append");
            const mayPost =
              access === "staff" || (access === "participant" && input.visibility === "shared");
            if (!mayPost) throw notFound();

            // Revision-guarded appends (e.g. bot replies) need their own staff grant.
            const guarded = input.expectedRevision !== undefined;
            if (guarded && (await accessFor(tx, input, "guarded_append")) !== "staff") {
              throw notFound();
            }
            // FOR UPDATE excludes other transactions. Serialize the final revision
            // and key checks with the write for siblings on this same connection.
            const result = await runOnSession(tx.executor, () =>
              tx.append({ ...input, tenantId, createdAt: messageTime() }),
            );
            if (result.status === "not_found") throw notFound();
            return result;
          });
        },
        async patchMessageMetadata(request, id, patch) {
          const actor = { ...request };
          assertActor(actor);
          assertId(id, "id", fail);
          const snapshot = copyMetadataPatch(patch);
          const scope = scopeOf(actor);
          return run(async (tx) => {
            await lockForCommand(tx, scope);
            if ((await accessFor(tx, actor, "patch_metadata")) !== "staff") throw notFound();
            await runOnSession(tx.executor, async () => {
              if (!tx.patchMessageMetadata) throw invalidInput("messageMetadata", "not_enabled");
              if (!(await tx.patchMessageMetadata(scope, id, snapshot))) throw notFound();
            });
          });
        },
        async revision(request) {
          const actor = { ...request };
          assertActor(actor);
          return run(async (tx) => {
            if ((await accessFor(tx, actor, "read")) !== "staff") return null;
            return runOnSession(tx.executor, () => tx.revision(scopeOf(actor)));
          });
        },
        async message(request, messageId) {
          const actor = { ...request };
          assertActor(actor);
          assertId(messageId, "id", fail);
          return run(async (tx) => {
            const access = await accessFor(tx, actor, "read");
            if (access === "denied") return null;
            const message = await runOnSession(tx.executor, () =>
              tx.message(scopeOf(actor), messageId, access === "staff"),
            );
            return message && access !== "staff" ? withoutMetadata(message) : message;
          });
        },
        async resource(request) {
          const actor = { ...request };
          assertActor(actor);
          return run(async (tx) => {
            if ((await accessFor(tx, actor, "read")) === "denied") return null;
            return runOnSession(tx.executor, () => tx.resource(scopeOf(actor)));
          });
        },
        async publicContext(request, pageOptions = {}) {
          const actor = { ...request };
          assertActor(actor);
          const { limit, cursor: before } = parsePage(pageOptions);
          return run(async (tx) => {
            const scope = scopeOf(actor);
            // The shared lock pins the revision returned with this page.
            const revision = await runOnSession(tx.executor, () => tx.revision(scope, "shared"));
            if (revision === null || (await accessFor(tx, actor, "context")) !== "staff") {
              return null;
            }
            const rows = await runOnSession(tx.executor, () =>
              tx.recent(scope, {
                before,
                limit: limit + 1,
                throughRevision: revision,
              }),
            );
            // Rows arrive newest first; return them in display order.
            const { items, nextCursor } = takePage(rows, limit);
            return { revision, items: items.reverse().map(withoutMetadata), nextCursor };
          });
        },
        async page(request, pageOptions = {}) {
          const actor = { ...request };
          assertActor(actor);
          const { limit, cursor: after } = parsePage(pageOptions);
          return run(async (tx) => {
            const access = await accessFor(tx, actor, "read");
            if (access === "denied") return null;
            const rows = await runOnSession(tx.executor, () =>
              tx.page(scopeOf(actor), {
                after,
                staff: access === "staff",
                limit: limit + 1,
              }),
            );
            return takePage(access === "staff" ? rows : rows.map(withoutMetadata), limit);
          });
        },
        inTransaction: (tx) => transactionClient(store.inTransaction(tx)),
      };
    }

    function transactionClient(
      bound: ConversationsStoreTransaction,
    ): ConversationsTransactionClient {
      return {
        ...client(bound),
        async lockForWrite(conversationId) {
          assertId(conversationId, "conversationId", fail);
          return runOnSession(bound.executor, () =>
            bound.revision({ tenantId, conversationId }, "exclusive"),
          );
        },
      };
    }

    return client(null);
  }

  return { forTenant };
}

/** Resolves trusted, parsed email references through a host-owned, tenant-scoped message index. */
export async function resolveEmailThread(input: {
  references: readonly string[];
  lookup(reference: string): Promise<string | null>;
}): Promise<{ status: "matched"; conversationId: string } | { status: "unmatched" | "ambiguous" }> {
  if (!Array.isArray(input?.references)) throw invalidInput("references", "not_array");
  if (input.references.length > maxEmailReferences) {
    throw invalidInput("references", "too_many");
  }
  const conversationIds = new Set<string>();
  for (const [index, reference] of [...new Set(input.references)].entries()) {
    assertId(reference, `references[${index}]`, fail);
    const conversationId = await input.lookup(reference);
    if (conversationId !== null) conversationIds.add(conversationId);
    // Stop at the first contradiction; any further lookups cannot resolve it.
    if (conversationIds.size > 1) return { status: "ambiguous" };
  }
  const [conversationId] = conversationIds;
  if (conversationId === undefined) return { status: "unmatched" };
  return { status: "matched", conversationId };
}
