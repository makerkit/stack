import type {
  AppendInput,
  AppendResult,
  ConversationsService,
  ConversationsTransactionClient,
  CreateResult,
  Resource,
} from "@makerkit/conversations";
import { assertId, decodeCursor, encodeCursor, validateId } from "@makerkit/stack-kit";
import type { Clock, JsonObject } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import {
  assertReadCommitted,
  runOnSession,
  sqlSession,
  withSerializedSavepoint,
} from "@makerkit/stack-kit/sql";
import {
  CommandConflict,
  invalidInput,
  notFound,
  rethrowIsolation,
  rethrowConversationsError,
  transactionRequired,
  SharedInboxError,
} from "./errors.ts";
import { assertActor, assertObject, assertRevision, fail, isUtcTime } from "./validation.ts";
import { createDeliveries, copySent, startDelivery } from "./deliveries.ts";
import type { Deliveries, DeliveryAttemptStore, SentDelivery } from "./deliveries.ts";

export type {
  Deliveries,
  DeliveryAttemptStore,
  DeliveryIssue,
  StoredDeliveryAttempt,
  DeliveryClaim,
  DeliveryClaimResult,
  DeliveryRevision,
  ManagedDelivery,
  ProviderError,
  ProviderReference,
  ProviderReceipt,
  SentDelivery,
  SendOutcome,
} from "./deliveries.ts";
export type { SharedInboxErrorCode } from "./errors.ts";
export { isSharedInboxError, SharedInboxError } from "./errors.ts";
export { bindReplyApprovals } from "./approvals.ts";
export type { ApprovalLink, ReplyApprovalsOptions } from "./approvals.ts";

/** Identifies one ticket: a conversation of a tenant. */
export type InboxScope = { tenantId: string; conversationId: string };
/** The authenticated actor of a tenant-scoped call and the ticket it addresses. */
export type InboxActor = { conversationId: string; actorId: string };

export type State = "waiting_for_team" | "waiting_for_customer" | "closed";
export type QueueQuery = {
  state: State;
  /** True selects pending reviews, false excludes them. Omit to include both. */
  pendingReview?: boolean;
  /**
   * `recent` (default): latest `lastActivityAt` first. `oldest`: longest-waiting customer
   * first, by `waitingSince`; tickets without a waiting customer come last.
   */
  order?: "oldest" | "recent";
  /** A teammate's tickets, or `null` for the unassigned queue. */
  assigneeId?: string | null;
};
export type QueueOptions = QueueQuery & { cursor?: string | null; limit?: number };
export type Ticket = InboxScope & {
  state: State;
  assigneeId: string | null;
  revision: number;
  /** The last command of any kind on this ticket, ISO 8601 UTC. */
  lastActivityAt: string;
  /** Since when a customer message has waited for an agent reply; `null` when none waits. */
  waitingSince: string | null;
  /** The first agent reply, ISO 8601 UTC; `null` until one is sent. */
  firstResponseAt: string | null;
  pendingReview: boolean;
  automationPaused: boolean;
};
export type DeliveryStatus = "queued" | "sent" | "failed" | "unknown";
export type Delivery = InboxScope & {
  messageId: string;
  status: DeliveryStatus;
  providerId: string | null;
  revision: number;
};
export type Draft = InboxScope & {
  id: string;
  body: string;
  authorId: string;
  conversationRevision: number;
  status: "pending" | "approved" | "rejected";
  decidedBy: string | null;
  approvedMessageId: string | null;
};
export type Command = InboxActor & { key: string } & (
    | {
        type: "receive";
        body: string;
        replyTo?: string;
        source?: { mailbox: string; eventId: string };
      }
    | { type: "note"; body: string; replyTo?: string; expectedRevision: number }
    | {
        type: "reply";
        /** An outbound reply already submitted by the host. Requires managed deliveries. */
        delivery?: SentDelivery;
        body: string;
        replyTo?: string;
        expectedRevision: number;
        conversationRevision: number;
      }
    | { type: "propose"; body: string; expectedRevision: number; conversationRevision: number }
    | { type: "approve"; draftId: string; body?: string; expectedRevision: number }
    | { type: "reject"; draftId: string; expectedRevision: number }
    | { type: "handoff"; assigneeId: string | null; expectedRevision: number }
    | { type: "assign"; assigneeId: string | null; expectedRevision: number }
    | { type: "close"; expectedRevision: number }
    | { type: "resume_automation"; expectedRevision: number }
  );

type Applied = {
  status: "applied" | "duplicate";
  messageId: string | null;
  draftId: string | null;
  revision: number;
};
/**
 * A missing ticket or draft, or a refused command, throws `NOT_FOUND` instead; an author
 * deciding their own draft throws `FORBIDDEN`.
 */
