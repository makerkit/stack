import type { JsonObject } from "@makerkit/stack-kit";
import {
  defineMigrations,
  ident,
  isInTransaction,
  sql,
  unsafeRawSql,
  validateSchemaName,
  withSerializedSavepoint,
} from "@makerkit/stack-kit/sql";
import type {
  MigrationSet,
  SqlExecutor,
  SqlFragment,
  TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import { transactionRequired } from "./errors.ts";
import type {
  Actor,
  ChangeHistoryStore,
  ChangeHistoryStoreTransaction,
  NewChange,
  NewPrepared,
  PreparedSettlement,
  StoredChange,
  StoredHead,
  StoredPrepared,
  StoredRevision,
  StoredSnapshot,
  TargetRef,
} from "./index.ts";

/** The schema Change History uses when the consumer picks none. */
export const defaultChangeHistorySchema = "change_history";

/** Change History's migrations. Apply them with `migrate` from `@makerkit/stack-kit/sql`. */
export const migrations: MigrationSet = defineMigrations({
  namespace: "change_history",
  defaultSchema: defaultChangeHistorySchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.head (
 tenant_id text NOT NULL, kind text NOT NULL, target_id text NOT NULL,
 version bigint NOT NULL, state text NOT NULL DEFAULT 'live',
 actor_type text NOT NULL, actor_id text NOT NULL, changed_at timestamptz NOT NULL,
 CONSTRAINT head_pkey PRIMARY KEY (tenant_id,kind,target_id),
 CONSTRAINT head_version_check CHECK (version > 0),
 CONSTRAINT head_state_check CHECK (state IN ('live','erased'))
);
CREATE TABLE __SCHEMA__.revision (
 tenant_id text NOT NULL, kind text NOT NULL, target_id text NOT NULL, version bigint NOT NULL,
 operation text NOT NULL, field_values jsonb NOT NULL, removed text[] NOT NULL DEFAULT '{}',
 actor_type text NOT NULL, actor_id text NOT NULL, reason text,
 created_at timestamptz NOT NULL,
 CONSTRAINT revision_pkey PRIMARY KEY (tenant_id,kind,target_id,version),
 CONSTRAINT revision_values_check CHECK (jsonb_typeof(field_values) = 'object')
);
-- Revisions are history: only erasure and redaction may rewrite one, and they set this
-- transaction-local flag first. The flag name is fixed so every installation shares it.
CREATE FUNCTION __SCHEMA__.refuse_revision_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'change history revisions are immutable' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER revision_immutable BEFORE UPDATE ON __SCHEMA__.revision FOR EACH ROW
 WHEN (current_setting('change_history.removing', true) IS DISTINCT FROM 'on')
 EXECUTE FUNCTION __SCHEMA__.refuse_revision_update();
CREATE TABLE __SCHEMA__.change (
 tenant_id text NOT NULL, id bigint GENERATED ALWAYS AS IDENTITY,
 xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
 kind text NOT NULL, target_id text NOT NULL, version bigint NOT NULL, operation text NOT NULL,
 fields text[] NOT NULL, actor_type text NOT NULL, actor_id text NOT NULL,
 created_at timestamptz NOT NULL, prepared_id text,
 CONSTRAINT change_pkey PRIMARY KEY (tenant_id,id)
);
CREATE UNIQUE INDEX change_feed_idx ON __SCHEMA__.change (tenant_id,xid,id);
CREATE INDEX change_target_idx ON __SCHEMA__.change (tenant_id,kind,target_id);
CREATE TABLE __SCHEMA__.operation (
 tenant_id text NOT NULL, operation text NOT NULL, key text NOT NULL,
 request_hash text NOT NULL, result jsonb, kind text NOT NULL, target_id text NOT NULL,
 created_at timestamptz NOT NULL,
 CONSTRAINT operation_pkey PRIMARY KEY (tenant_id,operation,key)
);
CREATE INDEX operation_target_idx ON __SCHEMA__.operation (tenant_id,kind,target_id);
CREATE INDEX operation_created_idx ON __SCHEMA__.operation (created_at);
CREATE TABLE __SCHEMA__.prepared (
 tenant_id text NOT NULL, id text NOT NULL, key text NOT NULL, action text NOT NULL,
 targets jsonb NOT NULL, params jsonb NOT NULL, summary text, summary_hash text NOT NULL,
 request_hash text NOT NULL, status text NOT NULL DEFAULT 'pending', refusal text, result jsonb,
 created_by_type text NOT NULL, created_by_id text NOT NULL, created_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 decided_by_type text, decided_by_id text, decided_at timestamptz,
 CONSTRAINT prepared_pkey PRIMARY KEY (tenant_id,id),
 CONSTRAINT prepared_key_key UNIQUE (tenant_id,key),
 CONSTRAINT prepared_status_check CHECK (status IN ('pending','confirmed','cancelled','refused')),
 CONSTRAINT prepared_refusal_check CHECK (
   (status = 'refused') = (refusal IS NOT NULL) AND (refusal IS NULL OR refusal IN ('expired','stale'))),
 CONSTRAINT prepared_expiry_check CHECK (
   expires_at > created_at AND expires_at <= created_at + interval '30 minutes')
);
CREATE INDEX prepared_targets_idx ON __SCHEMA__.prepared USING gin (targets jsonb_path_ops);
CREATE INDEX prepared_created_idx ON __SCHEMA__.prepared (created_at);
CREATE TABLE __SCHEMA__.snapshot (
 tenant_id text NOT NULL, id text NOT NULL, label text NOT NULL,
 snap pg_snapshot NOT NULL, own_xid xid8 NOT NULL, pins jsonb NOT NULL,
 created_by_type text NOT NULL, created_by_id text NOT NULL, created_at timestamptz NOT NULL,
 CONSTRAINT snapshot_pkey PRIMARY KEY (tenant_id,id),
 CONSTRAINT snapshot_label_key UNIQUE (tenant_id,label)
);
CREATE TABLE __SCHEMA__.reader (
 tenant_id text NOT NULL, reader_id text NOT NULL, xid xid8 NOT NULL, change_id bigint NOT NULL,
 acknowledged_at timestamptz NOT NULL,
 CONSTRAINT reader_pkey PRIMARY KEY (tenant_id,reader_id)
);
`,
    },
  ],
});

export type PostgresChangeHistoryStoreOptions = {
  /** The schema the migrations were applied to. Defaults to `change_history`. */
  schema?: string;
};

const isoTime = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const at = (value: Date | null) =>
  sql`COALESCE(${value?.toISOString() ?? null}::timestamptz,clock_timestamp())`;
const json = (value: unknown) => JSON.stringify(value);

// Every parameter carries a cast, so the SQL also runs where each occurrence is bound on its
// own (Drizzle). bigint and xid8 values travel as text so no driver rounds them.
const headColumns = unsafeRawSql(
  `kind,target_id AS "targetId",version::text,state,actor_type AS "actorType",
  actor_id AS "actorId",${isoTime("changed_at")} AS "changedAt"`,
);
// Qualified, because the feed joins the snapshot table, which shares column names.
const changeColumns = unsafeRawSql(
  `c.id::text,c.xid::text,c.kind,c.target_id AS "targetId",c.version::text,c.operation,c.fields,
  c.actor_type AS "actorType",c.actor_id AS "actorId",${isoTime("c.created_at")} AS "createdAt",
  c.prepared_id AS "preparedId"`,
);
const revisionColumns = unsafeRawSql(
  `version::text,operation,field_values AS "values",removed,actor_type AS "actorType",
  actor_id AS "actorId",reason,${isoTime("created_at")} AS "createdAt"`,
);
/** Prepared columns; `expired` compares with the injected clock, else the database clock. */
const preparedColumns = (now: Date | null) => sql`id,key,action,targets,params,summary,
  summary_hash AS "summaryHash",request_hash AS "requestHash",status,refusal,result,
  created_by_type AS "createdByType",created_by_id AS "createdById",
  ${unsafeRawSql(isoTime("created_at"))} AS "createdAt",
  ${unsafeRawSql(isoTime("expires_at"))} AS "expiresAt",
  (expires_at <= COALESCE(${now?.toISOString() ?? null}::timestamptz,clock_timestamp())) AS expired,
  decided_by_type AS "decidedByType",decided_by_id AS "decidedById",
  ${unsafeRawSql(isoTime("decided_at"))} AS "decidedAt"`;

type HeadRow = {
  kind: string;
  targetId: string;
  version: string;
  state: "live" | "erased";
  actorType: string;
  actorId: string;
  changedAt: string;
};
type ChangeRow = {
  id: string;
  xid: string;
  kind: string;
  targetId: string;
  version: string;
  operation: string;
  fields: string[];
  actorType: string;
  actorId: string;
  createdAt: string;
  preparedId: string | null;
};
type RevisionRow = Omit<StoredRevision, "version" | "actor"> & {
  version: string;
  actorType: string;
  actorId: string;
};
type PreparedRow = Omit<StoredPrepared, "createdBy" | "decidedBy"> & {
  createdByType: string;
  createdById: string;
  decidedByType: string | null;
  decidedById: string | null;
};

const actorOf = (type: string, id: string): Actor => ({ type, id });
const toHead = (row: HeadRow): StoredHead => ({
  kind: row.kind,
  id: row.targetId,
  version: Number(row.version),
  state: row.state,
  changedBy: actorOf(row.actorType, row.actorId),
  changedAt: row.changedAt,
});
const toChange = (row: ChangeRow): StoredChange => ({
  kind: row.kind,
  id: row.targetId,
  version: Number(row.version),
  operation: row.operation,
  fields: row.fields,
  actor: actorOf(row.actorType, row.actorId),
  createdAt: row.createdAt,
  preparedId: row.preparedId,
  position: { xid: row.xid, id: row.id },
});
const toRevision = (row: RevisionRow): StoredRevision => ({
  version: Number(row.version),
  operation: row.operation,
  values: row.values,
  removed: row.removed,
  actor: actorOf(row.actorType, row.actorId),
  reason: row.reason,
  createdAt: row.createdAt,
});
function toPrepared(row: PreparedRow): StoredPrepared {
  const { createdByType, createdById, decidedByType, decidedById, ...rest } = row;
  return {
    ...rest,
    createdBy: actorOf(createdByType, createdById),
    decidedBy:
      decidedByType === null || decidedById === null ? null : actorOf(decidedByType, decidedById),
  };
}

const targetJson = (targets: readonly TargetRef[]) =>
  json(targets.map((target) => ({ kind: target.kind, id: target.id })));

/**
 * Stores change history in PostgreSQL through any `SqlExecutor`. The executor must provide
 * `transaction`. Writes require READ COMMITTED.
 */
export function postgresChangeHistoryStore(
  executor: TransactionalSqlExecutor,
  options: PostgresChangeHistoryStoreOptions = {},
): ChangeHistoryStore {
  const schema = validateSchemaName(options.schema, defaultChangeHistorySchema);
  const table = {
    head: ident(schema, "head"),
    revision: ident(schema, "revision"),
    change: ident(schema, "change"),
    operation: ident(schema, "operation"),
    prepared: ident(schema, "prepared"),
    snapshot: ident(schema, "snapshot"),
    reader: ident(schema, "reader"),
  };

  function bind(tx: SqlExecutor, checked = false): ChangeHistoryStoreTransaction {
    let verified = checked;
    async function rows<Row>(query: SqlFragment): Promise<Row[]> {
      // Stack transaction executors supply savepoints. A query-only wrapper may
      // instead point to a pool, which would commit outside the host transaction.
      if (!verified) {
        if (!tx.savepoint && !(await isInTransaction(tx))) throw transactionRequired();
        verified = true;
      }
      return (await tx.query<Row>(query.text, query.values)).rows;
    }
    const targetIs = (tenantId: string, target: TargetRef) =>
      sql`tenant_id=${tenantId}::text AND kind=${target.kind}::text AND target_id=${target.id}::text`;

    async function selectHead(tenantId: string, target: TargetRef, lock: boolean) {
      const [row] = await rows<HeadRow>(sql`SELECT ${headColumns} FROM ${table.head}
        WHERE ${targetIs(tenantId, target)}${lock ? sql` FOR UPDATE` : sql``}`);
      return row ? toHead(row) : null;
    }

    async function withRemoval(work: () => Promise<void>): Promise<void> {
      // Transaction-local, and reverted with the savepoint if `work` fails, so it is reset
      // only on success: a reset after a failed statement would mask that statement's error.
      await rows(sql`SELECT set_config('change_history.removing','on',true)`);
      await work();
      await rows(sql`SELECT set_config('change_history.removing','off',true)`);
    }

    const store: ChangeHistoryStoreTransaction = {
      executor: tx,
      async savepoint(work) {
        await rows(sql`SELECT 1`);
        const run = (inner: SqlExecutor) => work(bind(inner, true));
        // A plain savepoint leaves the outer executor usable inside the callback, so a
        // host callback that writes through its own `tx` does not wait on itself.
        return tx.savepoint ? tx.savepoint(run) : withSerializedSavepoint(tx, run);
      },
      async claimOperation(claim) {
        // A concurrent claim of the same key waits here on the primary key until the other
        // transaction ends, then either inserts (it rolled back) or finds its row.
        const inserted = await rows(sql`INSERT INTO ${table.operation}
            (tenant_id,operation,key,request_hash,kind,target_id,created_at)
          VALUES (${claim.tenantId}::text,${claim.operation}::text,${claim.key}::text,
            ${claim.requestHash}::text,${claim.target.kind}::text,${claim.target.id}::text,
            ${at(claim.at)})
          ON CONFLICT (tenant_id,operation,key) DO NOTHING RETURNING 1`);
        if (inserted.length > 0) return { status: "claimed" };
        const [existing] = await rows<{ requestHash: string; result: JsonObject | null }>(sql`
          SELECT request_hash AS "requestHash",result FROM ${table.operation}
          WHERE tenant_id=${claim.tenantId}::text AND operation=${claim.operation}::text
            AND key=${claim.key}::text`);
        // The row was purged between the two statements: claim it again.
        if (!existing) return store.claimOperation(claim);
        return { status: "existing", requestHash: existing.requestHash, result: existing.result };
      },
      async completeOperation(tenantId, operation, key, result) {
        await rows(sql`UPDATE ${table.operation} SET result=${json(result)}::jsonb
          WHERE tenant_id=${tenantId}::text AND operation=${operation}::text AND key=${key}::text`);
      },
      head: (tenantId, target) => selectHead(tenantId, target, false),
      async heads(tenantId, targets, lock = false) {
        if (targets.length === 0) return [];
        // Locks in (kind, id) order so two confirmations over the same targets cannot deadlock.
        const found = await rows<HeadRow>(sql`SELECT ${headColumns} FROM ${table.head}
          WHERE tenant_id=${tenantId}::text AND (kind,target_id) IN (
            SELECT t->>'kind',t->>'id' FROM jsonb_array_elements(${targetJson(targets)}::jsonb) t)
          ORDER BY kind,target_id${lock ? sql` FOR UPDATE` : sql``}`);
        return found.map(toHead);
      },
      async advanceHead(tenantId, target, expectedVersion, actor, time, state = "live") {
        if (expectedVersion === 0) {
          // Two concurrent creations: the loser finds the winner's head and reports stale.
          const [created] = await rows<HeadRow>(sql`INSERT INTO ${table.head}
              (tenant_id,kind,target_id,version,state,actor_type,actor_id,changed_at)
            VALUES (${tenantId}::text,${target.kind}::text,${target.id}::text,1,${state}::text,
              ${actor.type}::text,${actor.id}::text,${at(time)})
            ON CONFLICT (tenant_id,kind,target_id) DO NOTHING RETURNING ${headColumns}`);
          return created ? toHead(created) : null;
        }
        const [updated] = await rows<HeadRow>(sql`UPDATE ${table.head}
          SET version=version+1,state=${state}::text,actor_type=${actor.type}::text,
            actor_id=${actor.id}::text,changed_at=${at(time)}
          WHERE ${targetIs(tenantId, target)} AND version=${expectedVersion}::bigint
            AND state='live'
          RETURNING ${headColumns}`);
        return updated ? toHead(updated) : null;
      },
      async adoptHead(tenantId, target, version, actor, time) {
        const created = await rows(sql`INSERT INTO ${table.head}
            (tenant_id,kind,target_id,version,actor_type,actor_id,changed_at)
          VALUES (${tenantId}::text,${target.kind}::text,${target.id}::text,${version}::bigint,
            ${actor.type}::text,${actor.id}::text,${at(time)})
          ON CONFLICT (tenant_id,kind,target_id) DO NOTHING RETURNING 1`);
        return created.length > 0;
      },
      async appendChange(change: NewChange) {
        const [row] = await rows<ChangeRow>(sql`
          WITH revision AS (
            INSERT INTO ${table.revision}
              (tenant_id,kind,target_id,version,operation,field_values,actor_type,actor_id,
               reason,created_at)
            VALUES (${change.tenantId}::text,${change.target.kind}::text,${change.target.id}::text,
              ${change.version}::bigint,${change.operation}::text,${json(change.values)}::jsonb,
              ${change.actor.type}::text,${change.actor.id}::text,${change.reason}::text,
              ${change.createdAt}::timestamptz)
          )
          INSERT INTO ${table.change} AS c
            (tenant_id,kind,target_id,version,operation,fields,actor_type,actor_id,created_at,
             prepared_id)
          VALUES (${change.tenantId}::text,${change.target.kind}::text,${change.target.id}::text,
            ${change.version}::bigint,${change.operation}::text,${Object.keys(change.values)}::text[],
            ${change.actor.type}::text,${change.actor.id}::text,${change.createdAt}::timestamptz,
            ${change.preparedId}::text)
          RETURNING ${changeColumns}`);
        return toChange(row!);
      },
      async history(tenantId, target, beforeVersion, limit) {
        const found = await rows<RevisionRow>(sql`SELECT ${revisionColumns} FROM ${table.revision}
          WHERE ${targetIs(tenantId, target)}
            AND (${beforeVersion}::bigint IS NULL OR ${table.revision}.version < ${beforeVersion}::bigint)
          ORDER BY ${table.revision}.version DESC LIMIT ${limit}::int`);
        return found.map(toRevision);
      },
      async removeValues(tenantId, target, fields, clearReasons) {
        await withRemoval(async () => {
          // Keeps each field's key with a null value, so history still shows it changed.
          await rows(sql`UPDATE ${table.revision} r SET
              field_values=(SELECT jsonb_object_agg(e.key,
                  CASE WHEN e.key = ANY(${fields}::text[]) THEN 'null'::jsonb ELSE e.value END)
                FROM jsonb_each(r.field_values) e),
              removed=ARRAY(SELECT DISTINCT f FROM unnest(r.removed ||
                ARRAY(SELECT k FROM jsonb_object_keys(r.field_values) k
                  WHERE k = ANY(${fields}::text[]))) f ORDER BY f),
              reason=CASE WHEN ${clearReasons}::boolean THEN NULL ELSE r.reason END
            WHERE r.tenant_id=${tenantId}::text AND r.kind=${target.kind}::text
              AND r.target_id=${target.id}::text
              AND (r.field_values ?| ${fields}::text[] OR ${clearReasons}::boolean)`);
        });
      },
      async forgetOperations(tenantId, target) {
        await rows(sql`DELETE FROM ${table.operation} WHERE ${targetIs(tenantId, target)}`);
      },
      async clearSummaries(tenantId, target) {
        const pinned = json([{ kind: target.kind, id: target.id }]);
        await rows(sql`UPDATE ${table.prepared} SET summary=NULL
          WHERE tenant_id=${tenantId}::text AND summary IS NOT NULL AND (
            targets @> ${pinned}::jsonb OR id IN (
              SELECT prepared_id FROM ${table.change}
              WHERE ${targetIs(tenantId, target)} AND prepared_id IS NOT NULL))`);
      },
      async watermark() {
        const [row] = await rows<{ xmin: string }>(
          sql`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`,
        );
        return row!.xmin;
      },
      async feed(tenantId, query) {
        const kinds = query.kinds ?? null;
        const snapshot = query.snapshotId;
        // Only transactions below the watermark have all ended, so a row below it can never
        // appear later. Order by (xid, id) so a cursor never passes a row still to commit.
        const found = await rows<ChangeRow>(sql`SELECT ${changeColumns} FROM ${table.change} c
          ${snapshot === null ? sql`` : sql`JOIN ${table.snapshot} s ON s.tenant_id=c.tenant_id AND s.id=${snapshot}::text`}
          WHERE c.tenant_id=${tenantId}::text
            AND (c.xid,c.id) > (${query.after.xid}::xid8,${query.after.id}::bigint)
            AND c.xid < ${query.watermark}::xid8
            AND (${kinds}::text[] IS NULL OR c.kind = ANY(${kinds}::text[]))
            ${
              snapshot === null
                ? sql``
                : sql`AND c.xid >= pg_snapshot_xmin(s.snap) AND c.xid <> s.own_xid
                  AND NOT pg_visible_in_snapshot(c.xid,s.snap)`
            }
          ORDER BY c.xid,c.id LIMIT ${query.limit}::int`);
        return found.map(toChange);
      },
      async heldSince(tenantId, watermark) {
        const [row] = await rows<{
          at: string | null;
        }>(sql`SELECT ${unsafeRawSql(isoTime("min(created_at)"))} AS at
          FROM ${table.change} WHERE tenant_id=${tenantId}::text AND xid >= ${watermark}::xid8`);
        return row?.at ?? null;
      },
      async captureSnapshot() {
        // Assigns this transaction's xid, so the snapshot can leave out its own writes.
        const [row] = await rows<{ snap: string; xid: string }>(sql`
          SELECT pg_current_snapshot()::text AS snap,pg_current_xact_id()::text AS xid`);
        return row!;
      },
      async saveSnapshot(input) {
        const [row] = await rows<{ id: string }>(sql`INSERT INTO ${table.snapshot}
            (tenant_id,id,label,snap,own_xid,pins,created_by_type,created_by_id,created_at)
          VALUES (${input.tenantId}::text,${input.id}::text,${input.label}::text,
            ${input.snap}::pg_snapshot,${input.xid}::xid8,${json(input.pins)}::jsonb,
            ${input.actor.type}::text,${input.actor.id}::text,${at(input.at)})
          ON CONFLICT (tenant_id,label) DO NOTHING RETURNING id`);
        return row !== undefined;
      },
      async snapshot(tenantId, id) {
        const [row] = await rows<Omit<StoredSnapshot, "createdBy"> & { t: string; a: string }>(sql`
          SELECT id,label,pins,created_by_type AS t,created_by_id AS a,
            ${unsafeRawSql(isoTime("created_at"))} AS "createdAt"
          FROM ${table.snapshot} WHERE tenant_id=${tenantId}::text AND id=${id}::text`);
        if (!row) return null;
        const { t, a, ...rest } = row;
        return { ...rest, createdBy: actorOf(t, a) };
      },
      async prepared(tenantId, id, now, lock = false) {
        const [row] = await rows<PreparedRow>(sql`SELECT ${preparedColumns(now)}
          FROM ${table.prepared} WHERE tenant_id=${tenantId}::text AND id=${id}::text
          ${lock ? sql`FOR UPDATE` : sql``}`);
        return row ? toPrepared(row) : null;
      },
      async preparedByKey(tenantId, key, now) {
        const [row] = await rows<PreparedRow>(sql`SELECT ${preparedColumns(now)}
          FROM ${table.prepared} WHERE tenant_id=${tenantId}::text AND key=${key}::text`);
        return row ? toPrepared(row) : null;
      },
      async insertPrepared(input: NewPrepared) {
        // created_at and expires_at come from one clock reading, so the 30-minute
        // constraint holds under an injected clock too.
        const [row] = await rows<{ id: string }>(sql`
          WITH t AS (SELECT ${at(input.at)} AS now)
          INSERT INTO ${table.prepared}
            (tenant_id,id,key,action,targets,params,summary,summary_hash,request_hash,
             created_by_type,created_by_id,created_at,expires_at)
          SELECT ${input.tenantId}::text,${input.id}::text,${input.key}::text,${input.action}::text,
            ${json(input.targets)}::jsonb,${json(input.params)}::jsonb,${input.summary}::text,
            ${input.summaryHash}::text,${input.requestHash}::text,${input.actor.type}::text,
            ${input.actor.id}::text,t.now,t.now + ${input.ttlMs}::int * interval '1 millisecond'
          FROM t
          ON CONFLICT (tenant_id,key) DO NOTHING RETURNING id`);
        return row !== undefined;
      },
      async settlePrepared(tenantId, id, settlement: PreparedSettlement) {
        await rows(sql`UPDATE ${table.prepared}
          SET status=${settlement.status}::text,refusal=${settlement.refusal}::text,
            result=${settlement.result === null ? null : json(settlement.result)}::jsonb,
            decided_by_type=${settlement.actor.type}::text,decided_by_id=${settlement.actor.id}::text,
            decided_at=${at(settlement.at)}
          WHERE tenant_id=${tenantId}::text AND id=${id}::text AND status='pending'`);
      },
      async readerPosition(tenantId, readerId) {
        const [row] = await rows<{ xid: string; id: string }>(sql`
          SELECT xid::text,change_id::text AS id FROM ${table.reader}
          WHERE tenant_id=${tenantId}::text AND reader_id=${readerId}::text`);
        return row ?? null;
      },
      async setReaderPosition(tenantId, readerId, position, time) {
        await rows(sql`INSERT INTO ${table.reader} (tenant_id,reader_id,xid,change_id,acknowledged_at)
          VALUES (${tenantId}::text,${readerId}::text,${position.xid}::xid8,${position.id}::bigint,
            ${at(time)})
          ON CONFLICT (tenant_id,reader_id) DO UPDATE
          SET xid=EXCLUDED.xid,change_id=EXCLUDED.change_id,acknowledged_at=EXCLUDED.acknowledged_at`);
      },
    };
    return store;
  }

  async function deleteBatch(
    tx: SqlExecutor,
    target: SqlFragment,
    where: SqlFragment,
    limit: number,
  ): Promise<number> {
    const query = sql`WITH gone AS (DELETE FROM ${target} WHERE ctid IN (
        SELECT ctid FROM ${target} WHERE ${where} LIMIT ${limit}::int) RETURNING 1)
      SELECT count(*)::text AS n FROM gone`;
    const { rows } = await tx.query<{ n: string }>(query.text, query.values);
    return Number(rows[0]?.n ?? 0);
  }

  return {
    transaction: (work) => executor.transaction((tx) => work(bind(tx, true))),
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
    async sweep({ olderThan, limit }) {
      return executor.transaction(async (tx) => {
        const cutoff = sql`${olderThan.toISOString()}::timestamptz`;
        const operations = await deleteBatch(
          tx,
          table.operation,
          sql`created_at < ${cutoff}`,
          limit,
        );
        // Pending actions are kept until they expire, so a confirmation link still answers.
        const prepared = await deleteBatch(
          tx,
          table.prepared,
          sql`created_at < ${cutoff} AND (status <> 'pending' OR expires_at < ${cutoff})`,
          limit,
        );
        return operations + prepared;
      });
    },
    async eraseTenant(tenantId, limit) {
      return executor.transaction(async (tx) => {
        let full = false;
        for (const name of [
          "operation",
          "prepared",
          "snapshot",
          "reader",
          "change",
          "revision",
          "head",
        ] as const) {
          const removed = await deleteBatch(
            tx,
            table[name],
            sql`tenant_id=${tenantId}::text`,
            limit,
          );
          if (removed === limit) full = true;
        }
        return full ? "retry" : "done";
      });
    },
  };
}
