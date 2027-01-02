import { isStackError } from "@makerkit/stack-kit";
import {
  assertReadCommitted,
  migrate,
  validateSchemaName,
  withSerializedSavepoint,
  type MigrateResult,
  type SqlExecutor,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import { consentMigrations } from "./migrations.ts";
import {
  change,
  ConsentError,
  invalid,
  revision,
  subject,
  target,
  transition,
  type ConsentChange,
  type ConsentDecision,
  type ConsentEntry,
  type ConsentMode,
  type ConsentResult,
  type ConsentSubject,
  type ConsentTarget,
} from "./policy.ts";

export { consentMigrations, consentMigrations as migrations } from "./migrations.ts";
export { ConsentError, isConsentError } from "./policy.ts";
export type {
  ConsentChange,
  ConsentDecision,
  ConsentEntry,
  ConsentErrorCode,
  ConsentMode,
  ConsentResult,
  ConsentScope,
  ConsentSubject,
  ConsentTarget,
} from "./policy.ts";

export interface ConsentHistory extends ConsentSubject {
  afterRevision?: number;
  limit?: number;
  currentOnly?: boolean;
}

export interface ConsentClient {
  check(target: ConsentTarget): Promise<ConsentDecision>;
  record(change: ConsentChange): Promise<ConsentResult>;
  history(input: ConsentHistory): Promise<ConsentEntry[]>;
  erase(subject: ConsentSubject): Promise<{ status: "erased"; revision: number }>;
}

export interface PostgresConsent extends ConsentClient {
  migrate(): Promise<MigrateResult>;
  inTransaction(tx: SqlExecutor): ConsentClient;
}

export interface ConsentOptions {
  executor: TransactionalSqlExecutor;
  schema?: string;
  mode?: ConsentMode;
}

type State = { revision: number; erased: boolean };
type Run = <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

async function lock(tx: SqlExecutor, schema: string, owner: ConsentSubject): Promise<State> {
  try {
    await assertReadCommitted(tx);
  } catch (error) {
    if (isStackError(error, "UNSUPPORTED_ISOLATION")) {
      throw new ConsentError("UNSUPPORTED_ISOLATION", "Expected a READ COMMITTED transaction.");
    }
    throw error;
  }
  // Serialize even a first unsubscribe against a first submission. A lock collision
  // just queues two independent subjects. Read the winning commit in a new statement.
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [
    JSON.stringify(["consent", schema, owner.tenantId, owner.subjectId]),
  ]);
  const { rows } = await tx.query<State>(
    `SELECT revision, erased FROM "${schema}".subject WHERE tenant_id=$1 AND subject_id=$2`,
    [owner.tenantId, owner.subjectId],
  );
  return rows[0] ?? { revision: 0, erased: false };
}

async function advance(tx: SqlExecutor, schema: string, owner: ConsentSubject, erased: boolean) {
  await tx.query(
    `INSERT INTO "${schema}".subject AS s (tenant_id, subject_id, revision, erased)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (tenant_id, subject_id) DO UPDATE SET revision=s.revision+1, erased=$3`,
    [owner.tenantId, owner.subjectId, erased],
  );
}

async function check(
  tx: SqlExecutor,
  schema: string,
  input: ReturnType<typeof target>,
  mode: ConsentMode,
): Promise<ConsentDecision> {
  const { revision, erased } = await lock(tx, schema, input);
  if (erased) return { revision, allowed: false, reason: "erased" };
  const { rows } = await tx.query<{
    suppressed: boolean;
    unsubscribed: boolean;
    subscribed: boolean;
  }>(
    `SELECT bool_or(action='suppress') AS suppressed,
            bool_or(action='unsubscribe') AS unsubscribed,
            bool_or(action IN ('subscribe','resubscribe') AND boundary=$3::jsonb) AS subscribed
     FROM "${schema}".preference
     WHERE tenant_id=$1 AND subject_id=$2 AND active AND boundary <@ $3::jsonb`,
    [input.tenantId, input.subjectId, JSON.stringify(input.boundary)],
  );
  const current = rows[0]!;
  if (current.suppressed) return { revision, allowed: false, reason: "suppressed" };
  if (current.unsubscribed) return { revision, allowed: false, reason: "unsubscribed" };
  if (current.subscribed) return { revision, allowed: true, reason: "subscribed" };
  return mode === "suppression-only"
    ? { revision, allowed: true, reason: "unsuppressed" }
    : { revision, allowed: false, reason: "missing" };
}