export type CommandResult =
  | Applied
  | {
      status:
        | "stale"
        | "key_conflict"
        | "invalid_parent"
        | "closed"
        | "draft_decided"
        | "route_conflict";
    };
export type OpenResult = CreateResult;
export type DeliveryReport = {
  messageId: string;
  /** The delivery `revision` read before the attempt started. */
  expectedRevision: number;
  status: "sent" | "failed" | "unknown";
  providerId?: string;
};
/** A missing delivery or a refused report throws `NOT_FOUND` instead. */
export type DeliveryReportResult = { status: "recorded" | "duplicate" | "stale" };
/**
 * The outcome of {@link SharedInboxTransactionClient.lockForWrite}: both locks are held, or
 * `unavailable` when the conversation or its ticket does not exist. It skips authorization,
 * so it returns rather than throwing `NOT_FOUND`.
 */
export type LockResult =
  | { status: "locked"; conversationRevision: number; ticket: Ticket }
  | { status: "unavailable" };
export type Page<T> = { items: T[]; nextCursor: string | null };
export type PageOptions = { cursor?: string | null; limit?: number };

/** A command's idempotency record: its key, a digest of its content and its message. */
export type Receipt = {
  key: string;
  content: string;
  messageId: string | null;
  /** The original result revision. Preview receipts can lack this value. */
  revision?: number | null;
};

export type InboxOperation = Command["type"] | "open" | "read" | "review" | "deliver" | "list";
/** The operation and resource an authorization decision is about. */
export type InboxAccessRequest = { actor: { tenantId: string; actorId: string } } & (
  | { operation: "list"; query: QueueQuery }
  | {
      operation: "deliver";
      conversationId: string;
      method: keyof Deliveries | "reportDelivery" | "reply";
    }
  | { operation: "assign" | "handoff"; conversationId: string; assigneeId: string | null }
  | {
      operation: Exclude<InboxOperation, "list" | "assign" | "handoff" | "deliver">;
      conversationId: string;
    }
);
/** What the host's one authorization hook receives, discriminated by `operation`. */
export type InboxAuthorization = InboxAccessRequest & {
  /** The operation's transaction, for transaction-scoped permission reads. */
  tx: SqlExecutor;
};

/** Changes a command makes to a ticket, applied by {@link SharedInboxStoreTransaction.save}. */
export type TicketUpdate = {
  state: State;
  assigneeId: string | null;
  automationPaused: boolean;
  /** `start` keeps an earlier waiting time; `clear` means nobody waits any more. */
  waiting: "start" | "clear" | "keep";
  /** Records the first response time unless one is set. */
  responded: boolean;
};
export type StoredQueueQuery = QueueQuery & {
  limit: number;
  cursor: { at: string | null; id: string } | null;
};

/** Storage operations bound to one transaction. */
export interface SharedInboxStoreTransaction {
  readonly executor: SqlExecutor;
  create(scope: InboxScope, now: Date | null): Promise<void>;
  get(scope: InboxScope, lock?: boolean): Promise<Ticket | null>;
  list(tenantId: string, query: StoredQueueQuery): Promise<Ticket[]>;
  draft(scope: InboxScope, id: string): Promise<Draft | null>;
  pendingDrafts(scope: InboxScope, after: string | null, limit: number): Promise<Draft[]>;
  createDraft(draft: Draft): Promise<void>;
  decideDraft(
    draft: Draft,
    decision: { status: "approved" | "rejected"; actorId: string; messageId: string | null },
  ): Promise<void>;
  /** Serializes intake of one provider event and returns the conversation it was routed to. */
  lockInbound(tenantId: string, mailbox: string, eventId: string): Promise<string | null>;
  saveInbound(scope: InboxScope, mailbox: string, eventId: string, now: Date | null): Promise<void>;
  /** Opt in to managed delivery for new replies. Existing legacy rows remain independent. */
  readonly attempts?: DeliveryAttemptStore;
  delivery(scope: InboxScope, messageId: string): Promise<Delivery | null>;
  queueDelivery(scope: InboxScope, messageId: string): Promise<void>;
  /** Compare-and-set on the delivery revision. */
  updateDelivery(
    delivery: Delivery,
    expectedRevision: number,
  ): Promise<{ status: "updated" | "stale" }>;
  /** For legacy adoption exclude messages already bound to a provider event. */
  receipt(
    scope: InboxScope,
    key: string,
    unclaimedOnly?: boolean,
  ): Promise<Omit<Receipt, "key"> | null>;
  /** Records a receipt without touching the ticket. */
  saveReceipt(scope: InboxScope, receipt: Receipt): Promise<void>;
  /** Applies a command's ticket update, bumps the revision and records its receipt. */
  save(scope: InboxScope, update: TicketUpdate, receipt: Receipt, now: Date | null): Promise<void>;
}

