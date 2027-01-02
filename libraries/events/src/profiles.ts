import {
  ident,
  validateSchemaName,
  type SqlExecutor,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import type { Clock, JsonObject } from "@makerkit/stack-kit";
import { EventsError, type Retirement } from "./index.ts";
import { profileMigrations } from "./profile-schema.ts";
import { hostTransaction, reader, transaction } from "./transaction.ts";
import { count, id, instant, invalid, object, payload } from "./validation.ts";

export { profileMigrations } from "./profile-schema.ts";

export type ProfileIdentifier = { namespace: string; value: string };
export type ProfileScope = { tenantId: string; brandId: string };
export type ProfileFields = {
  subjectId: string;
  kind: "anonymous" | "identified";
  identifiers: readonly ProfileIdentifier[];
  traitsVersion: number;
  traits: JsonObject;
};

export type Profile = ProfileFields &
  ProfileScope & {
    revision: number;
    updatedAt: Date;
    /** Historical activity keeps its original subject. Include these IDs when projecting it. */
    subjectIds: readonly string[];
  };

export type ProfileWrite = ProfileFields & {
  /** Zero creates a new profile. Updates fully replace traits and identifiers. */
  expectedRevision: number;
};

export type MergeProfiles = {
  sourceId: string;
  sourceRevision: number;
  targetId: string;
  targetRevision: number;
};

export type TraitRevision = {
  revision: number;
  version: number;
  traits: JsonObject;
  recordedAt: Date;
};
export type ProfileChange =
  | { operation: "save"; previous: Profile | null; proposed: ProfileFields }
  | { operation: "merge"; source: Profile; target: Profile }
  | { operation: "erase" | "expire"; previous: Profile };
export type ProfileDecision = ProfileScope & ProfileChange & { tx: SqlExecutor };
export type ProfileMutation =
  | { status: "saved" | "merged"; profile: Profile }
  | { status: "stale" | "unavailable" };

export type ProfilesOptions = {
  executor: TransactionalSqlExecutor;
  schema?: string;
  clock?: Clock;
  /**
   * Recheck ownership, verified identifiers, contact state and consent inside the transaction.
   * Write any suppression or erasure work with tx. A refusal rolls back those writes too.
   */
  reconcile: (change: ProfileDecision) => Promise<"allow" | "deny">;
};

export interface ProfilesClient extends ProfileScope {
  inTransaction(tx: SqlExecutor): ProfilesClient;
  get(subjectId: string): Promise<Profile | null>;
  resolve(identifier: ProfileIdentifier): Promise<Profile | null>;
  save(input: ProfileWrite): Promise<ProfileMutation>;
  merge(input: MergeProfiles): Promise<ProfileMutation>;
  history(input: {
    subjectId: string;
    beforeRevision?: number;
    limit?: number;
  }): Promise<TraitRevision[]>;
  erase(input: {
    subjectId: string;
    expectedRevision: number;
  }): Promise<{ status: "erased" | "stale" | "unavailable" }>;
  expireAnonymous(input: { before: Date | string; limit?: number }): Promise<Retirement>;
  expireHistory(input: { before: Date | string; limit?: number }): Promise<Retirement>;
}

export interface ProfilesService {
  forTenant(tenantId: string): { forBrand(brandId: string): ProfilesClient };
}

function identifier(value: ProfileIdentifier) {
  object(value, "identifier");
  const namespace = id(value.namespace, "namespace");
  if (new TextEncoder().encode(namespace).length > 64) throw invalid("namespace", "too_long");
  return { namespace, value: id(value.value, "value") };
}

function fields(input: ProfileWrite): ProfileFields {
  object(input, "profile");
  if (input.kind !== "identified" && input.kind !== "anonymous")
    throw invalid("kind", "unsupported");
  if (!Array.isArray(input.identifiers) || input.identifiers.length > 64)
    throw invalid("identifiers", "invalid_list");
  const unique = new Map<string, ProfileIdentifier>();
  for (const entry of input.identifiers) {
    const item = identifier(entry);
    unique.set(JSON.stringify(item), item);
  }
  return {
    subjectId: id(input.subjectId, "subjectId"),
    kind: input.kind,
    identifiers: [...unique.values()],
    traitsVersion: count(input.traitsVersion, "traitsVersion"),
    traits: payload(input.traits, "traits"),
  };
}

type Row = {
  subject_id: string;
  kind: Profile["kind"];
  revision: number;
  updated: string;
  traits_version: number;
  traits: string;
  identifiers: string;
  subjects: string;
};

function asProfile(scope: ProfileScope, row: Row): Profile {
  return {
    ...scope,
    subjectId: row.subject_id,
    kind: row.kind,
    revision: row.revision,
    updatedAt: new Date(Number(row.updated)),
    identifiers: JSON.parse(row.identifiers),
    subjectIds: JSON.parse(row.subjects),
    traitsVersion: row.traits_version,
    traits: JSON.parse(row.traits),
  };
}

export function createProfiles(options: ProfilesOptions): ProfilesService {
  object(options, "options");
  const { executor, clock, reconcile } = options;
  if (typeof reconcile !== "function") throw invalid("reconcile", "not_function");
  const schema = validateSchemaName(options.schema, profileMigrations.defaultSchema);
  const profiles = ident(schema, "profile").text;
  const identifiers = ident(schema, "identifier").text;
  const history = ident(schema, "trait_revision").text;
  const now = () => (clock ? instant(clock.now(), "clock").toISOString() : null);
  const timestamp = "coalesce($4::timestamptz,date_trunc('milliseconds',clock_timestamp()))";
  const scoped = "tenant_id=$1 AND brand_id=$2";
  const bySubject = `${scoped} AND subject_id=$3`;
  const active = `p.tenant_id=$1 AND p.brand_id=$2 AND p.kind IN ('identified','anonymous')`;
  const select = `SELECT p.subject_id,p.kind,p.revision,p.traits_version,p.traits::text,
    (extract(epoch FROM p.updated_at)*1000)::bigint::text AS updated,
    coalesce((SELECT jsonb_agg(jsonb_build_object('namespace',namespace,'value',value) ORDER BY namespace,value)
      FROM ${identifiers} WHERE ${scoped} AND subject_id=p.subject_id),'[]')::text AS identifiers,
    (SELECT jsonb_agg(subject_id ORDER BY subject_id) FROM ${profiles}
      WHERE ${scoped} AND (subject_id=p.subject_id OR merged_into=p.subject_id))::text AS subjects
    FROM ${profiles} p`;

  function bind(scope: ProfileScope, joined?: SqlExecutor): ProfilesClient {
    const db = reader(executor, joined);
    const run = transaction(executor, joined);
    const base = [scope.tenantId, scope.brandId];
    const args = (subjectId: string) => [...base, subjectId];

    async function read(tx: SqlExecutor, subjectId: string) {
      const {
        rows: [row],
      } = await tx.query<Row>(`${select} WHERE ${active} AND p.subject_id=$3`, args(subjectId));
      return row ? asProfile(scope, row) : null;
    }
    async function lock(tx: SqlExecutor, subjectId: string, secondId?: string) {
      // Separate the lock from identifier and alias reads. A blocked statement can have
      // a snapshot from before the previous writer changed those dependent rows.
      const { rows } = await tx.query(
        `SELECT subject_id FROM ${profiles} WHERE ${scoped}
        AND subject_id IN ($3,$4) ORDER BY subject_id FOR UPDATE`,
        [...args(subjectId), secondId ?? subjectId],
      );
      return rows.length === (secondId === undefined ? 1 : 2);
    }
    async function approve(tx: SqlExecutor, change: ProfileChange) {
      if ((await reconcile({ ...scope, ...structuredClone(change), tx })) !== "allow") {
        throw new EventsError("NOT_FOUND", "Profile unavailable.");
      }
    }
    async function finish(
      tx: SqlExecutor,
      subjectId: string,
      status: "saved" | "merged",
    ): Promise<ProfileMutation> {
      await tx.query(
        `INSERT INTO ${history}(tenant_id,brand_id,subject_id,revision,version,traits,recorded_at)
        SELECT tenant_id,brand_id,subject_id,revision,traits_version,traits,updated_at FROM ${profiles}
        WHERE ${bySubject}`,
        args(subjectId),
      );
      const profile = await read(tx, subjectId);
      if (!profile) throw new EventsError("STORE_ERROR", "Missing profile after write.");
      return { status, profile };
    }
    async function remove(tx: SqlExecutor, previous: Profile, operation: "erase" | "expire") {
      await approve(tx, { operation, previous });
      const values = args(previous.subjectId);
      await tx.query(`DELETE FROM ${identifiers} WHERE ${bySubject}`, values);
      await tx.query(`DELETE FROM ${history} WHERE ${bySubject}`, values);
      await tx.query(
        `UPDATE ${profiles} SET kind='erased',traits=NULL,traits_version=NULL,merged_into=NULL,
        revision=revision+1,updated_at=${timestamp} WHERE ${scoped} AND (subject_id=$3 OR merged_into=$3)`,
        [...values, now()],
      );
    }
    return {
      ...scope,
      inTransaction(tx) {
        return bind(scope, hostTransaction(tx));
      },
      async get(subjectId) {
        const {
          rows: [row],
        } = await db.query<Row>(
          `${select}
          WHERE ${active} AND p.subject_id=(SELECT coalesce(merged_into,subject_id) FROM ${profiles} WHERE ${bySubject})`,
          args(id(subjectId, "subjectId")),
        );
        return row ? asProfile(scope, row) : null;
      },
      async resolve(input) {
        const { namespace, value } = identifier(input);
        const {
          rows: [row],
        } = await db.query<Row>(
          `${select}
          WHERE ${active} AND p.subject_id=(SELECT subject_id FROM ${identifiers} WHERE ${scoped} AND namespace=$3 AND value=$4)`,
          [...base, namespace, value],
        );
        return row ? asProfile(scope, row) : null;
      },
      async save(input) {
        const proposed = fields(input);
        const expected =
          input.expectedRevision === 0 ? 0 : count(input.expectedRevision, "expectedRevision");
        return run(async (tx) => {
          if (expected === 0) {
            // Reserve the key without exposing traits or identifiers before approval.
            const { rows } = await tx.query(
              `INSERT INTO ${profiles}
              (tenant_id,brand_id,subject_id,revision,updated_at,kind)
              VALUES ($1,$2,$3,1,statement_timestamp(),'erased')
              ON CONFLICT DO NOTHING RETURNING revision`,
              args(proposed.subjectId),
            );
            if (!rows.length) return { status: "stale" };
            await approve(tx, { operation: "save", previous: null, proposed });
          } else {
            if (!(await lock(tx, proposed.subjectId))) return { status: "unavailable" };
            const previous = await read(tx, proposed.subjectId);
            if (!previous) return { status: "unavailable" };
            if (previous.revision !== expected) return { status: "stale" };
            if (previous.kind === "identified" && proposed.kind === "anonymous")
              throw invalid("kind", "downgrade");
            await approve(tx, { operation: "save", previous, proposed });
            await tx.query(
              `DELETE FROM ${identifiers} WHERE ${bySubject}`,
              args(proposed.subjectId),
            );
          }
          const inserted = await tx.query(
            `INSERT INTO ${identifiers}(tenant_id,brand_id,subject_id,namespace,value)
            SELECT $1,$2,$3,namespace,value FROM jsonb_to_recordset($4::jsonb) i(namespace text,value text)
            ORDER BY namespace COLLATE "C",value COLLATE "C"
            ON CONFLICT DO NOTHING RETURNING 1`,
            [...args(proposed.subjectId), JSON.stringify(proposed.identifiers)],
          );
          if (inserted.rows.length !== proposed.identifiers.length) {
            throw new EventsError(
              "IDENTITY_CONFLICT",
              "An identifier already belongs to another profile.",
            );
          }
          // Start retention after any waits for policy, row locks and identifier claims.
          await tx.query(
            `UPDATE ${profiles} SET revision=$8,updated_at=${timestamp},
            kind=$5,traits_version=$6,traits=$7::jsonb WHERE ${bySubject}`,
            [
              ...args(proposed.subjectId),
              now(),
              proposed.kind,
              proposed.traitsVersion,
              JSON.stringify(proposed.traits),
              expected + 1,
            ],
          );
          return finish(tx, proposed.subjectId, "saved");
        });
      },
      async merge(input) {
        object(input, "merge");
        const sourceId = id(input.sourceId, "sourceId");
        const targetId = id(input.targetId, "targetId");
        const sourceRevision = count(input.sourceRevision, "sourceRevision");
        const targetRevision = count(input.targetRevision, "targetRevision");
        if (sourceId === targetId) throw invalid("targetId", "same_profile");
        return run(async (tx) => {
          if (!(await lock(tx, sourceId, targetId))) return { status: "unavailable" };
          const source = await read(tx, sourceId);
          const target = await read(tx, targetId);
          if (!source || !target) return { status: "unavailable" };
          if (source.revision !== sourceRevision || target.revision !== targetRevision)
            return { status: "stale" };
          if (target.kind !== "identified") throw invalid("targetId", "anonymous");
          if (
            source.identifiers.length + target.identifiers.length > 64 ||
            source.subjectIds.length + target.subjectIds.length > 128
          ) {
            throw invalid("merge", "too_many_identities");
          }
          await approve(tx, { operation: "merge", source, target });
          await tx.query(`UPDATE ${identifiers} SET subject_id=$4 WHERE ${bySubject}`, [
            ...args(sourceId),
            targetId,
          ]);
          await tx.query(`DELETE FROM ${history} WHERE ${bySubject}`, args(sourceId));
          const at = now();
          await tx.query(
            `UPDATE ${profiles} SET revision=revision+1,updated_at=${timestamp},
            kind='merged',traits=NULL,traits_version=NULL,merged_into=$5
            WHERE ${scoped} AND (subject_id=$3 OR merged_into=$3)`,
            [...args(sourceId), at, targetId],
          );
          await tx.query(
            `UPDATE ${profiles} SET revision=revision+1,updated_at=${timestamp}
            WHERE ${bySubject}`,
            [...args(targetId), at],
          );
          return finish(tx, targetId, "merged");
        });
      },
      async history(input) {
        object(input, "history");
        const subjectId = id(input.subjectId, "subjectId");
        const before =
          input.beforeRevision === undefined ? null : count(input.beforeRevision, "beforeRevision");
        const limit = count(input.limit === undefined ? 50 : input.limit, "limit", 250);
        const { rows } = await db.query<{
          revision: number;
          version: number;
          traits: string;
          at: string;
        }>(
          `
          SELECT revision,version,traits::text,(extract(epoch FROM recorded_at)*1000)::bigint::text AS at
          FROM ${history} WHERE ${bySubject} AND ($4::int IS NULL OR revision<$4)
          ORDER BY revision DESC LIMIT $5`,
          [...args(subjectId), before, limit],
        );
        return rows.map((row) => ({
          revision: row.revision,
          version: row.version,
          traits: JSON.parse(row.traits),
          recordedAt: new Date(Number(row.at)),
        }));
      },
      async erase(input) {
        object(input, "erase");
        const subjectId = id(input.subjectId, "subjectId");
        const expectedRevision = count(input.expectedRevision, "expectedRevision");
        return run(async (tx) => {
          if (!(await lock(tx, subjectId))) return { status: "unavailable" };
          const previous = await read(tx, subjectId);
          if (!previous) return { status: "unavailable" };
          if (previous.revision !== expectedRevision) return { status: "stale" };
          await remove(tx, previous, "erase");
          return { status: "erased" };
        });
      },
      async expireAnonymous(input) {
        object(input, "expiry");
        const before = instant(input.before, "before");
        const limit = count(input.limit === undefined ? 10 : input.limit, "limit", 50);
        return run(async (tx) => {
          const { rows } = await tx.query<{ subject_id: string }>(
            `SELECT subject_id FROM ${profiles}
            WHERE ${scoped} AND kind='anonymous' AND updated_at<$3
            ORDER BY updated_at,subject_id LIMIT $4 FOR UPDATE`,
            [...base, before.toISOString(), limit],
          );
          for (const { subject_id } of rows) {
            const previous = await read(tx, subject_id);
            if (previous) await remove(tx, previous, "expire");
          }
          return { status: rows.length === limit ? "retry" : "done", removed: rows.length };
        });
      },
      async expireHistory(input) {
        object(input, "expiry");
        const before = instant(input.before, "before");
        const limit = count(input.limit === undefined ? 100 : input.limit, "limit", 500);
        return run(async (tx) => {
          const { rows } = await tx.query(
            `DELETE FROM ${history}
            WHERE ${scoped} AND (subject_id,revision) IN
            (SELECT subject_id,revision FROM ${history} WHERE ${scoped} AND recorded_at<$3
              ORDER BY recorded_at,subject_id,revision LIMIT $4 FOR UPDATE) RETURNING 1`,
            [...base, before.toISOString(), limit],
          );
          return { status: rows.length === limit ? "retry" : "done", removed: rows.length };
        });
      },
    };
  }
  return {
    forTenant(tenantId) {
      id(tenantId, "tenantId");
      return {
        forBrand(brandId) {
          return bind({ tenantId, brandId: id(brandId, "brandId") });
        },
      };
    },
  };
}