async function record(
  tx: SqlExecutor,
  schema: string,
  input: ReturnType<typeof change>,
): Promise<ConsentResult> {
  const { revision, erased } = await lock(tx, schema, input);
  if (erased) return { status: "erased", revision };
  const { tenantId, subjectId, eventId, evidenceId, action, suppression, expectedRevision } = input;
  const boundary = JSON.stringify(input.boundary);
  const at = new Date(input.occurredAt).toISOString();
  const duplicate = await tx.query<{ same: boolean }>(
    `SELECT evidence_id=$4 AND action=$5 AND occurred_at=$6 AND boundary=$7::jsonb AS same
     FROM "${schema}".preference WHERE tenant_id=$1 AND subject_id=$2 AND event_id=$3`,
    [tenantId, subjectId, eventId, evidenceId, action, at, boundary],
  );
  if (duplicate.rows[0]) {
    if (!duplicate.rows[0].same)
      throw new ConsentError("EVENT_CONFLICT", "Event ID reused for a different change.");
    return { status: "duplicate", revision };
  }
  if (expectedRevision !== null && revision !== expectedRevision)
    return { status: "stale", revision };
  const { rows } = await tx.query<{
    action: ConsentEntry["action"];
    occurredAt: number;
    revision: number;
  }>(
    `SELECT action, (extract(epoch FROM occurred_at)*1000)::float8 AS "occurredAt", revision
     FROM "${schema}".preference
     WHERE tenant_id=$1 AND subject_id=$2 AND active AND suppression=$3 AND boundary=$4::jsonb`,
    [tenantId, subjectId, suppression, boundary],
  );
  const prior = rows[0];
  const status = transition(input, prior);
  if (status === "refused") return { status, revision };
  await advance(tx, schema, input, false);
  if (prior && status === "recorded") {
    await tx.query(
      `UPDATE "${schema}".preference SET active=false WHERE tenant_id=$1 AND subject_id=$2 AND revision=$3`,
      [tenantId, subjectId, prior.revision],
    );
  }
  await tx.query(
    `INSERT INTO "${schema}".preference
       (tenant_id, subject_id, revision, event_id, evidence_id, occurred_at, boundary, action, effective, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $9)`,
    [
      tenantId,
      subjectId,
      revision + 1,
      eventId,
      evidenceId,
      at,
      boundary,
      action,
      status === "recorded",
    ],
  );
  return { status, revision: revision + 1 };
}

type EntryRow = Pick<
  ConsentEntry,
  "revision" | "eventId" | "evidenceId" | "action" | "effective" | "current"
> & { occurredAt: number; recordedAt: number; boundary: string };

function client(schema: string, mode: ConsentMode, run: Run): ConsentClient {
  return {
    async check(raw) {
      const input = target(raw);
      return run((tx) => check(tx, schema, input, mode));
    },
    async record(raw) {
      const input = change(raw);
      return run((tx) => record(tx, schema, input));
    },
    async erase(raw) {
      const owner = subject(raw);
      return run(async (tx) => {
        const state = await lock(tx, schema, owner);
        if (!state.erased) {
          await advance(tx, schema, owner, true);
          await tx.query(
            `DELETE FROM "${schema}".preference WHERE tenant_id=$1 AND subject_id=$2`,
            [owner.tenantId, owner.subjectId],
          );
        }
        return { status: "erased", revision: state.revision + (state.erased ? 0 : 1) };
      });
    },
    async history(input) {
      const owner = subject(input, ["afterRevision", "limit", "currentOnly"]);
      const { afterRevision = 0, limit = 50, currentOnly = false } = input;
      revision(afterRevision, "afterRevision");
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) invalid("limit", "range");
      if (typeof currentOnly !== "boolean") invalid("currentOnly", "boolean");
      return run(async (tx) => {
        await lock(tx, schema, owner);
        const { rows } = await tx.query<EntryRow>(
          `SELECT revision, event_id AS "eventId", evidence_id AS "evidenceId", action,
            boundary::text AS boundary, effective, active AS current,
            (extract(epoch FROM occurred_at)*1000)::float8 AS "occurredAt",
            (extract(epoch FROM recorded_at)*1000)::float8 AS "recordedAt"
           FROM "${schema}".preference WHERE tenant_id=$1 AND subject_id=$2
             AND revision > $3 AND (NOT $4 OR active)
           ORDER BY revision LIMIT $5`,
          [owner.tenantId, owner.subjectId, afterRevision, currentOnly, limit],
        );
        return rows.map(({ boundary, occurredAt, recordedAt, ...entry }) => ({
          ...owner,
          ...(JSON.parse(boundary) as object),
          ...entry,
          occurredAt: new Date(occurredAt),
          recordedAt: new Date(recordedAt),
        }));
      });
    },
  };
}

export function createPostgresConsent(options: ConsentOptions): PostgresConsent {
  if (typeof options?.executor?.transaction !== "function") invalid("executor", "transaction");
  const { executor, mode = "opt-in" } = options;
  const schema = validateSchemaName(options.schema, consentMigrations.defaultSchema);
  if (mode !== "opt-in" && mode !== "suppression-only") invalid("mode", "unknown");
  return {
    ...client(schema, mode, (fn) => executor.transaction(fn)),
    migrate: () => migrate({ executor, migrations: consentMigrations, schema }),
    inTransaction(tx) {
      if (typeof tx?.query !== "function" || tx.transaction) invalid("tx", "transaction_bound");
      return client(schema, mode, (fn) => withSerializedSavepoint(tx, fn));
    },
  };
}