/** Shared Inbox storage; `postgresSharedInboxStore` from `./postgres` implements it. */
export interface SharedInboxStore {
  transaction<T>(work: (tx: SharedInboxStoreTransaction) => Promise<T>): Promise<T>;
  inTransaction(tx: SqlExecutor): SharedInboxStoreTransaction;
}

/** Joins Approvals to draft review. Throw to refuse; the whole command rolls back. */
export type ReplyApprovals = {
  request(input: { tx: SqlExecutor; draft: Draft }): Promise<void>;
  decide(input: {
    tx: SqlExecutor;
    draft: Draft;
    actorId: string;
    decision: "approved" | "rejected";
    body: string | null;
  }): Promise<void>;
};

export type OutboundReply = InboxScope & {
  messageId: string;
  tx: SqlExecutor;
  /** Present on managed jobs. Unique for every retry of the same reply. */
  jobKey?: string;
};

export type SharedInboxOptions = {
  /** Conversations over the same database; the inbox joins it to its own transactions. */
  conversations: ConversationsService;
  store: SharedInboxStore;
  /** Duration of a managed claim, in milliseconds. Defaults to 60,000. */
  deliveryLeaseMs?: number;
  /** Attest the outbound origin of a directly appended Conversations message for recordSent. */
  isOutboundReply?(
    input: OutboundReply & { authorId: string; actorId: string },
  ): boolean | Promise<boolean>;
  /** Called inside the operation transaction. Externally sent replies check both reply and deliver. */
  authorize(request: InboxAuthorization): boolean | Promise<boolean>;
  /** Writes a durable outbox job for a customer-visible reply, in the same transaction. */
  enqueueReply(reply: OutboundReply): Promise<void>;
  approvals?: ReplyApprovals;
  /** Stamps ticket times. Defaults to the database clock. */
  clock?: Clock;
};

/**
 * Tenant-scoped inbox operations. Reads return `null` and commands (`open`, `execute`,
 * `reportDelivery`) throw `NOT_FOUND` when the ticket does not exist or `authorize` refuses.
 */
export interface SharedInboxClient {
  open(actor: InboxActor, resource: Resource): Promise<OpenResult>;
  get(actor: InboxActor): Promise<Ticket | null>;
  draft(actor: InboxActor, id: string): Promise<Draft | null>;
  pendingDrafts(actor: InboxActor, options?: PageOptions): Promise<Page<Draft> | null>;
  list(actor: { actorId: string }, query: QueueOptions): Promise<Page<Ticket> | null>;
  /** Claims, settlements and provider receipts for managed replies. */
  readonly deliveries: Deliveries;
  delivery(actor: InboxActor, messageId: string): Promise<Delivery | null>;
  reportDelivery(actor: InboxActor, report: DeliveryReport): Promise<DeliveryReportResult>;
  execute(command: Command): Promise<CommandResult>;
  /** The same operations inside a host transaction. */
  inTransaction(tx: SqlExecutor): SharedInboxTransactionClient;
}

/** A client bound to a host transaction. */
export interface SharedInboxTransactionClient extends SharedInboxClient {
  /**
   * Trusted composition entry point: locks the conversation and then the ticket, without
   * authorization. Call it first when one transaction writes through both Conversations and
   * the inbox. Every inbox command takes the same two locks in the same order, so a
   * transaction that starts here can never deadlock with one.
   */
  lockForWrite(conversationId: string): Promise<LockResult>;
}

export interface SharedInboxService {
  forTenant(tenantId: string): SharedInboxClient;
}

const commandTypes: readonly string[] = [
  "receive",
  "reply",
  "note",
  "assign",
  "close",
  "handoff",
  "propose",
  "approve",
  "reject",
  "resume_automation",
] satisfies Command["type"][];
const queueStates: readonly string[] = [
  "waiting_for_team",
  "waiting_for_customer",
  "closed",
] satisfies State[];
const reportedDeliveryStatuses: readonly string[] = [
  "sent",
  "failed",
  "unknown",
] satisfies DeliveryStatus[];
/** Commands that would put new staff output on a closed ticket. */
const refusedWhenClosed: readonly string[] = [
  "reply",
  "propose",
  "approve",
  "handoff",
] satisfies Command["type"][];

const defaultQueuePage = 50;
const defaultDraftPage = 20;
const maxPageSize = 100;
const maxBodyLength = 32000;
/** Inbound receipts are keyed `source/<digest>`, so callers may not choose such keys themselves. */
const sourceKeyPrefix = "source/";

function assertBody(body: unknown): void {
  if (typeof body !== "string") throw invalidInput("body", "not_string");
  if (body.trim() === "") throw invalidInput("body", "empty");
  if (body.length > maxBodyLength) throw invalidInput("body", "too_long");
  if (body.includes("\0") || !body.isWellFormed()) throw invalidInput("body", "malformed");
}

