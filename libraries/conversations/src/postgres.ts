import type { JsonObject } from "@makerkit/stack-kit";
import {
  defineMigrations,
  ident,
  isInTransaction,
  sql,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import { transactionRequired } from "./errors.ts";
import type {
  MigrationSet,
  SqlExecutor,
  SqlFragment,
  TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import type {
  ConversationScope,
  ConversationsStore,
  ConversationsStoreTransaction,
  Message,
  Resource,
} from "./index.ts";

/** The schema Conversations uses when the consumer picks none. */
export const defaultConversationsSchema = "conversations";

/** Conversations' migrations. Apply them with `migrate` from `@makerkit/stack-kit/sql`. */
export const migrations: MigrationSet = defineMigrations({
  namespace: "conversations",
  defaultSchema: defaultConversationsSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.conversation (
 tenant_id text NOT NULL, id text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL,
 revision bigint NOT NULL DEFAULT 0,
 CONSTRAINT conversation_pkey PRIMARY KEY (tenant_id,id)
);
CREATE INDEX conversation_resource ON __SCHEMA__.conversation (tenant_id,resource_type,resource_id);
CREATE TABLE __SCHEMA__.message (
 tenant_id text NOT NULL, conversation_id text NOT NULL, id text NOT NULL, ordinal bigint NOT NULL,
 request_key text NOT NULL, author_id text NOT NULL, body text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 visibility text NOT NULL, reply_to text,
 CONSTRAINT message_visibility_check CHECK (visibility IN ('shared','staff')),
 CONSTRAINT message_pkey PRIMARY KEY (tenant_id,conversation_id,id),
 CONSTRAINT message_ordinal_key UNIQUE (tenant_id,conversation_id,ordinal),
 CONSTRAINT message_request_key_key UNIQUE (tenant_id,conversation_id,request_key),
 CONSTRAINT message_conversation_fkey FOREIGN KEY (tenant_id,conversation_id)
   REFERENCES __SCHEMA__.conversation (tenant_id,id) ON DELETE CASCADE,
 CONSTRAINT message_reply_to_fkey FOREIGN KEY (tenant_id,conversation_id,reply_to)
   REFERENCES __SCHEMA__.message (tenant_id,conversation_id,id)
);
CREATE INDEX message_shared ON __SCHEMA__.message (tenant_id,conversation_id,ordinal)
 WHERE visibility='shared';
CREATE INDEX message_reply ON __SCHEMA__.message (tenant_id,conversation_id,reply_to)
 WHERE reply_to IS NOT NULL;
`,
    },
  ],
});

/** Optional staff metadata. Apply after `migrations` in the same schema. */
export const messageMetadataMigrations: MigrationSet = defineMigrations({
  namespace: "conversations_message_metadata",
  defaultSchema: defaultConversationsSchema,
  migrations: [
    {
      version: 1,
      name: "0001_message_metadata",
      sql: `
ALTER TABLE __SCHEMA__.message
 ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb
 CONSTRAINT message_metadata_object CHECK (jsonb_typeof(metadata) = 'object');
`,
    },
  ],
});

export type PostgresConversationsStoreOptions = {
  /** Enable staff reads and patches after applying `messageMetadataMigrations`. */
  messageMetadata?: boolean;
  /** The schema the migrations were applied to. Defaults to `conversations`. */
  schema?: string;
};

const lockClauses = { shared: sql` FOR SHARE`, exclusive: sql` FOR UPDATE` };

/** Selects a message row as a `Message`, with a UTC ISO timestamp. */
const messageColumns = sql`id,author_id AS "authorId",body,visibility,reply_to AS "replyTo",
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"`;

/**
 * Stores conversations in PostgreSQL through any `SqlExecutor`. The executor must provide
 * `transaction`; operations that lock and then authorize require READ COMMITTED.
 */
export function postgresConversationsStore(
  executor: TransactionalSqlExecutor,
  options: PostgresConversationsStoreOptions = {},
): ConversationsStore {
  const schema = validateSchemaName(options.schema, defaultConversationsSchema);
  const conversation = ident(schema, "conversation");
  const message = ident(schema, "message");

  const metadataEnabled = options.messageMetadata === true;
  const columnsFor = (staff: boolean) =>
    staff && metadataEnabled ? sql`${messageColumns},metadata` : messageColumns;

  function bind(tx: SqlExecutor): ConversationsStoreTransaction {
    async function rows<Row>(query: SqlFragment): Promise<Row[]> {
      if (!tx.savepoint && !(await isInTransaction(tx))) throw transactionRequired();
      return (await tx.query<Row>(query.text, query.values)).rows;
    }
    const messageWhere = (scope: ConversationScope) =>
      sql`tenant_id=${scope.tenantId} AND conversation_id=${scope.conversationId}`;
    const conversationWhere = (scope: ConversationScope) =>
      sql`tenant_id=${scope.tenantId} AND id=${scope.conversationId}`;

    async function revision(scope: ConversationScope, lock?: "shared" | "exclusive") {
      const [row] = await rows<{ revision: string }>(sql`SELECT revision::text
        FROM ${conversation} WHERE ${conversationWhere(scope)}${lock ? lockClauses[lock] : sql``}`);
      return row ? Number(row.revision) : null;
    }

    async function patchMessageMetadata(scope: ConversationScope, id: string, patch: JsonObject) {
      const updated = await rows(sql`UPDATE ${message}
        SET metadata=metadata || ${JSON.stringify(patch)}::jsonb
        WHERE ${messageWhere(scope)} AND id=${id} RETURNING id`);
      return updated.length === 1;
    }

    return {
      executor: tx,
      ...(metadataEnabled && { patchMessageMetadata }),
      async create(scope, resource) {
        const inserted = await rows(sql`INSERT INTO ${conversation}
          (tenant_id,id,resource_type,resource_id)
          VALUES (${scope.tenantId},${scope.conversationId},${resource.type},${resource.id})
          ON CONFLICT DO NOTHING RETURNING id`);
        if (inserted.length > 0) return { status: "created" };

        // The ID is taken: a retry for the same resource is a duplicate, anything else conflicts.
        const matches =
          await rows(sql`SELECT 1 FROM ${conversation} WHERE ${conversationWhere(scope)}
          AND resource_type=${resource.type} AND resource_id=${resource.id}`);
        return { status: matches.length ? "duplicate" : "key_conflict" };
      },
      revision,
      async resource(scope) {
        const [resource] = await rows<Resource>(sql`SELECT resource_type AS type,resource_id AS id
          FROM ${conversation} WHERE ${conversationWhere(scope)}`);
        return resource ?? null;
      },
      recent(scope, { before, limit, throughRevision }) {
        // A cursor that is missing or not shared yields no rows, because the comparison is NULL.
        const beforeCursor =
          before === null
            ? sql``
            : sql`AND ordinal < (SELECT ordinal FROM ${message}
                WHERE ${messageWhere(scope)} AND id=${before} AND visibility='shared')`;
        return rows<Message>(sql`SELECT ${messageColumns} FROM ${message}
          WHERE ${messageWhere(scope)} AND visibility='shared' AND ordinal <= ${throughRevision} ${beforeCursor}
          ORDER BY ordinal DESC LIMIT ${limit}`);
      },
      async append(input) {
        const current = await revision(input, "exclusive");
        if (current === null) return { status: "not_found" };

        // A reused request key is a retry only if every message field matches.
        const replyTo = input.replyTo ?? null;
        const [prior] = await rows<{ id: string | null }>(sql`SELECT
          CASE WHEN author_id=${input.actorId} AND body=${input.body} AND visibility=${input.visibility}
            AND reply_to IS NOT DISTINCT FROM ${replyTo}::text THEN id END AS id
          FROM ${message} WHERE ${messageWhere(input)} AND request_key=${input.key}`);
        if (prior) {
          return prior.id !== null
            ? { status: "duplicate", messageId: prior.id }
            : { status: "key_conflict" };
        }

        if (input.expectedRevision !== undefined && current !== input.expectedRevision) {
          return { status: "stale" };
        }

        // A shared message may only reply to a shared parent; staff notes may reply to anything.
        if (replyTo !== null) {
          const [parent] = await rows(sql`SELECT id FROM ${message}
            WHERE ${messageWhere(input)} AND id=${replyTo}
            AND (visibility='shared' OR ${input.visibility}='staff')`);
          if (!parent) return { status: "invalid_parent" };
        }

        // The bumped revision becomes the message ordinal, so revision and order advance together.
        const id = crypto.randomUUID();
        await rows(sql`WITH bumped AS (
            UPDATE ${conversation} SET revision=revision+1 WHERE ${conversationWhere(input)}
            RETURNING revision
          )
          INSERT INTO ${message}
            (tenant_id,conversation_id,id,ordinal,request_key,author_id,body,visibility,reply_to,created_at)
          SELECT ${input.tenantId},${input.conversationId},${id},revision,${input.key},
            ${input.actorId},${input.body},${input.visibility},${replyTo},
            COALESCE(${input.createdAt?.toISOString() ?? null}::timestamptz,clock_timestamp())
          FROM bumped`);
        return { status: "appended", messageId: id };
      },
      async message(scope, id, staff) {
        const [row] = await rows<Message>(sql`SELECT ${columnsFor(staff)} FROM ${message}
          WHERE ${messageWhere(scope)} AND id=${id} AND (${staff}::boolean OR visibility='shared')`);
        return row ?? null;
      },
      page(scope, { staff, after, limit }) {
        // Readers without staff access see shared messages only, and may only page from a shared cursor.
        const visibility = staff ? sql`` : sql` AND visibility='shared'`;
        const afterCursor =
          after === null
            ? sql``
            : sql`AND ordinal > (SELECT ordinal FROM ${message}
                WHERE ${messageWhere(scope)} AND id=${after}${visibility})`;
        return rows<Message>(sql`SELECT ${columnsFor(staff)} FROM ${message}
          WHERE ${messageWhere(scope)}${visibility} ${afterCursor} ORDER BY ordinal LIMIT ${limit}`);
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
