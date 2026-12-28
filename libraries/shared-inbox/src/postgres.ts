import {
  defineMigrations,
  ident,
  isInTransaction,
  joinSql,
  runOnSession,
  sql,
  unsafeRawSql,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import type {
  MigrationSet,
  SqlExecutor,
  SqlFragment,
  TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import type {
  Delivery,
  Draft,
  InboxScope,
  SharedInboxStore,
  SharedInboxStoreTransaction,
  Ticket,
} from "./index.ts";
import { attemptSql, bindAttempts, recoverySql } from "./attempt-store.ts";
import { CommandConflict, invalidInput, transactionRequired } from "./errors.ts";

/** The schema Shared Inbox uses when the consumer picks none. */
export const defaultSharedInboxSchema = "shared_inbox";
/** The Conversations schema Shared Inbox references when the consumer names none. */
export const defaultConversationsSchema = "conversations";

/**
 * The migration set's reference to the Conversations schema. The kit renders the token after
 * hashing, so checksums are the same wherever Conversations lives.
 */
const conversationsReference = "CONVERSATIONS_SCHEMA";
const conversationsToken = `__${conversationsReference}__`;

const initSql = `
CREATE TABLE __SCHEMA__.ticket (
 tenant_id text NOT NULL, conversation_id text NOT NULL,
 state text NOT NULL DEFAULT 'waiting_for_team',
 assignee_id text, revision bigint NOT NULL DEFAULT 0,
 last_activity_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
 waiting_since timestamptz(3), first_response_at timestamptz(3),
 automation_paused boolean NOT NULL DEFAULT false, pending_review boolean NOT NULL DEFAULT false,
 CONSTRAINT ticket_state_check CHECK (state IN ('waiting_for_team','waiting_for_customer','closed')),
 CONSTRAINT ticket_pkey PRIMARY KEY (tenant_id,conversation_id),
 CONSTRAINT ticket_conversation_fkey FOREIGN KEY (tenant_id,conversation_id)
   REFERENCES ${conversationsToken}.conversation (tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX ticket_activity ON __SCHEMA__.ticket (tenant_id,state,last_activity_at,conversation_id);
CREATE INDEX ticket_assignee_activity ON __SCHEMA__.ticket
 (tenant_id,state,assignee_id,last_activity_at,conversation_id);
CREATE INDEX ticket_review_activity ON __SCHEMA__.ticket
 (tenant_id,state,last_activity_at,conversation_id) WHERE pending_review;
CREATE INDEX ticket_review_assignee_activity ON __SCHEMA__.ticket
 (tenant_id,state,assignee_id,last_activity_at,conversation_id) WHERE pending_review;
CREATE INDEX ticket_waiting ON __SCHEMA__.ticket
 (tenant_id,state,(COALESCE(waiting_since,'infinity'::timestamptz)),conversation_id);
CREATE INDEX ticket_assignee_waiting ON __SCHEMA__.ticket
 (tenant_id,state,assignee_id,(COALESCE(waiting_since,'infinity'::timestamptz)),conversation_id);
CREATE TABLE __SCHEMA__.command (
 tenant_id text NOT NULL, conversation_id text NOT NULL, request_key text NOT NULL,
 content text NOT NULL, message_id text, result_revision bigint,
 CONSTRAINT command_pkey PRIMARY KEY (tenant_id,conversation_id,request_key),
 CONSTRAINT command_ticket_fkey FOREIGN KEY (tenant_id,conversation_id)
   REFERENCES __SCHEMA__.ticket (tenant_id,conversation_id) ON DELETE CASCADE
);
CREATE INDEX command_source_message ON __SCHEMA__.command (tenant_id,conversation_id,message_id)
 WHERE request_key LIKE 'source/%';
CREATE TABLE __SCHEMA__.draft (
 tenant_id text NOT NULL, conversation_id text NOT NULL, id text NOT NULL,
 body text NOT NULL, author_id text NOT NULL, conversation_revision bigint NOT NULL,
 status text NOT NULL DEFAULT 'pending',
 decided_by text, approved_message_id text,
 CONSTRAINT draft_status_check CHECK (status IN ('pending','approved','rejected')),
 CONSTRAINT draft_decided_check CHECK ((status='pending')=(decided_by IS NULL)),
 CONSTRAINT draft_approved_check CHECK ((status='approved')=(approved_message_id IS NOT NULL)),
 CONSTRAINT draft_pkey PRIMARY KEY (tenant_id,conversation_id,id),
 CONSTRAINT draft_approved_message_fkey FOREIGN KEY (tenant_id,conversation_id,approved_message_id)
   REFERENCES ${conversationsToken}.message (tenant_id,conversation_id,id) DEFERRABLE INITIALLY DEFERRED,
 CONSTRAINT draft_ticket_fkey FOREIGN KEY (tenant_id,conversation_id)
   REFERENCES __SCHEMA__.ticket (tenant_id,conversation_id) ON DELETE CASCADE
);
CREATE INDEX draft_pending ON __SCHEMA__.draft (tenant_id,conversation_id,id) WHERE status='pending';
CREATE TABLE __SCHEMA__.inbound (
 tenant_id text NOT NULL, mailbox text NOT NULL, event_id text NOT NULL, conversation_id text NOT NULL,
 first_received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CONSTRAINT inbound_pkey PRIMARY KEY (tenant_id,mailbox,event_id)
);
CREATE INDEX inbound_retention ON __SCHEMA__.inbound (tenant_id,first_received_at);
CREATE TABLE __SCHEMA__.delivery (
 tenant_id text NOT NULL, conversation_id text NOT NULL, message_id text NOT NULL,
 status text NOT NULL DEFAULT 'queued',
 provider_id text, revision integer NOT NULL DEFAULT 0,
 CONSTRAINT delivery_status_check CHECK (status IN ('queued','sent','failed','unknown')),
 CONSTRAINT delivery_revision_check CHECK (revision >= 0),
 CONSTRAINT delivery_queued_check CHECK ((status='queued')=(revision=0)),
 CONSTRAINT delivery_pkey PRIMARY KEY (tenant_id,conversation_id,message_id),
 CONSTRAINT delivery_message_fkey FOREIGN KEY (tenant_id,conversation_id,message_id)
   REFERENCES ${conversationsToken}.message (tenant_id,conversation_id,id) ON DELETE CASCADE
);
`;

export type SharedInboxMigrationsOptions = {
  /** The schema Conversations' migrations were applied to. Defaults to `conversations`. */
  conversationsSchema?: string;
};

/**
 * Shared Inbox's migrations, whose foreign keys reference the Conversations tables in
 * `conversationsSchema`. Apply Conversations' migrations first.
 *
 * The Conversations schema is the set's `CONVERSATIONS_SCHEMA` reference, rendered after
 * hashing, so checksums do not depend on it. This is the same as passing
 * `references: { CONVERSATIONS_SCHEMA: conversationsSchema }` to `migrate` with
 * {@link migrations}.
 */
export function sharedInboxMigrations(options: SharedInboxMigrationsOptions = {}): MigrationSet {
  const conversationsSchema = validateSchemaName(
    options.conversationsSchema,
    defaultConversationsSchema,
  );
  return defineMigrations({
    namespace: "shared_inbox",
    defaultSchema: defaultSharedInboxSchema,
    references: { [conversationsReference]: { default: conversationsSchema } },
    migrations: [
      { version: 1, name: "0001_init", sql: initSql },
      { version: 2, name: "0002_delivery_attempts", sql: attemptSql(conversationsToken) },
      { version: 3, name: "0003_delivery_recovery", sql: recoverySql },
    ],
  });
}

/**
 * Shared Inbox's migrations. Conversations defaults to the `conversations` schema; pass
 * `references: { CONVERSATIONS_SCHEMA: "<schema>" }` to `migrate` when it lives elsewhere.
 */
export const migrations: MigrationSet = sharedInboxMigrations();

export type PostgresSharedInboxStoreOptions = {
  /** Use managed claims and receipts for new replies. Legacy delivery rows remain accessible. */
  managedDeliveries?: boolean;
  /** The schema the migrations were applied to. Defaults to `shared_inbox`. */
  schema?: string;
};

const isoTime = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Constant column lists. Postgres returns bigint columns as text; the store converts them back.
const ticketColumns = unsafeRawSql(`tenant_id AS "tenantId",conversation_id AS "conversationId",
 state,assignee_id AS "assigneeId",revision::text,automation_paused::text AS "automationPaused",
 ${isoTime("last_activity_at")} AS "lastActivityAt",${isoTime("waiting_since")} AS "waitingSince",
 ${isoTime("first_response_at")} AS "firstResponseAt",pending_review::text AS "pendingReview"`);
const draftColumns = unsafeRawSql(`tenant_id AS "tenantId",conversation_id AS "conversationId",id,
 body,author_id AS "authorId",conversation_revision::text AS "conversationRevision",status,
 decided_by AS "decidedBy",approved_message_id AS "approvedMessageId"`);
const deliveryColumns = unsafeRawSql(`tenant_id AS "tenantId",conversation_id AS "conversationId",
 message_id AS "messageId",status,provider_id AS "providerId",revision::text`);
const waitingKey = unsafeRawSql("COALESCE(waiting_since,'infinity'::timestamptz)");

type TicketRow = Omit<Ticket, "revision" | "pendingReview" | "automationPaused"> & {
  revision: string;
  pendingReview: string;
  automationPaused: string;
};
type DeliveryRow = Omit<Delivery, "revision"> & { revision: string };
type DraftRow = Omit<Draft, "conversationRevision"> & { conversationRevision: string };

const toTicket = (row: TicketRow): Ticket => ({
  ...row,
  revision: Number(row.revision),
  automationPaused: row.automationPaused === "true",
  pendingReview: row.pendingReview === "true",
});
const toDraft = (row: DraftRow): Draft => ({
  ...row,
  conversationRevision: Number(row.conversationRevision),
});
/**
 * The injected clock's time, or the database clock when none is injected. The database clock
 * is `statement_timestamp()`, not `clock_timestamp()`: one statement stamps several columns,
 * and each would otherwise read a different instant.
 */
const nowOr = (now: Date | null) =>
  sql`COALESCE(${now?.toISOString() ?? null}::timestamptz,statement_timestamp())`;

/**
 * Stores Shared Inbox state in PostgreSQL through any `SqlExecutor`. Use the same database
 * as Conversations: inbox transactions join Conversations through `inTransaction`. The
 * executor must provide `transaction`; commands require READ COMMITTED.
 */
export function postgresSharedInboxStore(
  executor: TransactionalSqlExecutor,
  options: PostgresSharedInboxStoreOptions = {},
): SharedInboxStore {
  const schema = validateSchemaName(options.schema, defaultSharedInboxSchema);
  const { managedDeliveries: managed = false } = options;
  if (typeof managed !== "boolean") throw invalidInput("managedDeliveries", "not_boolean");
  const ticket = ident(schema, "ticket");
  const command = ident(schema, "command");
  const draftTable = ident(schema, "draft");
  const inbound = ident(schema, "inbound");
  const delivery = ident(schema, "delivery");

  function bind(tx: SqlExecutor): SharedInboxStoreTransaction {
    async function rows<Row>(query: SqlFragment): Promise<Row[]> {
      return runOnSession(tx, async () => {
        if (!tx.savepoint && !(await isInTransaction(tx))) throw transactionRequired();
        return (await tx.query<Row>(query.text, query.values)).rows;
      });
    }
    const where = (scope: InboxScope) =>
      sql`tenant_id=${scope.tenantId} AND conversation_id=${scope.conversationId}`;

    return {
      executor: tx,
      ...(managed ? { attempts: bindAttempts(schema, rows) } : {}),
      async create(scope, now) {
        await rows(sql`INSERT INTO ${ticket} (tenant_id,conversation_id,last_activity_at)
          VALUES (${scope.tenantId},${scope.conversationId},${nowOr(now)}) ON CONFLICT DO NOTHING`);
      },
      async get(scope, lock = false) {
        const [row] = await rows<TicketRow>(sql`SELECT ${ticketColumns} FROM ${ticket}
          WHERE ${where(scope)}${lock ? sql` FOR UPDATE` : sql``}`);
        return row ? toTicket(row) : null;
      },
      async list(tenantId, { state, cursor, limit, assigneeId, pendingReview, order }) {
        const filters = [sql`tenant_id=${tenantId}`, sql`state=${state}`];
        if (assigneeId === null) filters.push(sql`assignee_id IS NULL`);
        else if (assigneeId !== undefined) filters.push(sql`assignee_id=${assigneeId}`);
        if (pendingReview !== undefined)
          filters.push(pendingReview ? sql`pending_review` : sql`NOT pending_review`);

        // `oldest` is the longest-waiting customer; tickets nobody waits on sort last.
        const oldest = order === "oldest";
        const sortKey = oldest ? waitingKey : unsafeRawSql("last_activity_at");
        if (cursor) {
          const at = oldest
            ? sql`COALESCE(${cursor.at}::timestamptz,'infinity'::timestamptz)`
            : sql`${cursor.at}::timestamptz`;
          filters.push(
            oldest
              ? sql`(${sortKey},conversation_id) > (${at},${cursor.id})`
              : sql`(${sortKey},conversation_id) < (${at},${cursor.id})`,
          );
        }
        const direction = oldest ? sql`ASC` : sql`DESC`;
        const found = await rows<TicketRow>(sql`SELECT ${ticketColumns} FROM ${ticket}
          WHERE ${joinSql(filters, sql` AND `)}
          ORDER BY ${sortKey} ${direction},conversation_id ${direction} LIMIT ${limit}`);
        return found.map(toTicket);
      },
      async draft(scope, id) {
        const [row] = await rows<DraftRow>(sql`SELECT ${draftColumns} FROM ${draftTable}
          WHERE ${where(scope)} AND id=${id}`);
        return row ? toDraft(row) : null;
      },
      async pendingDrafts(scope, after, limit) {
        const afterCursor = after === null ? sql`` : sql` AND id>${after}`;
        const found = await rows<DraftRow>(sql`SELECT ${draftColumns} FROM ${draftTable}
          WHERE ${where(scope)} AND status='pending'${afterCursor} ORDER BY id LIMIT ${limit}`);
        return found.map(toDraft);
      },
      async createDraft(draft) {
        await rows(sql`INSERT INTO ${draftTable}
          (tenant_id,conversation_id,id,body,author_id,conversation_revision)
          VALUES (${draft.tenantId},${draft.conversationId},${draft.id},${draft.body},
            ${draft.authorId},${draft.conversationRevision})`);
      },
      async decideDraft(draft, decision) {
        const changed = await rows(sql`UPDATE ${draftTable}
          SET status=${decision.status},decided_by=${decision.actorId},
            approved_message_id=${decision.messageId}
          WHERE ${where(draft)} AND id=${draft.id} AND status='pending' RETURNING id`);
        if (changed.length === 0) throw new CommandConflict("draft_decided");
      },
      async lockInbound(tenantId, mailbox, eventId) {
        await rows(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
            "shared_inbox.inbound",
            tenantId,
            mailbox,
            eventId,
          ])},0))`,
        );
        const [row] = await rows<{ id: string }>(sql`SELECT conversation_id AS id FROM ${inbound}
          WHERE tenant_id=${tenantId} AND mailbox=${mailbox} AND event_id=${eventId}`);
        return row?.id ?? null;
      },
      async saveInbound(scope, mailbox, eventId, now) {
        const claimed = await rows(sql`INSERT INTO ${inbound}
          (tenant_id,conversation_id,mailbox,event_id,first_received_at)
          VALUES (${scope.tenantId},${scope.conversationId},${mailbox},${eventId},${nowOr(now)})
          ON CONFLICT DO NOTHING RETURNING conversation_id`);
        if (claimed.length === 0) throw new CommandConflict("route_conflict");
      },
      async delivery(scope, messageId) {
        const [row] = await rows<DeliveryRow>(sql`SELECT ${deliveryColumns} FROM ${delivery}
          WHERE ${where(scope)} AND message_id=${messageId}`);
        return row ? { ...row, revision: Number(row.revision) } : null;
      },
      async queueDelivery(scope, messageId) {
        await rows(sql`INSERT INTO ${delivery} (tenant_id,conversation_id,message_id)
          VALUES (${scope.tenantId},${scope.conversationId},${messageId})`);
      },
      async updateDelivery(next, expected) {
        const updated = await rows(sql`UPDATE ${delivery}
          SET status=${next.status},provider_id=${next.providerId},revision=revision+1
          WHERE ${where(next)} AND message_id=${next.messageId} AND revision=${expected}
          RETURNING message_id`);
        return { status: updated.length > 0 ? "updated" : "stale" };
      },
      async receipt(scope, key, unclaimedOnly = false) {
        const unclaimed = unclaimedOnly
          ? sql`AND NOT EXISTS (
          SELECT 1 FROM ${command} sourced
          WHERE sourced.tenant_id=c.tenant_id AND sourced.conversation_id=c.conversation_id
            AND sourced.message_id=c.message_id AND sourced.request_key LIKE 'source/%'
        )`
          : sql``;
        const [row] = await rows<{
          content: string;
          messageId: string | null;
          revision: string | null;
        }>(sql`SELECT
          content,message_id AS "messageId",result_revision::text AS revision FROM ${command} c
          WHERE ${where(scope)} AND request_key=${key} ${unclaimed}`);
        if (!row) return null;
        return { ...row, revision: row.revision === null ? null : Number(row.revision) };
      },
      async saveReceipt(scope, receipt) {
        await rows(sql`INSERT INTO ${command}
          (tenant_id,conversation_id,request_key,content,message_id,result_revision)
          VALUES (${scope.tenantId},${scope.conversationId},${receipt.key},${receipt.content},
            ${receipt.messageId},${receipt.revision ?? null})`);
      },
      async save(scope, update, receipt, now) {
        const revisionCheck =
          receipt.revision == null ? sql`` : sql`AND revision=${receipt.revision - 1}`;
        const recorded = await rows(sql`WITH updated AS (
            UPDATE ${ticket} SET state=${update.state},assignee_id=${update.assigneeId},
              revision=revision+1,last_activity_at=${nowOr(now)},
              automation_paused=${update.automationPaused},
              waiting_since=CASE ${update.waiting}::text
                WHEN 'start' THEN COALESCE(waiting_since,${nowOr(now)})
                WHEN 'clear' THEN NULL ELSE waiting_since END,
              first_response_at=CASE WHEN ${update.responded}::boolean
                THEN COALESCE(first_response_at,${nowOr(now)}) ELSE first_response_at END,
              pending_review=EXISTS (SELECT 1 FROM ${draftTable} d
                WHERE d.tenant_id=${scope.tenantId} AND d.conversation_id=${scope.conversationId}
                  AND d.status='pending')
            WHERE ${where(scope)} ${revisionCheck} RETURNING tenant_id,conversation_id,revision
          )
          INSERT INTO ${command} (tenant_id,conversation_id,request_key,content,message_id,result_revision)
          SELECT tenant_id,conversation_id,${receipt.key},${receipt.content},${receipt.messageId},revision
          FROM updated RETURNING request_key`);
        if (recorded.length === 0) throw new CommandConflict("stale");
      },
    };
  }

  return {
    transaction: (work) => executor.transaction((tx) => work(bind(tx))),
    inTransaction(tx) {
      if (
        tx === executor ||
        typeof tx?.transaction === "function" ||
        typeof tx?.query !== "function"
      ) {
        throw transactionRequired();
      }
      return bind(tx);
    },
  };
}