function pageSize(limit: unknown, fallback: number): number {
  if (limit === undefined) return fallback;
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

type QueuePosition = { at: string | null; id: string };
const isQueuePosition = (position: JsonObject): position is QueuePosition =>
  (position["at"] === null || isUtcTime(position["at"])) && validateId(position["id"]) === null;
const isDraftPosition = (position: JsonObject): position is { id: string } =>
  validateId(position["id"]) === null;

function readCursor<P extends JsonObject>(
  cursor: string | null | undefined,
  isPosition: (position: JsonObject) => position is P,
): P | null {
  if (cursor === undefined || cursor === null) return null;
  const position = decodeCursor(cursor, isPosition);
  if (position === null) throw invalidInput("cursor", "malformed");
  return position;
}

function parseQueue(options: QueueOptions): StoredQueueQuery {
  const { state, assigneeId, order, pendingReview } = options;
  if (!queueStates.includes(state)) throw invalidInput("state", "unknown");
  if (assigneeId !== undefined && assigneeId !== null) assertId(assigneeId, "assigneeId", fail);
  if (order !== undefined && order !== "oldest" && order !== "recent") {
    throw invalidInput("order", "unknown");
  }
  if (pendingReview !== undefined && typeof pendingReview !== "boolean") {
    throw invalidInput("pendingReview", "not_boolean");
  }
  const cursor = readCursor(options.cursor, isQueuePosition);
  if (cursor?.at === null && order !== "oldest") throw invalidInput("cursor", "malformed");
  return {
    state,
    ...(assigneeId === undefined ? {} : { assigneeId }),
    ...(order === undefined ? {} : { order }),
    ...(pendingReview === undefined ? {} : { pendingReview }),
    limit: pageSize(options.limit, defaultQueuePage),
    cursor,
  };
}

/** Stores return one row past the limit so the page knows whether another follows. */
function splitPage<Row>(
  rows: Row[],
  limit: number,
  position: (last: Row) => JsonObject,
): Page<Row> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const more = rows.length > limit && last !== undefined;
  return { items, nextCursor: more ? encodeCursor(position(last)) : null };
}

/** Copies caller-owned objects so validation and use observe the same values. */
function copyCommand(input: Command): Command {
  assertObject(input, "command");
  if (input.type === "reply" && "delivery" in input) {
    return { ...input, delivery: copySent(input.delivery) };
  }
  if (input.type === "receive" && input.source !== undefined) {
    assertObject(input.source, "source");
    return { ...input, source: { ...input.source } };
  }
  return { ...input };
}

function assertCommand(command: Command): void {
  assertActor(command);
  assertId(command.key, "key", fail);
  if (!commandTypes.includes(command.type)) throw invalidInput("type", "unknown");
  if (command.type !== "receive") assertRevision(command.expectedRevision, "expectedRevision");

  switch (command.type) {
    case "receive":
      assertBody(command.body);
      if (command.replyTo !== undefined) assertId(command.replyTo, "replyTo", fail);
      if (command.source) {
        assertId(command.source.mailbox, "source.mailbox", fail);
        assertId(command.source.eventId, "source.eventId", fail);
      }
      break;
    case "note":
      assertBody(command.body);
      if (command.replyTo !== undefined) assertId(command.replyTo, "replyTo", fail);
      break;
    case "reply":
    case "propose":
      assertRevision(command.conversationRevision, "conversationRevision");
      assertBody(command.body);
      if (command.type === "reply" && command.replyTo !== undefined) {
        assertId(command.replyTo, "replyTo", fail);
      }
      break;
    case "approve":
      assertId(command.draftId, "draftId", fail);
      if (command.body !== undefined) assertBody(command.body);
      break;
    case "reject":
      assertId(command.draftId, "draftId", fail);
      break;
    case "assign":
    case "handoff":
      if (command.assigneeId !== null) assertId(command.assigneeId, "assigneeId", fail);
      break;
    case "close":
    case "resume_automation":
      break;
  }
  // Only a sourced receive records its receipt under the reserved prefix.
  const sourced = command.type === "receive" && Boolean(command.source);
  if (!sourced && command.key.startsWith(sourceKeyPrefix)) {
    throw invalidInput("key", "reserved_prefix");
  }
}

/**
 * Canonical command content, hashed into the receipt to tell a retry from a key reuse.
 * Legacy inbound receipts were written without the source, so they compare with
 * `includeSource` off.
 */
