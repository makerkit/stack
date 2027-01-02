import { assertId } from "@makerkit/stack-kit";
import {
  defineMigrations,
  ident,
  sql,
  validateSchemaName,
  assertReadCommitted,
  withSerializedSavepoint,
  runOnSession,
  type SqlExecutor,
  type TransactionalSqlExecutor,
  type SqlFragment,
} from "@makerkit/stack-kit/sql";
import {
  updateMembership,
  refuse,
  type Candidate,
  type Change,
  type Membership,
  type Segment,
} from "./evaluate.ts";

export const migrations = defineMigrations({
  namespace: "segments",
  defaultSchema: "segments",
  migrations: [
    {
      version: 1,
      name: "0001_membership",
      sql: `
CREATE TABLE __SCHEMA__.membership (
 tenant_id text COLLATE "C" NOT NULL,
 segment_id text COLLATE "C" NOT NULL,
 revision bigint NOT NULL,
 subject_id text COLLATE "C" NOT NULL,
 member boolean NOT NULL,
 generation bigint NOT NULL,
 source_version bigint NOT NULL,
 checked_at timestamptz NOT NULL,
 next_check timestamptz,
 PRIMARY KEY(tenant_id,segment_id,revision,subject_id)
);
CREATE INDEX membership_due ON __SCHEMA__.membership(tenant_id,segment_id,revision,next_check,subject_id) WHERE next_check IS NOT NULL;
CREATE INDEX membership_active ON __SCHEMA__.membership(tenant_id,segment_id,revision,subject_id) WHERE member;
CREATE INDEX membership_subject ON __SCHEMA__.membership(tenant_id,subject_id);
`,
    },
  ],
});

