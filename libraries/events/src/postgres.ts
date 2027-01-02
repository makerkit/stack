import { defineMigrations, ident, validateSchemaName } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import {
  EventsError,
  type BusinessEvent,
  type EventsStore,
  type IngestionResult,
  type StoredEventInput,
} from "./index.ts";
import { hostTransaction, reader, transaction } from "./transaction.ts";

export const defaultSchema = "events";
export const migrations = defineMigrations({
  namespace: "events",
  defaultSchema,
  migrations: [
    {
      version: 1,
      name: "0001_activity",
      sql: `
CREATE TABLE __SCHEMA__.subject (
  tenant_id text COLLATE "C" NOT NULL,
  subject_id text COLLATE "C" NOT NULL,
  erased boolean NOT NULL DEFAULT false,
  PRIMARY KEY(tenant_id,subject_id)
);

-- The opaque source key outlives the payload. A late replay cannot resurrect expired data.
CREATE TABLE __SCHEMA__.activity (
  tenant_id text COLLATE "C" NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  source text COLLATE "C" NOT NULL,
  event_id text COLLATE "C" NOT NULL,
  subject_id text COLLATE "C",
  event_type text COLLATE "C",
  occurred_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,source,event_id),
  FOREIGN KEY(tenant_id,subject_id) REFERENCES __SCHEMA__.subject(tenant_id,subject_id),
  CHECK ((subject_id IS NULL) = (event_type IS NULL) AND (subject_id IS NULL) = (occurred_at IS NULL))
);
CREATE INDEX activity_window ON __SCHEMA__.activity (tenant_id,occurred_at,id) WHERE subject_id IS NOT NULL;
CREATE INDEX subject_window ON __SCHEMA__.activity (tenant_id,subject_id,occurred_at,id) WHERE subject_id IS NOT NULL;
CREATE INDEX type_window ON __SCHEMA__.activity (tenant_id,event_type,occurred_at,id) WHERE subject_id IS NOT NULL;

CREATE TABLE __SCHEMA__.revision (
  tenant_id text COLLATE "C" NOT NULL,
  activity_id bigint NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  mode text NOT NULL CHECK (mode IN ('live','backfill','correction')),
  version integer NOT NULL CHECK (version > 0),
  occurred_at timestamptz NOT NULL,
  ingested_at timestamptz NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  PRIMARY KEY(tenant_id,activity_id,revision),
  FOREIGN KEY(tenant_id,activity_id) REFERENCES __SCHEMA__.activity(tenant_id,id) ON DELETE CASCADE,
  CHECK ((revision = 1) = (mode <> 'correction'))
);
CREATE INDEX publication_order ON __SCHEMA__.revision(tenant_id,xid,sequence);
`,
    },
  ],
});

type EventRow = {
  id: string;
  tenant_id: string;
  subject_id: string;
  source: string;
  event_id: string;
  event_type: string;
  revision: number;
  version: number;
  occurred: string;
  ingested: string;
  mode: BusinessEvent["mode"];
  data: string;
};

const columns = `a.id::text,a.tenant_id,a.subject_id,a.source,a.event_id,a.event_type,
  r.revision,r.version,r.mode,r.data::text,
  (extract(epoch FROM r.occurred_at)*1000)::bigint::text AS occurred,
  (extract(epoch FROM r.ingested_at)*1000)::bigint::text AS ingested`;

function toEvent(row: EventRow): BusinessEvent {
  return {
    tenantId: row.tenant_id,
    subjectId: row.subject_id,
    source: row.source,
    eventId: row.event_id,
    type: row.event_type,
    revision: row.revision,
    version: row.version,
    mode: row.mode,
    occurredAt: new Date(Number(row.occurred)),
    ingestedAt: new Date(Number(row.ingested)),
    data: JSON.parse(row.data),
  };
}

function conflict(): never {
  throw new EventsError("KEY_CONFLICT", "A source key has different event data.");
}
function key(event: { source: string; eventId: string }): string {
  return JSON.stringify([event.source, event.eventId]);
}
function uniqueBatch(events: readonly StoredEventInput[]) {
  const unique = new Map<string, StoredEventInput>();
  for (const event of events) {
    const prior = unique.get(key(event));
    if (prior && JSON.stringify(prior) !== JSON.stringify(event)) conflict();
    unique.set(key(event), event);
  }
  return JSON.stringify([...unique.values()]);
}

const incoming = `jsonb_to_recordset($2::jsonb) AS i(source text,"eventId" text,"subjectId" text,
  type text, version integer, "occurredAt" timestamptz, "ingestedAt" timestamptz, data jsonb)`;

export type PostgresEventsOptions = { schema?: string };