function commandContent(command: Command, includeSource = true): string {
  const prefix = [command.type, command.actorId];
  switch (command.type) {
    case "assign":
    case "handoff":
      return JSON.stringify([...prefix, command.assigneeId]);
    case "close":
    case "resume_automation":
      return JSON.stringify(prefix);
    case "approve":
      return JSON.stringify([...prefix, command.draftId, command.body ?? null]);
    case "reject":
      return JSON.stringify([...prefix, command.draftId, null]);
    case "propose":
      return JSON.stringify([...prefix, command.body, command.conversationRevision]);
    case "receive":
    case "note":
    case "reply": {
      const content = [...prefix, command.body, command.replyTo ?? null];
      if (command.type === "reply" && command.delivery) {
        const { mailbox, providerId } = command.delivery.reference;
        content.push("sent", mailbox, providerId);
      }
      if (command.type === "receive" && command.source && includeSource) {
        content.push(command.source.mailbox, command.source.eventId);
      }
      return JSON.stringify(content);
    }
  }
}

/** A proposal's key becomes its draft ID; approvals and rejections name the draft they decide. */
function commandDraftId(command: Command): string | null {
  if (command.type === "propose") return command.key;
  if (command.type === "approve" || command.type === "reject") return command.draftId;
  return null;
}

function withReplyTo(replyTo: string | undefined): { replyTo?: string } {
  return replyTo === undefined ? {} : { replyTo };
}