type Source<Row> = { candidate: Candidate<Row>; sourceVersion: number };
export interface ProjectionOptions<Row> {
  executor: TransactionalSqlExecutor;
  segment: Segment<Row>;
  schema?: string;
  /** Load the authorized current state under a stable source revision. */
  load: (tx: SqlExecutor, id: string) => Promise<Source<Row>>;
  /** Use a durable transactional enqueue here. No network calls. */
  enqueue: (tx: SqlExecutor, change: Change) => Promise<void>;
  reentry?: "once" | "repeat";
}
function key(id: string) {
  assertId(id, "subjectId", () => refuse());
}
function checkLimit(limit: number, max = 1000) {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) refuse("LIMIT");
}
function date(at: Date) {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) return refuse();
  return at.toISOString();
}
type Stored = {
  member: boolean;
  generation: string;
  source_version: string;
  checked_at: string | Date;
  next_check: string | Date | null;
};
async function query<T>(tx: SqlExecutor, q: SqlFragment) {
  return (await tx.query<T>(q.text, q.values)).rows;
}
export function postgresSegments<Row>({
  executor,
  segment,
  schema,
  load,
  enqueue,
  reentry = "once",
}: ProjectionOptions<Row>) {
  const table = ident(validateSchemaName(schema, migrations.defaultSchema), "membership");
  const { tenantId, id: segmentId, revision } = segment;
  const scope = sql`tenant_id=${tenantId} and segment_id=${segmentId} and revision=${revision}`;
  async function get(tx: SqlExecutor, subjectId: string) {
    key(subjectId);
    const [row] = await query<Stored>(
      tx,
      sql`select member,generation,source_version,checked_at,next_check from ${table} where ${scope} and subject_id=${subjectId}`,
    );
    if (!row) return null;
    const current: Membership = {
      tenantId,
      subjectId,
      segmentId,
      revision,
      member: row.member,
      generation: Number(row.generation),
      sourceVersion: Number(row.source_version),
      checkedAt: new Date(row.checked_at),
      nextCheck: row.next_check ? new Date(row.next_check) : null,
    };
    return current;
  }
  async function apply(tx: SqlExecutor, subjectId: string, at: Date, mode: "live" | "rebuild") {
    key(subjectId);
    date(at);
    // A missing row has no row lock. Use the same scoped transaction lock on first and later writes.
    const lock = JSON.stringify(["segments", tenantId, segmentId, revision, subjectId]);
    await query(tx, sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`);
    const previous = await get(tx, subjectId);
    const { candidate, sourceVersion } = await load(tx, subjectId);
    if (candidate.subjectId !== subjectId) refuse();
    const { next, change, expired } = updateMembership(segment, candidate, {
      previous,
      sourceVersion,
      at,
      mode,
      reentry,
    });
    await query(
      tx,
      sql`insert into ${table}(tenant_id,segment_id,revision,subject_id,member,generation,source_version,checked_at,next_check)
    values(${tenantId},${segmentId},${revision},${subjectId},${next.member},${next.generation},${sourceVersion},${date(at)},${next.nextCheck?.toISOString() ?? null})
    on conflict(tenant_id,segment_id,revision,subject_id) do update set member=excluded.member,generation=excluded.generation,
    source_version=excluded.source_version,checked_at=excluded.checked_at,next_check=excluded.next_check`,
    );
    if (expired) await enqueue(tx, structuredClone(expired));
    if (change) await enqueue(tx, structuredClone(change));
    return { next, change, ...(expired ? { expired } : {}) };
  }
  function bind(connection?: SqlExecutor) {
    function atomic<T>(work: (tx: SqlExecutor) => Promise<T>) {
      const run = async (tx: SqlExecutor) => {
        await assertReadCommitted(tx);
        return work(tx);
      };
      if (!connection) return executor.transaction(run);
      if (connection.transaction || connection === executor) return refuse();
      return withSerializedSavepoint(connection, run);
    }
    function read<T>(work: (reader: SqlExecutor) => Promise<T>) {
      return connection ? runOnSession(connection, () => work(connection)) : work(executor);
    }
    return {
      get: (subjectId: string) => read((reader) => get(reader, subjectId)),
      async refresh(subjectId: string, at: Date, mode: "live" | "rebuild") {
        const instant = new Date(date(at));
        return atomic((tx) => apply(tx, subjectId, instant, mode));
      },
      /** Build a new revision a page at a time. Rebuilds never enqueue entries. */
      async rebuild(subjects: readonly string[], when: Date) {
        const at = new Date(date(when));
        if (!Array.isArray(subjects)) refuse();
        checkLimit(subjects.length, 250);
        const ordered = [...new Set<string>(subjects)].sort();
        return atomic(async (tx) => {
          let members = 0;
          for (const subject of ordered)
            if ((await apply(tx, subject, at, "rebuild")).next.member) members++;
          return { checked: ordered.length, members };
        });
      },
      async check(subjectId: string, when: Date) {
        const at = new Date(date(when));
        return atomic(async (tx) => {
          const previous = await get(tx, subjectId);
          const { candidate, sourceVersion } = await load(tx, subjectId);
          if (candidate.subjectId !== subjectId) refuse();
          const actual = segment.evaluate(candidate, at);
          return {
            consistent:
              previous !== null &&
              previous.member === actual.member &&
              previous.sourceVersion === sourceVersion &&
              previous.nextCheck?.getTime() === actual.nextCheck?.getTime(),
            actual,
            previous,
          };
        });
      },
      async due(at: Date, limit = 100) {
        checkLimit(limit);
        const instant = date(at);
        return read(async (reader) => {
          const rows = await query<{ subject_id: string }>(
            reader,
            sql`select subject_id from ${table} where ${scope} and next_check<=${instant} order by next_check,subject_id limit ${limit}`,
          );
          return rows.map((row) => row.subject_id);
        });
      },
      /** Read a single snapshot. Reject stale or oversized projections instead of truncating. */
      async freeze(at: Date, expectedSubjects: number, limit = 100000) {
        checkLimit(limit, 100000);
        if (!Number.isSafeInteger(expectedSubjects) || expectedSubjects < 0) refuse();
        const instant = date(at);
        return read(async (reader) => {
          const [snapshot] = await query<{ total: string; stale: boolean; recipients: string[] }>(
            reader,
            sql`
          select count(*) as total,coalesce(bool_or(next_check<=${instant} or checked_at>${instant}), false) as stale,
          array(select subject_id from ${table} where ${scope} and member order by subject_id limit ${limit + 1}) as recipients
          from ${table} where ${scope}`,
          );
          if (!snapshot || Number(snapshot.total) !== expectedSubjects || snapshot.stale)
            refuse("INCOMPLETE");
          if (snapshot.recipients.length > limit) refuse("LIMIT");
          const rows = snapshot.recipients.map((subject_id) => ({ subject_id }));
          const recipients = Object.freeze(
            rows.map((row) => Object.freeze({ recipientId: row.subject_id })),
          );
          return Object.freeze({ tenantId, segmentId, revision, at: instant, recipients });
        });
      },
    };
  }
  return {
    ...bind(),
    inTransaction: (tx: SqlExecutor) => {
      if (!tx || typeof tx.query !== "function" || tx === executor || tx.transaction) refuse();
      return bind(tx);
    },
  };
}