export function postgresEventsStore(
  executor: TransactionalSqlExecutor,
  options: PostgresEventsOptions = {},
): EventsStore {
  const schema = validateSchemaName(options.schema, defaultSchema);
  const subjects = ident(schema, "subject").text;
  const activity = ident(schema, "activity").text;
  const revisions = ident(schema, "revision").text;
  const readable = `FROM ${activity} a
    JOIN ${subjects} s ON s.tenant_id=a.tenant_id AND s.subject_id=a.subject_id AND NOT s.erased
    JOIN ${revisions} r ON r.tenant_id=a.tenant_id AND r.activity_id=a.id`;

  function bind(tx?: SqlExecutor): EventsStore {
    const run = transaction(executor, tx);
    const db = reader(executor, tx);
    return {
      inTransaction(joined) {
        return bind(hostTransaction(joined));
      },
      async append(tenantId, events, mode, enqueue) {
        const batch = uniqueBatch(events);
        const args = [tenantId, batch];
        return run(async (connection) => {
          // Acquire subject locks in one order before touching source keys. Writers share
          // the lock. Erasure takes it exclusively and fences even unseen late events.
          await connection.query(
            `INSERT INTO ${subjects} (tenant_id,subject_id)
            SELECT DISTINCT $1::text,"subjectId" COLLATE "C" FROM ${incoming}
            ORDER BY 2 ON CONFLICT DO NOTHING`,
            args,
          );
          const { rows: states } = await connection.query<{ subject_id: string; erased: boolean }>(
            `
            SELECT subject_id,erased FROM ${subjects}
            WHERE tenant_id=$1 AND subject_id IN (SELECT "subjectId" FROM ${incoming})
            ORDER BY subject_id FOR SHARE`,
            args,
          );
          const erased = new Set(states.filter((s) => s.erased).map((s) => s.subject_id));
          const { rows: inserted } = await connection.query<{ id: string }>(
            `
            WITH created AS (
              INSERT INTO ${activity}(tenant_id,source,event_id,subject_id,event_type,occurred_at)
              SELECT $1,i.source,i."eventId",i."subjectId",i.type,i."occurredAt" FROM ${incoming}
              JOIN ${subjects} s ON s.tenant_id=$1 AND s.subject_id=i."subjectId" AND NOT s.erased
              ORDER BY i.source COLLATE "C",i."eventId" COLLATE "C"
              ON CONFLICT (tenant_id,source,event_id) DO NOTHING RETURNING id,source,event_id
            )
            INSERT INTO ${revisions} (tenant_id,activity_id,revision,mode,version,occurred_at,ingested_at,data)
            SELECT $1,a.id,1,$3,i.version,i."occurredAt",coalesce(i."ingestedAt",date_trunc('milliseconds',clock_timestamp())),i.data
            FROM created a JOIN ${incoming} ON i.source=a.source AND i."eventId"=a.event_id
            RETURNING activity_id::text AS id`,
            [...args, mode],
          );
          const fresh = new Set(inserted.map((row) => row.id));
          // A new statement sees the winner of a concurrent INSERT. Check against revision
          // one, even if a correction has since moved the latest revision to another day.
          const { rows } = await connection.query<EventRow & { same: boolean }>(
            `
            SELECT ${columns},(a.subject_id=i."subjectId" AND a.event_type=i.type
              AND r.version=i.version AND r.occurred_at=i."occurredAt" AND r.data=i.data) AS same
            FROM ${activity} a JOIN ${incoming} ON i.source=a.source AND i."eventId"=a.event_id
            LEFT JOIN ${revisions} r ON r.tenant_id=a.tenant_id AND r.activity_id=a.id AND r.revision=1
            WHERE a.tenant_id=$1 ORDER BY a.source,a.event_id FOR SHARE OF a`,
            args,
          );
          const stored = new Map(
            rows.map((row) => [key({ source: row.source, eventId: row.event_id }), row]),
          );
          const results = events.map((event): IngestionResult => {
            const row = stored.get(key(event));
            if (erased.has(event.subjectId) || row?.subject_id === null)
              return { status: "retired", event: null };
            if (!row) throw new EventsError("STORE_ERROR", "Missing event after insert.");
            if (!row.same) conflict();
            return { status: fresh.delete(row.id) ? "recorded" : "duplicate", event: toEvent(row) };
          });
          if (mode === "live" && enqueue) {
            for (const result of results)
              if (result.status === "recorded") {
                await enqueue({ tx: connection, event: structuredClone(result.event) });
              }
          }
          return results;
        });
      },
      async correct(event, expectedRevision) {
        return run(async (connection) => {
          const args = [event.tenantId, event.subjectId, event.source, event.eventId, event.type];
          const {
            rows: [subject],
          } = await connection.query(
            `SELECT 1 FROM ${subjects}
            WHERE tenant_id=$1 AND subject_id=$2 AND NOT erased FOR SHARE`,
            args.slice(0, 2),
          );
          if (!subject) return { status: "unavailable" };
          const {
            rows: [current],
          } = await connection.query<{ id: string; revision: number }>(
            `
            SELECT id::text,revision FROM ${activity} WHERE tenant_id=$1 AND subject_id=$2
            AND source=$3 AND event_id=$4 AND event_type=$5 FOR UPDATE`,
            args,
          );
          if (!current) return { status: "unavailable" };
          if (current.revision !== expectedRevision) return { status: "stale" };
          const {
            rows: [row],
          } = await connection.query<EventRow>(
            `
            WITH advanced AS (
              UPDATE ${activity} SET revision=revision+1,occurred_at=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *
            ), saved AS (
              INSERT INTO ${revisions} (tenant_id,activity_id,revision,mode,version,occurred_at,ingested_at,data)
              SELECT tenant_id,id,revision,'correction',$4,occurred_at,
                coalesce($5::timestamptz,date_trunc('milliseconds',clock_timestamp())),$6::jsonb
              FROM advanced RETURNING *
            )
            SELECT ${columns} FROM advanced a CROSS JOIN saved r`,
            [
              event.tenantId,
              current.id,
              event.occurredAt.toISOString(),
              event.version,
              event.ingestedAt?.toISOString() ?? null,
              JSON.stringify(event.data),
            ],
          );
          if (!row) throw new EventsError("STORE_ERROR", "Missing correction after update.");
          return { status: "corrected", event: toEvent(row) };
        });
      },
      async list(tenantId, window, after, limit) {
        const { rows } = await db.query<EventRow>(
          `
          SELECT ${columns} ${readable}
          WHERE a.tenant_id=$1 AND a.subject_id IS NOT NULL AND r.revision=a.revision
            AND ($2::text IS NULL OR a.subject_id=$2) AND ($3::text IS NULL OR a.event_type=$3)
            AND ($4::timestamptz IS NULL OR a.occurred_at>=$4)
            AND ($5::timestamptz IS NULL OR a.occurred_at<$5)
            AND ($6::timestamptz IS NULL OR (a.occurred_at,a.id)>($6,$7::bigint))
          ORDER BY a.occurred_at,a.id LIMIT $8`,
          [
            tenantId,
            window.subjectId ?? null,
            window.type ?? null,
            window.from ? new Date(window.from).toISOString() : null,
            window.to ? new Date(window.to).toISOString() : null,
            after?.time.toISOString() ?? null,
            after?.id ?? null,
            limit,
          ],
        );
        return rows.map((row) => ({ event: toEvent(row), id: row.id }));
      },
      async replay(tenantId, after, limit) {
        // A sequence alone can skip uncommitted rows. Below snapshot xmin no older
        // transaction can subsequently become visible behind the cursor.
        const { rows } = await db.query<EventRow & { x: string; n: string }>(
          `
          SELECT ${columns},r.xid::text AS x,r.sequence::text AS n ${readable}
          WHERE r.tenant_id=$1 AND (r.xid,r.sequence)>($2::xid8,$3::bigint)
            AND r.xid < pg_snapshot_xmin(pg_current_snapshot())
          ORDER BY r.xid,r.sequence LIMIT $4`,
          [tenantId, after?.xid ?? "0", after?.id ?? "0", limit],
        );
        return rows.map((row) => ({ event: toEvent(row), position: { xid: row.x, id: row.n } }));
      },
      async retire(tenantId, scope, limit) {
        return run(async (connection) => {
          if ("subjectId" in scope) {
            await connection.query(
              `INSERT INTO ${subjects} (tenant_id,subject_id,erased)
              VALUES ($1,$2,true) ON CONFLICT(tenant_id,subject_id) DO UPDATE SET erased=true`,
              [tenantId, scope.subjectId],
            );
          }
          const { rows } = await connection.query(
            `
            WITH retiring AS (
              SELECT id FROM ${activity} WHERE tenant_id=$1 AND subject_id IS NOT NULL
              AND ${"subjectId" in scope ? "subject_id=$2" : "occurred_at<$2"}
              ORDER BY occurred_at,id LIMIT $3 FOR UPDATE
            ), retired AS (
              UPDATE ${activity} a SET subject_id=NULL,event_type=NULL,occurred_at=NULL
              FROM retiring t WHERE a.tenant_id=$1 AND a.id=t.id RETURNING a.id
            ), removed AS (
              DELETE FROM ${revisions} r USING retired t WHERE r.tenant_id=$1 AND r.activity_id=t.id
            ) SELECT id FROM retired`,
            [tenantId, "subjectId" in scope ? scope.subjectId : scope.before.toISOString(), limit],
          );
          return { status: rows.length === limit ? "retry" : "done", removed: rows.length };
        });
      },
    };
  }
  return bind();
}
