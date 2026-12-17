import { defineMigrations, ident, sql, validateSchemaName } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { FilesError } from "./index.ts";
import type { FileRecord, FilesStore } from "./index.ts";

/** The schema used when none is given. */
export const defaultSchema = "files";

/**
 * The library's migrations. Apply them with `migrate({ executor, migrations, schema? })` from
 * `@makerkit/stack-kit/sql`.
 */
export const migrations = defineMigrations({
  namespace: "files",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.file (
  tenant_id text NOT NULL,
  id text NOT NULL,
  actor_id text NOT NULL,
  request_key text NOT NULL,
  revision integer NOT NULL CONSTRAINT file_revision_check CHECK (revision >= 0),
  state text NOT NULL CONSTRAINT file_state_check CHECK (state IN (
    'starting','uploading','completing','uploaded','verifying','ready','claimed','deleting','deleted'
  )),
  expires_at bigint NOT NULL,
  verify_after bigint,
  record jsonb NOT NULL CONSTRAINT file_record_check CHECK (record @> jsonb_build_object(
    'id', id, 'scope', jsonb_build_object('tenantId', tenant_id, 'actorId', actor_id),
    'requestKey', request_key, 'revision', revision, 'state', state, 'expiresAt', expires_at
  )),
  CONSTRAINT file_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT file_request_key_key UNIQUE (tenant_id, actor_id, request_key)
);
CREATE INDEX file_expiry_idx ON __SCHEMA__.file (expires_at, tenant_id, id)
  WHERE state NOT IN ('claimed', 'deleted');
CREATE INDEX file_tombstones_idx ON __SCHEMA__.file (expires_at, tenant_id, id)
  WHERE state = 'deleted';
CREATE INDEX file_verify_idx ON __SCHEMA__.file (verify_after, tenant_id, id)
  WHERE state IN ('uploaded', 'verifying');
`,
    },
  ],
});

/** Options for {@link postgresFilesStore}. */
export interface PostgresFilesStoreOptions {
  /** Defaults to `files`. Must match the schema the migrations ran in. */
  schema?: string;
}

type StoredRecord = { record: FileRecord };

/** Fills fields that records written before verification moved to the worker lack. */
function normalize(record: FileRecord): FileRecord {
  return {
    ...record,
    uploaded: record.uploaded ?? null,
    verifyAfter: record.verifyAfter ?? null,
    attempts: record.attempts ?? 0,
    rejection: record.rejection ?? null,
  };
}

/**
 * The PostgreSQL store of `createFiles`. Records live whole in a `jsonb` column next to the
 * columns that queries filter on; every write compares the stored revision.
 */
export function postgresFilesStore(
  executor: SqlExecutor,
  options: PostgresFilesStoreOptions = {},
): FilesStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  return bind(executor, false, ident(schema, "file"));
}

function bind(executor: SqlExecutor, bound: boolean, table: SqlFragment): FilesStore {
  async function rows<Row>(query: SqlFragment) {
    return (await executor.query<Row>(query.text, query.values)).rows;
  }

  async function one(query: SqlFragment) {
    const [row] = await rows<StoredRecord>(query);
    return row ? normalize(row.record) : null;
  }

  function byRequest(tenantId: string, actorId: string, requestKey: string) {
    return one(sql`
      SELECT record FROM ${table}
      WHERE tenant_id = ${tenantId} AND actor_id = ${actorId} AND request_key = ${requestKey}
    `);
  }

  return {
    bound,
    executor,

    inTransaction(tx) {
      if (typeof tx.transaction === "function" || (!bound && tx === executor)) {
        throw new FilesError(
          "TRANSACTION_REQUIRED",
          "Pass the executor from the host transaction callback.",
        );
      }
      return bind(tx, true, table);
    },

    byRequest,

    async reserve(file) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const inserted = await one(sql`
          INSERT INTO ${table}
            (tenant_id, actor_id, request_key, id, revision, state, expires_at, verify_after, record)
          VALUES (${file.scope.tenantId}, ${file.scope.actorId}, ${file.requestKey}, ${file.id},
            ${file.revision}, ${file.state}, ${file.expiresAt}, ${file.verifyAfter},
            ${JSON.stringify(file)}::text::jsonb)
          ON CONFLICT (tenant_id, actor_id, request_key) DO NOTHING
          RETURNING record
        `);
        if (inserted) return inserted;
        const existing = await byRequest(file.scope.tenantId, file.scope.actorId, file.requestKey);
        if (existing) return existing;
        // A tombstone may be pruned between the unique check and the read.
      }
      throw new FilesError("CONFLICT", "The request key is contended.", { retryable: true });
    },

    find(tenantId, id) {
      return one(sql`SELECT record FROM ${table} WHERE tenant_id = ${tenantId} AND id = ${id}`);
    },

    async replace(previous, next) {
      const updated = await rows<{ id: string }>(sql`
        UPDATE ${table}
        SET revision = ${next.revision}, state = ${next.state}, expires_at = ${next.expiresAt},
            verify_after = ${next.verifyAfter}, record = ${JSON.stringify(next)}::text::jsonb
        WHERE tenant_id = ${previous.scope.tenantId} AND id = ${previous.id}
          AND revision = ${previous.revision}
        RETURNING id
      `);
      return updated.length === 1;
    },

    async pruneDeleted(now, limit) {
      await rows(sql`
        DELETE FROM ${table} AS file
        USING (
          SELECT tenant_id, id FROM ${table}
          WHERE state = 'deleted' AND expires_at <= ${now}
          ORDER BY expires_at, tenant_id, id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        ) AS expired
        WHERE file.tenant_id = expired.tenant_id AND file.id = expired.id
      `);
    },

    reserveExpired(now, leaseUntil) {
      // Earlier workers could set verify_after beyond expires_at on a live lease.
      return one(sql`
        WITH due AS (
          SELECT tenant_id, id FROM ${table}
          WHERE state NOT IN ('claimed', 'deleted') AND expires_at <= ${now}
            AND (state <> 'verifying' OR verify_after IS NULL OR verify_after <= ${now})
          ORDER BY expires_at, tenant_id, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE ${table} AS file
        SET state = 'deleting', revision = file.revision + 1, expires_at = ${leaseUntil}::bigint,
            verify_after = NULL,
            record = file.record || jsonb_build_object(
              'state', 'deleting', 'revision', file.revision + 1,
              'expiresAt', ${leaseUntil}::bigint, 'verifyAfter', NULL
            )
        FROM due
        WHERE file.tenant_id = due.tenant_id AND file.id = due.id
        RETURNING file.record
      `);
    },

    reserveUploaded(now, leaseUntil) {
      // Leave one lease interval for another worker to pick up a stalled verification.
      // Equal deadlines would make verify_after <= now < expires_at impossible.
      const cleanupAfter = leaseUntil + (leaseUntil - now);
      return one(sql`
        WITH due AS (
          SELECT tenant_id, id FROM ${table}
          WHERE state IN ('uploaded', 'verifying') AND verify_after <= ${now}
            AND expires_at > ${now}
          ORDER BY verify_after, tenant_id, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE ${table} AS file
        SET state = 'verifying', revision = file.revision + 1,
            expires_at = greatest(file.expires_at, ${cleanupAfter}::bigint),
            verify_after = ${leaseUntil}::bigint,
            record = file.record || jsonb_build_object(
              'state', 'verifying', 'revision', file.revision + 1,
              'expiresAt', greatest(file.expires_at, ${cleanupAfter}::bigint),
              'verifyAfter', ${leaseUntil}::bigint,
              'attempts', coalesce((file.record->>'attempts')::integer, 0) + 1
            )
        FROM due
        WHERE file.tenant_id = due.tenant_id AND file.id = due.id
        RETURNING file.record
      `);
    },
  };
}