async function digestText(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Refusal = Exclude<CommandResult, Applied>;

// An integration may load a second copy of the library. A nested command
// through either copy could change a ticket before the outer decision settles.
const operationsKey = Symbol.for("@makerkit/shared-inbox/active-operations");
const registry = globalThis as typeof globalThis & { [operationsKey]?: WeakSet<object> };

export function createSharedInbox(options: SharedInboxOptions): SharedInboxService {
  const { store, clock, deliveryLeaseMs = 60_000 } = options;
  if (
    !Number.isInteger(deliveryLeaseMs) ||
    deliveryLeaseMs < 1 ||
    deliveryLeaseMs > 2_147_483_647
  ) {
    throw invalidInput("deliveryLeaseMs", "out_of_range");
  }
  const activeOperations = (registry[operationsKey] ??= new WeakSet<object>());

  function commandTime(): Date | null {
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

  function forTenant(tenantId: string): SharedInboxClient {
    assertId(tenantId, "tenantId", fail);
    const conversationsClient = options.conversations.forTenant(tenantId);

    /**
     * Locks the conversation and then the ticket: the inbox's one lock order. Conversations
     * appends lock the conversation row too, so a transaction that held the ticket while
     * waiting for the conversation could deadlock with any command or direct append.
     */
    async function lock(
      tx: SharedInboxStoreTransaction,
      conversations: ConversationsTransactionClient,
      conversationId: string,
    ): Promise<LockResult> {
      // Callers check permissions after these locks; that needs READ COMMITTED.
      await runOnSession(tx.executor, () => assertReadCommitted(tx.executor)).catch(
        rethrowIsolation,
      );
      const conversationRevision = await conversations
        .lockForWrite(conversationId)
        .catch(rethrowConversationsError);
      if (conversationRevision === null) return { status: "unavailable" };
      const ticket = await tx.get({ tenantId, conversationId }, true);
      if (!ticket) return { status: "unavailable" };
      return { status: "locked", conversationRevision, ticket };
    }

    function client(bound: SharedInboxStoreTransaction | null): SharedInboxClient {
      async function run<T>(
        operation: "read" | "command",
        work: (tx: SharedInboxStoreTransaction) => Promise<T>,
      ): Promise<T> {
        async function perform(tx: SharedInboxStoreTransaction) {
          const session = tx.executor[sqlSession] ?? tx.executor;
          activeOperations.add(session);
          try {
            return await work(tx);
          } finally {
            activeOperations.delete(session);
          }
        }
        if (!bound) return store.transaction(perform);
        const { executor } = bound;
        if (operation === "command" && activeOperations.has(executor[sqlSession] ?? executor)) {
          throw new SharedInboxError(
            "NESTED_COMMAND",
            "Finish the current inbox operation before starting a command.",
          );
        }
        // A caught failure must roll back the entire command. Queue reads too,
        // including any SQL in their authorization hook, until rollback finishes.
        let started = false;
        try {
          return await withSerializedSavepoint(executor, (inner) => {
            started = true;
            return perform(store.inTransaction(inner));
          });
        } catch (error) {
          // SAVEPOINT itself rejects an autocommit wrapper before any command runs.
          if (
            !started &&
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "25P01"
          ) {
            throw transactionRequired();
          }
          throw error;
        }
      }
      const scopeOf = (actor: InboxActor): InboxScope => ({
        tenantId,
        conversationId: actor.conversationId,
      });
      const actorOf = (actor: { actorId: string }) => ({ tenantId, actorId: actor.actorId });

      async function allowed(
        tx: SharedInboxStoreTransaction,
        request: InboxAccessRequest,
      ): Promise<boolean> {
        return (await options.authorize({ ...request, tx: tx.executor })) === true;
      }

      /** Authorizes an operation on one ticket. */
      const mayAccess = (
        tx: SharedInboxStoreTransaction,
        actor: InboxActor,
        ...[operation, method]:
          | ["open" | "read" | "review"]
          | ["deliver", keyof Deliveries | "reportDelivery" | "reply"]
      ) => {
        const { conversationId } = actor;
        if (operation === "deliver") {
          return allowed(tx, { actor: actorOf(actor), operation, conversationId, method });
        }
        return allowed(tx, { actor: actorOf(actor), operation, conversationId });
      };

      async function execute(
        tx: SharedInboxStoreTransaction,
        command: Command,
      ): Promise<CommandResult> {
        const conversations = conversationsClient.inTransaction(tx.executor);
        const scope = scopeOf(command);
        const source = command.type === "receive" ? command.source : undefined;

        // Lock order: conversation, ticket, then the inbound route.
        const locked = await lock(tx, conversations, command.conversationId);
        if (locked.status !== "locked") throw notFound();
        const { ticket, conversationRevision } = locked;
        // Same key order as `mayAccess`, so hosts see one request shape.
        const actor = actorOf(command);
        const { conversationId } = command;
        const permitted = await allowed(
          tx,
          command.type === "assign" || command.type === "handoff"
            ? { actor, operation: command.type, conversationId, assigneeId: command.assigneeId }
            : { actor, operation: command.type, conversationId },
        );
        if (!permitted) throw notFound();
        const sent = command.type === "reply" ? command.delivery : undefined;
        if (sent && !(await mayAccess(tx, command, "deliver", "reply"))) throw notFound();
        const firstRoute = source
          ? await tx.lockInbound(tenantId, source.mailbox, source.eventId)
          : null;
        if (firstRoute !== null && firstRoute !== command.conversationId) {
          return { status: "route_conflict" };
        }

        // Replay a recorded command, or refuse a key reused for different content.
        const draftId = commandDraftId(command);
        const content = await digestText(commandContent(command));
        const receiptKey = source
          ? `${sourceKeyPrefix}${await digestText(JSON.stringify([source.mailbox, source.eventId]))}`
          : command.key;
        const receipt = await tx.receipt(scope, receiptKey);
        if (receipt) {
          if (receipt.content !== content) return { status: "key_conflict" };
          return {
            status: "duplicate",
            messageId: receipt.messageId,
            draftId,
            revision: receipt.revision ?? ticket.revision,
          };
        }
        // A route without a receipt belongs to a deleted ticket, even if its ID was reused.
        if (firstRoute !== null) return { status: "route_conflict" };
        if (source && !command.key.startsWith(sourceKeyPrefix)) {
          // Inbound events received before source receipts were recorded under the caller's key.
          const legacy = await tx.receipt(scope, command.key, true);
          if (legacy) {
            const legacyContent = await digestText(commandContent(command, false));
            if (legacy.content !== legacyContent) return { status: "key_conflict" };

            const now = commandTime();
            const revision = legacy.revision ?? ticket.revision;
            await tx.saveInbound(scope, source.mailbox, source.eventId, now);
            await tx.saveReceipt(scope, {
              key: receiptKey,
              content,
              messageId: legacy.messageId,
              revision,
            });
            return {
              status: "duplicate",
              messageId: legacy.messageId,
              draftId: null,
              revision,
            };
          }
        }

        if (command.type !== "receive" && command.expectedRevision !== ticket.revision) {
          return { status: "stale" };
        }
        if (ticket.state === "closed" && refusedWhenClosed.includes(command.type)) {
          return { status: "closed" };
        }

        const update: TicketUpdate = {
          state: ticket.state,
          assigneeId: ticket.assigneeId,
          automationPaused: ticket.automationPaused,
          waiting: "keep",
          responded: false,
        };
        // Message keys stay within the shared ID limit whatever the receipt key's length.
        const messageKey = `inbox/${await digestText(receiptKey)}`;

        const appendMessage = async (
          message: Pick<AppendInput, "body" | "visibility" | "replyTo" | "expectedRevision">,
        ): Promise<AppendResult> => {
          const result = await conversations
            .append({
              conversationId: command.conversationId,
              actorId: command.actorId,
              key: messageKey,
              ...message,
            })
            .catch(rethrowConversationsError);
          // This command has no receipt, so a message already under its key came from another command.
          if (result.status === "duplicate") return { status: "key_conflict" };
          return result;
        };

        /** Appends a customer-visible reply and queues it for outbound delivery. */
        const sendReply = async (
          body: string,
          expectedRevision: number,
          replyTo?: string,
        ): Promise<AppendResult> => {
          const result = await appendMessage({
            body,
            visibility: "shared",
            expectedRevision,
            ...withReplyTo(replyTo),
          });
          if (result.status === "appended") {
            await startDelivery(tx, scope, result.messageId, options, sent);
            update.state = "waiting_for_customer";
            update.waiting = "clear";
            update.responded = true;
          }
          return result;
        };

        /** Applies the command to the conversation and the pending ticket update. */
        const apply = async (): Promise<{ messageId: string | null } | Refusal> => {
          switch (command.type) {
            case "propose": {
              if (conversationRevision !== command.conversationRevision) return { status: "stale" };
              const draft: Draft = {
                ...scope,
                id: command.key,
                body: command.body,
                authorId: command.actorId,
                conversationRevision: command.conversationRevision,
                status: "pending",
                decidedBy: null,
                approvedMessageId: null,
              };
              await tx.createDraft(draft);
              await options.approvals?.request({ tx: tx.executor, draft });
              return { messageId: null };
            }
            case "approve":
            case "reject": {
              const draft = await tx.draft(scope, command.draftId);
              if (!draft) throw notFound();
              if (draft.status !== "pending") return { status: "draft_decided" };
              // Authors cannot review their own drafts.
              if (draft.authorId === command.actorId) {
                throw new SharedInboxError(
                  "FORBIDDEN",
                  "Authors may not review their own drafts.",
                  {
                    details: { reason: "self_review" },
                  },
                );
              }

              let messageId: string | null = null;
              let approvedBody: string | null = null;
              if (command.type === "approve") {
                approvedBody = command.body ?? draft.body;
                const result = await sendReply(approvedBody, draft.conversationRevision);
                if (!("messageId" in result)) return result;
                messageId = result.messageId;
              }
              // With Approvals configured, a refusal throws and rolls back the already-staged
              // reply and outbox enqueue along with the decision.
              const decision = command.type === "approve" ? "approved" : "rejected";
              await options.approvals?.decide({
                tx: tx.executor,
                draft: { ...draft },
                actorId: command.actorId,
                decision,
                body: approvedBody,
              });
              await tx.decideDraft(draft, {
                status: decision,
                actorId: command.actorId,
                messageId,
              });
              return { messageId };
            }
            case "reply": {
              const result = await sendReply(
                command.body,
                command.conversationRevision,
                command.replyTo,
              );
              if (!("messageId" in result)) return result;
              return { messageId: result.messageId };
            }
            case "receive":
            case "note": {
              const result = await appendMessage({
                body: command.body,
                visibility: command.type === "note" ? "staff" : "shared",
                ...withReplyTo(command.replyTo),
              });
              if (!("messageId" in result)) return result;
              if (command.type === "receive") {
                update.state = "waiting_for_team";
                update.waiting = "start";
              }
              return { messageId: result.messageId };
            }
            case "assign":
            case "handoff":
              update.assigneeId = command.assigneeId;
              if (command.type === "handoff") {
                update.state = "waiting_for_team";
                update.automationPaused = true;
              }
              return { messageId: null };
            case "resume_automation":
              update.automationPaused = false;
              return { messageId: null };
            case "close":
              // Nobody waits on a closed ticket; a new customer message starts a new wait.
              update.state = "closed";
              update.waiting = "clear";
              return { messageId: null };
          }
        };

        const now = commandTime();
        const outcome = await apply();
        if ("status" in outcome) return outcome;
        const { messageId } = outcome;
        if (source) await tx.saveInbound(scope, source.mailbox, source.eventId, now);
        const revision = ticket.revision + 1;
        await tx.save(scope, update, { key: receiptKey, content, messageId, revision }, now);
        return { status: "applied", messageId, draftId, revision };
      }

      // Each method copies its caller-owned inputs first, so validation and use see the same values.
      return {
        deliveries: createDeliveries({
          joined: bound !== null,
          tenantId,
          options,
          deliveryLeaseMs,
          run,
          mayAccess,
          commandTime,
          conversationsClient,
          async lockTicket(tx, conversationId) {
            const result = await lock(
              tx,
              conversationsClient.inTransaction(tx.executor),
              conversationId,
            );
            return result.status === "locked";
          },
        }),
        async open(request, resource) {
          const actor = { ...request };
          const subject = { ...resource };
          assertActor(actor);
          assertId(subject.type, "resource.type", fail);
          assertId(subject.id, "resource.id", fail);
          return run("command", async (tx): Promise<OpenResult> => {
            await assertReadCommitted(tx.executor).catch(rethrowIsolation);
            if (!(await mayAccess(tx, actor, "open"))) throw notFound();
            const now = commandTime();
            const result = await conversationsClient
              .inTransaction(tx.executor)
              .create(actor, subject)
              .catch(rethrowConversationsError);
            // A retried open still ensures the ticket exists.
            if (result.status === "created" || result.status === "duplicate") {
              await tx.create(scopeOf(actor), now);
            }
            return result;
          });
        },
        async get(request) {
          const actor = { ...request };
          assertActor(actor);
          return run("read", async (tx) => {
            if (!(await mayAccess(tx, actor, "read"))) return null;
            return tx.get(scopeOf(actor));
          });
        },
        async draft(request, id) {
          const actor = { ...request };
          assertActor(actor);
          assertId(id, "id", fail);
          return run("read", async (tx) => {
            if (!(await mayAccess(tx, actor, "review"))) return null;
            return tx.draft(scopeOf(actor), id);
          });
        },
        async pendingDrafts(request, pageOptions = {}) {
          const actor = { ...request };
          assertActor(actor);
          assertObject(pageOptions, "options");
          const limit = pageSize(pageOptions.limit, defaultDraftPage);
          const after = readCursor(pageOptions.cursor, isDraftPosition);
          return run("read", async (tx) => {
            if (!(await mayAccess(tx, actor, "review"))) return null;
            const scope = scopeOf(actor);
            if (!(await tx.get(scope))) return null;
            const rows = await tx.pendingDrafts(scope, after?.id ?? null, limit + 1);
            return splitPage(rows, limit, (last) => ({ id: last.id }));
          });
        },
        async list(request, filters) {
          assertObject(request, "actor");
          assertObject(filters, "filters");
          const requester = { actorId: request.actorId };
          assertId(requester.actorId, "actorId", fail);
          const query = parseQueue({ ...filters });
          const { limit: _limit, cursor: _cursor, ...authorized } = query;
          return run("read", async (tx) => {
            if (
              !(await allowed(tx, {
                actor: actorOf(requester),
                operation: "list",
                query: authorized,
              }))
            ) {
              return null;
            }
            const rows = await tx.list(tenantId, { ...query, limit: query.limit + 1 });
            return splitPage(rows, query.limit, (last) => ({
              at: query.order === "oldest" ? last.waitingSince : last.lastActivityAt,
              id: last.conversationId,
            }));
          });
        },
        async delivery(request, messageId) {
          const actor = { ...request };
          assertActor(actor);
          assertId(messageId, "messageId", fail);
          return run("read", async (tx) => {
            if (!(await mayAccess(tx, actor, "read"))) return null;
            return tx.delivery(scopeOf(actor), messageId);
          });
        },
        async reportDelivery(request, input) {
          assertObject(input, "report");
          const reporter = { ...request };
          const { messageId, expectedRevision, status } = input;
          const providerId = input.providerId ?? null;
          assertActor(reporter);
          assertId(messageId, "messageId", fail);
          if (providerId !== null) assertId(providerId, "providerId", fail);
          assertRevision(expectedRevision, "expectedRevision");
          if (!reportedDeliveryStatuses.includes(status)) throw invalidInput("status", "unknown");

          return run("command", async (tx): Promise<DeliveryReportResult> => {
            const locked = await lock(
              tx,
              conversationsClient.inTransaction(tx.executor),
              reporter.conversationId,
            );
            if (
              locked.status !== "locked" ||
              !(await mayAccess(tx, reporter, "deliver", "reportDelivery"))
            )
              throw notFound();
            const current = await tx.delivery(scopeOf(reporter), messageId);
            if (!current) throw notFound();
            const revision = expectedRevision + 1;
            const alreadyRecorded =
              current.revision === revision &&
              current.status === status &&
              current.providerId === providerId;
            if (alreadyRecorded) return { status: "duplicate" };
            // "sent" is final: a later report cannot overwrite a confirmed delivery.
            if (current.revision !== expectedRevision || current.status === "sent") {
              return { status: "stale" };
            }
            const updated = await tx.updateDelivery(
              { ...current, status, providerId, revision },
              expectedRevision,
            );
            return { status: updated.status === "updated" ? "recorded" : "stale" };
          });
        },
        async execute(input) {
          const command = copyCommand(input);
          assertCommand(command);
          try {
            return await run("command", (tx) => execute(tx, command));
          } catch (error) {
            if (error instanceof CommandConflict) return { status: error.status };
            throw error;
          }
        },
        inTransaction: (tx) => transactionClient(store.inTransaction(tx)),
      };
    }

    function transactionClient(bound: SharedInboxStoreTransaction): SharedInboxTransactionClient {
      return {
        ...client(bound),
        async lockForWrite(conversationId) {
          assertId(conversationId, "conversationId", fail);
          const conversations = conversationsClient.inTransaction(bound.executor);
          return lock(bound, conversations, conversationId);
        },
      };
    }

    return client(null);
  }

  return { forTenant };
}
