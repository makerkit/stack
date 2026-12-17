import { isPostgresStorageError } from "./storage-error.ts";
import { FormsError } from "@makerkit/forms";
import type {
  Acceptance,
  CatalogFilter,
  LibraryRevision,
  LibraryRef,
  Answers,
  Definition,
  ContextValues,
  FormsSession,
  FormRecord,
  PublishedRef,
  EditableRef,
  FormSummary,
  PolicyRef,
  PrivateScores,
  Receipt,
  RevisionSummary,
  SubmissionFunnel,
  SubmissionExportRow,
  SubmissionRecord,
} from "@makerkit/forms";
import { sql } from "@makerkit/stack-kit/sql";
import {
  reviewStatement,
  aggregateStatement,
  exportPageStatement,
  submissionPredicates,
} from "./submission-query.ts";
import type { SqlFragment } from "@makerkit/stack-kit/sql";
import { invariantFailed } from "./invariant.internal-assert.ts";
import { and, jsonb, utcTimestamp } from "./sql.ts";
import type { Execute } from "./sql.ts";

// A schedule can only restrict manual acceptance, never reopen a revision.
const effectiveAcceptance = sql`CASE
  WHEN c.opens_at > clock_timestamp() OR c.closes_at <= clock_timestamp() THEN 'closed'
  ELSE c.acceptance
END AS acceptance`;

interface DefinitionRow {
  readonly definition: Definition;
  readonly policy: PolicyRef | null;
}

interface FormSummaryRow {
  readonly id: string;
  readonly key: string;
  readonly version: number;
  readonly purging: boolean;
  readonly archived_at: string | null;
  readonly published_revision_id: string | null;
}

interface RevisionRow extends DefinitionRow {
  readonly form_id: string;
  readonly id: string;
  readonly acceptance: Acceptance;
}

interface SubmissionRow {
  readonly id: string;
  readonly form_id: string;
  readonly revision_id: string;
  readonly version: number;
  readonly status: Receipt["status"];
  readonly answers: Answers;
  readonly context: ContextValues | null;
  readonly superseded: boolean;
  readonly migrated_from_id: string | null;
  readonly amends_submission_id: string | null;
  readonly outcome_id: string | null;
}

interface SubmissionSummaryRow {
  readonly outcome_id: string | null;
  readonly id: string;
  readonly form_id: string;
  readonly revision_id: string;
  readonly status: Receipt["status"];
  readonly created_at: string;
}

function formSummaryOf(row: FormSummaryRow): FormSummary {
  return {
    ref: { id: row.id, version: row.version },
    key: row.key,
    ...(row.purging && { purging: true }),
    ...(row.archived_at && { archivedAt: row.archived_at }),
    publishedRef: row.published_revision_id
      ? { id: row.id, revisionId: row.published_revision_id }
      : null,
  };
}

function revisionOf(row: RevisionRow) {
  return {
    ref: { id: row.form_id, revisionId: row.id },
    definition: row.definition,
    policy: row.policy,
    acceptance: row.acceptance,
  };
}

function submissionOf(row: SubmissionRow): SubmissionRecord {
  return {
    ref: { id: row.id, version: row.version },
    form: { id: row.form_id, revisionId: row.revision_id },
    status: row.status,
    answers: row.answers,
    ...(row.migrated_from_id && { migratedFromId: row.migrated_from_id }),
    ...(row.superseded && { superseded: true }),
    ...(row.amends_submission_id && { amendsSubmissionId: row.amends_submission_id }),
    ...(row.context && { context: row.context }),
    ...(row.outcome_id !== null && { outcomeId: row.outcome_id }),
  };
}

function submissionSummaryOf(row: SubmissionSummaryRow) {
  return {
    id: row.id,
    form: { id: row.form_id, revisionId: row.revision_id },
    status: row.status,
    createdAt: row.created_at,
    ...(row.outcome_id !== null && { outcomeId: row.outcome_id }),
  };
}

/**
 * Binds the Forms queries to one transaction. `schema` is the quoted schema fragment
 * (`ident(schemaName)`) every table reference is qualified with.
 */
export function sessionFor<Tx>(tx: Tx, execute: Execute, schema: SqlFragment): FormsSession<Tx> {
  async function one<Row>(statement: SqlFragment): Promise<Row | undefined> {
    return (await execute(statement))[0] as Row | undefined;
  }

  async function lockAcceptance(parts: readonly string[], isolationMessage: string): Promise<void> {
    const key = JSON.stringify(parts);
    const transaction = await one<{ isolation: string }>(sql`
      SELECT current_setting('transaction_isolation') AS isolation,
             pg_advisory_xact_lock(hashtextextended(${key}, 0))
    `);
    if (transaction?.isolation !== "read committed") {
      throw new FormsError("UNSUPPORTED_TRANSACTION_ISOLATION", isolationMessage);
    }
  }

  async function eraseLockedSubmissions(tenantId: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;

    const selected = sql`SELECT jsonb_array_elements_text(${jsonb(ids)})::uuid`;
    // Acquire occupancy locks in form/shard order when retention crosses a shard boundary.
    await execute(sql`
      SELECT o.form_id FROM ${schema}.form_occupancy o
      WHERE o.tenant_id = ${tenantId}
        AND (o.form_id, o.shard) IN (
          SELECT form_id, (hashtextextended(collector_id, 0) & 63)::integer FROM ${schema}.submission
          WHERE tenant_id = ${tenantId} AND id IN (${selected}) AND status = 'finalized'
        )
      ORDER BY o.form_id, o.shard
      FOR UPDATE
    `);
    // Keep the receipt key and its expiry, but release the FK and discard response metadata.
    await execute(sql`
      UPDATE ${schema}.receipt
      SET fingerprint = NULL,
          submission_id = NULL,
          version = NULL,
          status = NULL,
          outcome_id = NULL,
          checkpoint_step_id = NULL
      WHERE tenant_id = ${tenantId} AND submission_id IN (${selected})
    `);

    const removed = await execute(sql`
      DELETE FROM ${schema}.submission
      WHERE tenant_id = ${tenantId} AND id IN (${selected})
      RETURNING id
    `);
    return removed.length;
  }

  type EraseCandidate = { id: string; superseded: boolean };

  async function eraseBatchCandidates(tenantId: string, rows: readonly EraseCandidate[]) {
    const sources = rows.filter((row) => row.superseded).map((row) => row.id);
    const skipped = new Set<string>();
    if (sources.length > 0) {
      // The source locks prevent new migrations. Reserve existing successors before
      // touching receipts or ON DELETE SET NULL can wait on a row we skipped.
      const blocked = (await execute(sql`
        WITH successors AS MATERIALIZED (
          SELECT child.id, source.id AS source_id
          FROM ${schema}.submission source
          JOIN ${schema}.submission child
            ON child.tenant_id = source.tenant_id AND child.collector_id = source.collector_id
           AND child.migrated_from_id = source.id
          WHERE source.tenant_id = ${tenantId}
            AND source.id IN (SELECT jsonb_array_elements_text(${jsonb(sources)})::uuid)
        ), locked AS MATERIALIZED (
          SELECT s.id FROM ${schema}.submission s
          JOIN successors ON successors.id = s.id
          WHERE s.tenant_id = ${tenantId}
          ORDER BY s.id FOR UPDATE OF s SKIP LOCKED
        )
        SELECT source_id FROM successors
        WHERE NOT EXISTS (SELECT 1 FROM locked WHERE locked.id = successors.id)
      `)) as readonly { source_id: string }[];
      for (const row of blocked) skipped.add(row.source_id);
    }
    return eraseLockedSubmissions(
      tenantId,
      rows.filter((row) => !skipped.has(row.id)).map((row) => row.id),
    );
  }

  async function eraseBatch(tenantId: string, filters: SqlFragment, limit: number) {
    const rows = (await execute(sql`
      SELECT id, superseded FROM ${schema}.submission
      WHERE ${filters}
      ORDER BY created_at, id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `)) as readonly EraseCandidate[];
    const erased = await eraseBatchCandidates(tenantId, rows);

    // Include committed submissions skipped because a collector is saving or finalizing them.
    const remaining = await one(sql`SELECT 1 FROM ${schema}.submission WHERE ${filters} LIMIT 1`);
    return { erased, hasMore: remaining !== undefined };
  }

  async function listForms(
    tenantId: string,
    after: string | null,
    limit: number,
    filter: CatalogFilter = {},
  ) {
    const filters = [sql`tenant_id=${tenantId}`];
    if (after !== null) filters.push(sql`key>${after}`);
    if (filter.state === "active") filters.push(sql`archived_at IS NULL`);
    if (filter.state === "archived") filters.push(sql`archived_at IS NOT NULL`);
    if (filter.search) filters.push(sql`strpos(lower(key), lower(${filter.search}::text))>0`);
    const rows = (await execute(sql`
      SELECT id,key,version,published_revision_id,
             ${utcTimestamp(sql`archived_at`)} AS archived_at,purging
      FROM ${schema}.form
      WHERE ${and(filters)}
      ORDER BY key
      LIMIT ${limit}
    `)) as readonly FormSummaryRow[];
    return rows.map(formSummaryOf);
  }

  async function updateForm(
    tenantId: string,
    ref: EditableRef,
    definition: Definition,
    policy?: PolicyRef | null,
  ): Promise<boolean> {
    const policyAssignment = policy === undefined ? sql`` : sql`, policy = ${jsonb(policy)}`;

    const row = await one(sql`
      UPDATE ${schema}.form
      SET definition = ${jsonb(definition)}, version = version + 1${policyAssignment}
      WHERE tenant_id = ${tenantId} AND id = ${ref.id} AND version = ${ref.version} AND NOT purging
      RETURNING version
    `);
    return row !== undefined;
  }

  async function publish(
    tenantId: string,
    ref: PublishedRef,
    form: FormRecord,
    definition: Definition,
    previousAcceptance: Acceptance,
    closeEarlierRevisions = false,
  ): Promise<void> {
    const { policy, publishedRef: previous } = form;
    if (closeEarlierRevisions) {
      // Update every row to serialize with explicit acceptance changes, even on closed rows.
      await execute(sql`
        UPDATE ${schema}.collection
        SET acceptance = 'closed'
        WHERE tenant_id = ${tenantId} AND form_id = ${ref.id}
      `);
    } else if (previous && previousAcceptance !== "open") {
      await execute(sql`
        UPDATE ${schema}.collection
        SET acceptance = ${previousAcceptance}
        WHERE tenant_id = ${tenantId} AND form_id = ${previous.id}
          AND revision_id = ${previous.revisionId} AND acceptance <> 'closed'
      `);
    }

    const cutover = closeEarlierRevisions ? sql`TRUE` : sql`FALSE`;
    await execute(sql`
      INSERT INTO ${schema}.revision (
        tenant_id, form_id, id, definition, policy, editable_version, published_at,
        previous_acceptance, closed_earlier_revisions
      )
      VALUES (
        ${tenantId}, ${ref.id}, ${ref.revisionId}, ${jsonb(definition)},
        ${jsonb(policy)}, ${form.ref.version}, clock_timestamp(),
        ${previousAcceptance}, ${cutover}
      )
    `);
    await execute(sql`
      INSERT INTO ${schema}.collection (tenant_id, form_id, revision_id, acceptance)
      VALUES (${tenantId}, ${ref.id}, ${ref.revisionId}, 'open')
    `);
    await execute(sql`
      UPDATE ${schema}.form SET published_revision_id = ${ref.revisionId}
      WHERE tenant_id = ${tenantId} AND id = ${ref.id}
    `);
  }

  async function writeSubmission(
    scope: Parameters<FormsSession<Tx>["writeSubmission"]>[0],
    submission: SubmissionRecord,
    isNew: boolean,
    privateScores: PrivateScores,
  ): Promise<void> {
    const { ref, form, status, answers, context, outcomeId, amendsSubmissionId } = submission;
    if (isNew) {
      await execute(sql`
        INSERT INTO ${schema}.submission (
          tenant_id, collector_id, id, form_id, revision_id, version, status, answers, context, outcome_id, amends_submission_id
        )
        VALUES (
          ${scope.tenantId}, ${scope.collectorId}, ${ref.id}, ${form.id}, ${form.revisionId},
          ${ref.version}, ${status}, ${jsonb(answers)}, ${jsonb(context)}, ${outcomeId ?? null}, ${amendsSubmissionId ?? null}
        )
      `);
    } else {
      const row = await one(sql`
        UPDATE ${schema}.submission SET version = ${ref.version}, status = ${status}, answers = ${jsonb(answers)}, outcome_id = ${outcomeId ?? null},
            amends_submission_id = ${amendsSubmissionId ?? null}
        WHERE tenant_id = ${scope.tenantId} AND collector_id = ${scope.collectorId} AND id = ${ref.id}
          AND version = ${ref.version - 1} AND status = 'draft'
        RETURNING id
      `);
      if (!row) invariantFailed("The locked forms submission changed unexpectedly.");
    }
    if (Object.keys(privateScores).length > 0) {
      await execute(sql`
        INSERT INTO ${schema}.submission_score (tenant_id, submission_id, scores)
        VALUES (${scope.tenantId}, ${ref.id}, ${jsonb(privateScores)})
      `);
    }
  }

  return {
    tx,

    // The previous version must exist. The unique key serializes concurrent
    // attempts to insert the same successor without locking unrelated entries.
    async appendLibraryRevision(tenantId, { ref, entry }) {
      const row = await one(sql`
        INSERT INTO ${schema}.field_library (tenant_id, key, version, entry)
        SELECT ${tenantId}, ${ref.key}, ${ref.version}, ${jsonb(entry)}
        WHERE ${ref.version}::integer = 1 OR EXISTS (
          SELECT 1 FROM ${schema}.field_library
          WHERE tenant_id = ${tenantId} AND key = ${ref.key}
            AND version = ${ref.version - 1}
        )
        ON CONFLICT (tenant_id, key, version) DO NOTHING
        RETURNING version
      `);
      return row !== undefined;
    },

    async readLibraryRevision(tenantId, key, version) {
      const exact = version === undefined ? sql`` : sql`AND version = ${version}`;
      const row = await one<LibraryRevision>(sql`
        SELECT jsonb_build_object('key', key, 'version', version) AS ref, entry
        FROM ${schema}.field_library
        WHERE tenant_id = ${tenantId} AND key = ${key} ${exact}
        ORDER BY version DESC LIMIT 1
      `);
      return row ?? null;
    },

    async listLibraryEntries(tenantId, after, limit) {
      const cursor = after === null ? sql`` : sql`AND key > ${after}`;
      return (await execute(sql`
        SELECT key, MAX(version) AS version FROM ${schema}.field_library
        WHERE tenant_id = ${tenantId} ${cursor}
        GROUP BY key ORDER BY key LIMIT ${limit}
      `)) as readonly LibraryRef[];
    },

    async resolveLibraryPins(tenantId, pins) {
      return (await execute(sql`
        SELECT jsonb_build_object('key', item.key, 'version', item.version) AS ref, item.entry
        FROM ${schema}.field_library item
        JOIN jsonb_to_recordset(${jsonb(pins)}) AS pin(key text, version integer)
          ON pin.key = item.key AND pin.version = item.version
        WHERE item.tenant_id = ${tenantId}
      `)) as readonly LibraryRevision[];
    },

    async createForm(tenantId, id, key, definition, policy) {
      const row = await one(sql`
        INSERT INTO ${schema}.form (tenant_id, id, key, version, definition, policy)
        VALUES (${tenantId}, ${id}, ${key}, 1, ${jsonb(definition)}, ${jsonb(policy)})
        ON CONFLICT (tenant_id, key) DO NOTHING
        RETURNING id
      `);
      return row !== undefined;
    },

    async readForm(tenantId, id, lock) {
      const statement = sql`
        SELECT id, key, version, published_revision_id, definition, policy,
               ${utcTimestamp(sql`archived_at`)} AS archived_at,purging
        FROM ${schema}.form
        WHERE tenant_id = ${tenantId} AND id = ${id}
      `;
      const row = await one<DefinitionRow & FormSummaryRow>(
        lock ? sql`${statement} FOR UPDATE` : statement,
      );
      if (!row) return null;

      return {
        ...formSummaryOf(row),
        definition: row.definition,
        policy: row.policy,
      };
    },

    listForms,
    searchForms: listForms,

    async linkDraftMigration(scope, from, to) {
      const { tenantId, collectorId } = scope;
      const linked = await one(sql`
        UPDATE ${schema}.submission AS target
        SET migrated_from_id=source.id
        FROM ${schema}.submission AS source
        JOIN ${schema}.revision AS previous
          ON (previous.tenant_id,previous.form_id,previous.id)=(source.tenant_id,source.form_id,source.revision_id)
        JOIN ${schema}.revision AS next
          ON next.tenant_id=source.tenant_id AND next.form_id=source.form_id
        WHERE source.tenant_id=${tenantId} AND source.collector_id=${collectorId}
          AND source.id=${from.id} AND source.version=${from.version}
          AND source.status='draft' AND NOT source.superseded
          AND (target.tenant_id,target.collector_id,target.form_id)=(source.tenant_id,source.collector_id,source.form_id)
          AND target.id=${to} AND target.revision_id=next.id
          AND next.editable_version>coalesce(previous.editable_version,0)
        RETURNING target.id
      `);
      if (!linked) return false;
      // The caller holds the source row lock until the new receipt commits.
      await execute(sql`
        UPDATE ${schema}.submission SET superseded=true,version=version+1
        WHERE tenant_id=${tenantId} AND collector_id=${collectorId} AND id=${from.id}
      `);
      return true;
    },

    async purgeArchivedForm(tenantId, ref, limit) {
      const id = ref.id;
      const marked = await one(sql`
        UPDATE ${schema}.form SET purging=true, published_revision_id=NULL
        WHERE tenant_id=${tenantId} AND id=${id} AND version=${ref.version}
          AND archived_at IS NOT NULL
        RETURNING id
      `);
      if (!marked) throw new FormsError("STALE_REVISION", "The archived form changed.");
      const filter = sql`tenant_id=${tenantId} AND form_id=${id}`;
      const batch = await eraseBatch(tenantId, filter, limit);
      if (batch.hasMore) return batch;

      // Bound revision cleanup too. A form may have years of publication history.
      const revisions = (await execute(sql`
        SELECT id FROM ${schema}.revision WHERE ${filter} ORDER BY id LIMIT ${limit}
      `)) as readonly { id: string }[];
      const ids = jsonb(revisions.map((row) => row.id));
      const selected = sql`SELECT jsonb_array_elements_text(${ids})::uuid`;
      await execute(
        sql`DELETE FROM ${schema}.collection WHERE ${filter} AND revision_id IN (${selected})`,
      );
      await execute(sql`DELETE FROM ${schema}.revision WHERE ${filter} AND id IN (${selected})`);
      if (await one(sql`SELECT 1 FROM ${schema}.revision WHERE ${filter} LIMIT 1`)) {
        return { erased: batch.erased, hasMore: true };
      }
      await execute(sql`DELETE FROM ${schema}.form_occupancy WHERE ${filter}`);
      await execute(
        sql`DELETE FROM ${schema}.form WHERE tenant_id=${tenantId} AND id=${id} AND purging`,
      );
      return batch;
    },

    async renameForm(tenantId, form, key) {
      try {
        const renamed = await one(sql`
          UPDATE ${schema}.form
          SET key=${key},version=version+1
          WHERE tenant_id=${tenantId} AND id=${form.id} AND version=${form.version}
          RETURNING id
        `);
        return renamed !== undefined;
      } catch (error) {
        if (isPostgresStorageError(error) && error.sqlState === "23505") {
          throw new FormsError("FORM_KEY_TAKEN", "A form with this key already exists.");
        }
        throw error;
      }
    },

    async setArchived(tenantId, form, archived) {
      const changed = await one(sql`
        UPDATE ${schema}.form
        SET archived_at=CASE WHEN ${archived} THEN clock_timestamp() ELSE NULL END,
            version=version+1
        WHERE tenant_id=${tenantId} AND id=${form.id} AND version=${form.version}
        RETURNING id
      `);
      if (!changed) return false;
      if (archived) {
        // Writers hold a shared lock on the collection through commit.
        await execute(sql`
          UPDATE ${schema}.collection SET acceptance='closed'
          WHERE tenant_id=${tenantId} AND form_id=${form.id}
        `);
      }
      return true;
    },

    async setCollectionWindow(tenantId, form, window) {
      const changed = await one(sql`
        UPDATE ${schema}.collection
        SET opens_at=${window.opensAt ?? null}::timestamptz,
            closes_at=${window.closesAt ?? null}::timestamptz
        WHERE tenant_id=${tenantId} AND form_id=${form.id} AND revision_id=${form.revisionId}
        RETURNING revision_id
      `);
      return changed !== undefined;
    },

    updateForm,
    updateFormWithPolicy: updateForm,

    publish,
    publishClosingEarlier(tenantId, ref, form, definition) {
      return publish(tenantId, ref, form, definition, "closed", true);
    },

    async readPublication(tenantId, form) {
      const row = await one<
        RevisionRow & {
          previous_acceptance: Acceptance;
          closed_earlier_revisions: boolean;
        }
      >(sql`
        SELECT r.form_id, r.id, r.definition, r.policy, r.previous_acceptance,
               r.closed_earlier_revisions, ${effectiveAcceptance}
        FROM ${schema}.revision r
        JOIN ${schema}.collection c
          ON (c.tenant_id, c.form_id, c.revision_id) = (r.tenant_id, r.form_id, r.id)
        WHERE r.tenant_id = ${tenantId} AND r.form_id = ${form.id}
          AND r.editable_version = ${form.version}::bigint
      `);
      if (!row) return null;

      return {
        ...revisionOf(row),
        previousAcceptance: row.previous_acceptance,
        closedEarlierRevisions: row.closed_earlier_revisions,
      };
    },

    async listRevisions(tenantId, formId, after, limit) {
      const filters = [sql`r.tenant_id = ${tenantId}`, sql`r.form_id = ${formId}`];
      if (after) {
        filters.push(sql`
          (COALESCE(r.editable_version, 0), r.id)
            < (${after.editableVersion ?? 0}::integer, ${after.ref.revisionId}::uuid)
        `);
      }
      const rows = (await execute(sql`
        SELECT r.id, r.editable_version, ${effectiveAcceptance},
               ${utcTimestamp(sql`c.opens_at`)} AS opens_at,
               ${utcTimestamp(sql`c.closes_at`)} AS closes_at,
               ${utcTimestamp(sql`r.published_at`)} AS published_at
        FROM ${schema}.revision r
        JOIN ${schema}.collection c
          ON (c.tenant_id, c.form_id, c.revision_id) = (r.tenant_id, r.form_id, r.id)
        WHERE ${and(filters)}
        ORDER BY COALESCE(r.editable_version, 0) DESC, r.id DESC
        LIMIT ${limit}
      `)) as readonly {
        id: string;
        editable_version: number | null;
        published_at: string | null;
        opens_at: string | null;
        closes_at: string | null;
        acceptance: Acceptance;
      }[];

      return rows.map((row): RevisionSummary => ({
        ref: { id: formId, revisionId: row.id },
        editableVersion: row.editable_version,
        publishedAt: row.published_at,
        ...(row.opens_at && { opensAt: row.opens_at }),
        ...(row.closes_at && { closesAt: row.closes_at }),
        acceptance: row.acceptance,
      }));
    },

    async getPublished(tenantId, key) {
      const row = await one<RevisionRow>(sql`
        SELECT r.form_id, r.id, r.definition, r.policy, ${effectiveAcceptance}
        FROM ${schema}.form f
        JOIN ${schema}.revision r ON (r.tenant_id, r.form_id, r.id) = (f.tenant_id, f.id, f.published_revision_id)
        JOIN ${schema}.collection c ON (c.tenant_id, c.form_id, c.revision_id) = (r.tenant_id, r.form_id, r.id)
        WHERE f.tenant_id = ${tenantId} AND f.key = ${key} AND f.archived_at IS NULL
      `);
      if (!row) return null;

      return revisionOf(row);
    },

    async readRevision(tenantId, ref, lock) {
      // Evaluate the time window after the shared lock is acquired, including
      // when an administrator's change made the writer wait.
      const locking = lock ? sql`FOR SHARE OF c` : sql``;
      const row = await one<RevisionRow>(sql`
        WITH selected AS MATERIALIZED (
          SELECT r.form_id,r.id,r.definition,r.policy,c.acceptance,c.opens_at,c.closes_at
          FROM ${schema}.revision r
          JOIN ${schema}.collection c ON (c.tenant_id,c.form_id,c.revision_id)=(r.tenant_id,r.form_id,r.id)
          WHERE r.tenant_id=${tenantId} AND r.form_id=${ref.id} AND r.id=${ref.revisionId}
          ${locking}
        )
        SELECT c.form_id,c.id,c.definition,c.policy,${effectiveAcceptance}
        FROM selected c
      `);
      if (!row) return null;

      return revisionOf(row);
    },

    async setAcceptance(tenantId, ref, acceptance) {
      const row = await one(sql`
        UPDATE ${schema}.collection SET acceptance = ${acceptance}
        WHERE tenant_id = ${tenantId} AND form_id = ${ref.id} AND revision_id = ${ref.revisionId}
        RETURNING revision_id
      `);
      return row !== undefined;
    },

    async lockRequest(scope, key) {
      const lock = JSON.stringify(["forms/receipt/v1", scope.tenantId, scope.collectorId, key]);
      await execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    },

    async checkSubmissionDeadline(expiresAt, receiptSeconds) {
      const row = await one<{ status: "active" | "expired" | "too_far" }>(sql`
        WITH timing AS (SELECT EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS now_ms)
        SELECT CASE
          WHEN ${expiresAt}::numeric <= now_ms THEN 'expired'
          WHEN ${expiresAt}::numeric > now_ms + ${receiptSeconds}::numeric * 1000 THEN 'too_far'
          ELSE 'active'
        END AS status
        FROM timing
      `);
      if (!row) invariantFailed("Could not read the Forms PostgreSQL clock.");
      return row.status;
    },

    async deleteExpiredReceipts(tenantId, limit) {
      const deleted = await execute(sql`
        WITH expired AS (
          SELECT collector_id, key
          FROM ${schema}.receipt
          WHERE tenant_id = ${tenantId} AND expires_at <= statement_timestamp()
          ORDER BY expires_at, collector_id, key
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM ${schema}.receipt AS receipt
        USING expired
        WHERE receipt.tenant_id = ${tenantId}
          AND receipt.collector_id = expired.collector_id
          AND receipt.key = expired.key
        RETURNING receipt.key
      `);
      return deleted.length;
    },

    async findReceipt(scope, key) {
      const row = await one<{
        fingerprint: string | null;
        submission_id: string | null;
        version: number | null;
        status: Receipt["status"] | null;
        outcome_id: string | null;
        checkpoint_step_id: string | null;
      }>(sql`
        SELECT fingerprint, submission_id, version, status, outcome_id, checkpoint_step_id
        FROM ${schema}.receipt
        WHERE tenant_id = ${scope.tenantId} AND collector_id = ${scope.collectorId} AND key = ${key}
          AND expires_at > clock_timestamp()
      `);
      if (!row) return null;
      if (row.submission_id === null) return "erased";
      if (row.fingerprint === null || row.version === null || row.status === null) {
        invariantFailed("Stored forms receipt is missing required metadata.");
      }

      return {
        fingerprint: row.fingerprint,
        receipt: {
          status: row.status,
          submission: { id: row.submission_id, version: row.version },
          ...(row.outcome_id !== null && { outcomeId: row.outcome_id }),
          ...(row.checkpoint_step_id !== null && { checkpointStepId: row.checkpoint_step_id }),
        },
      };
    },

    async writeReceipt(scope, key, record, seconds) {
      const row = await one(sql`
        INSERT INTO ${schema}.receipt (
          tenant_id, collector_id, key, fingerprint, submission_id, version,
          status, expires_at, outcome_id, checkpoint_step_id
        )
        VALUES (
          ${scope.tenantId}, ${scope.collectorId}, ${key}, ${record.fingerprint},
          ${record.receipt.submission.id}, ${record.receipt.submission.version}, ${record.receipt.status},
          clock_timestamp() + (${seconds}::double precision * interval '1 second'),
          ${record.receipt.outcomeId ?? null}, ${record.receipt.checkpointStepId ?? null}
        )
        ON CONFLICT (tenant_id, collector_id, key) DO UPDATE
        SET fingerprint = excluded.fingerprint,
            submission_id = excluded.submission_id,
            version = excluded.version,
            status = excluded.status,
            expires_at = excluded.expires_at,
            outcome_id = excluded.outcome_id,
            checkpoint_step_id = excluded.checkpoint_step_id
        WHERE ${schema}.receipt.expires_at <= clock_timestamp()
        RETURNING key
      `);

      if (!row) {
        invariantFailed("An unexpired forms receipt already exists for this request.");
      }
    },

    async writeAmendment(scope, previousId, nextId) {
      const row = await one(sql`
        INSERT INTO ${schema}.submission_amendment (tenant_id, collector_id, previous_id, next_id)
        VALUES (${scope.tenantId}, ${scope.collectorId}, ${previousId}, ${nextId})
        ON CONFLICT (tenant_id, previous_id) DO NOTHING
        RETURNING next_id
      `);
      return row !== undefined;
    },

    async readLineageForReview(tenantId, submissionId) {
      const row = await one<{ previous_id: string | null; next_id: string | null }>(sql`
        SELECT prior.previous_id, following.next_id
        FROM ${schema}.submission AS s
        LEFT JOIN ${schema}.submission_amendment AS prior
          ON prior.tenant_id = s.tenant_id AND prior.next_id = s.id
        LEFT JOIN ${schema}.submission_amendment AS following
          ON following.tenant_id = s.tenant_id AND following.previous_id = s.id
        WHERE s.tenant_id = ${tenantId} AND s.id = ${submissionId}
      `);
      if (!row) return null;

      return { previousSubmissionId: row.previous_id, nextSubmissionId: row.next_id };
    },

    async writeCheckpoint(tenantId, submission, checkpoint) {
      const row = await one(sql`
        INSERT INTO ${schema}.submission_checkpoint (
          tenant_id, submission_id, step_id, submission_version, step_ids, answers
        )
        VALUES (
          ${tenantId}, ${submission.id}, ${checkpoint.stepId}, ${submission.version},
          ${jsonb(checkpoint.stepIds)}, ${jsonb(checkpoint.answers)}
        )
        ON CONFLICT (tenant_id, submission_id, step_id) DO NOTHING
        RETURNING step_id
      `);
      return row !== undefined;
    },

    async readCheckpointForReview(tenantId, submissionId, stepId) {
      const row = await one<{
        form_id: string;
        revision_id: string;
        submission_version: number;
        step_ids: readonly string[];
        answers: Answers;
        captured_at: string;
      }>(sql`
        SELECT s.form_id, s.revision_id, c.submission_version, c.step_ids, c.answers,
               ${utcTimestamp(sql`c.captured_at`)} AS captured_at
        FROM ${schema}.submission_checkpoint AS c
        JOIN ${schema}.submission AS s
          ON s.tenant_id = c.tenant_id AND s.id = c.submission_id
        WHERE c.tenant_id = ${tenantId} AND c.submission_id = ${submissionId} AND c.step_id = ${stepId}
      `);
      if (!row) return null;

      return {
        stepId,
        submission: { id: submissionId, version: row.submission_version },
        form: { id: row.form_id, revisionId: row.revision_id },
        answers: row.answers,
        stepIds: row.step_ids,
        capturedAt: row.captured_at,
      };
    },

    async readSubmission(scope, id, lock) {
      const statement = sql`
        SELECT id, form_id, revision_id, version, status, answers, context, outcome_id, amends_submission_id,superseded,migrated_from_id
        FROM ${schema}.submission
        WHERE tenant_id = ${scope.tenantId} AND collector_id = ${scope.collectorId} AND id = ${id}
      `;
      const row = await one<SubmissionRow>(lock ? sql`${statement} FOR UPDATE` : statement);
      return row ? submissionOf(row) : null;
    },

    async readSubmissionWithRevision(scope, id) {
      const row = await one<SubmissionRow & { definition: Definition; acceptance: Acceptance }>(sql`
        SELECT s.id, s.form_id, s.revision_id, s.version, s.status, s.answers, s.context,
               s.outcome_id, s.amends_submission_id,s.superseded,s.migrated_from_id, r.definition, ${effectiveAcceptance}
        FROM ${schema}.submission AS s
        JOIN ${schema}.revision AS r
          ON r.tenant_id = s.tenant_id AND r.form_id = s.form_id AND r.id = s.revision_id
        JOIN ${schema}.collection AS c
          ON c.tenant_id = s.tenant_id AND c.form_id = s.form_id AND c.revision_id = s.revision_id
        WHERE s.tenant_id = ${scope.tenantId} AND s.collector_id = ${scope.collectorId}
          AND s.id = ${id}
      `);
      if (!row) return null;

      const submission = submissionOf(row);
      return {
        submission,
        revision: {
          ref: submission.form,
          definition: row.definition,
          acceptance: row.acceptance,
        },
      };
    },

    async readSubmissionFunnel(tenantId, input) {
      const { form, ...window } = input;
      const filters = { formId: form.id, revisionId: form.revisionId, ...window };
      const predicates = and(submissionPredicates(schema, tenantId, filters));
      const row = await one<{
        started: string;
        drafts: string;
        finalized: string;
        checkpoints: SubmissionFunnel["checkpoints"];
        outcomes: SubmissionFunnel["outcomes"];
      }>(sql`
        WITH cohort AS MATERIALIZED (
          SELECT s.id, s.status, s.outcome_id
          FROM ${schema}.submission AS s
          WHERE ${predicates}
        ),
        submission_counts AS (
          SELECT count(*)::text AS started,
                 count(*) FILTER (WHERE status = 'draft')::text AS drafts,
                 count(*) FILTER (WHERE status = 'finalized')::text AS finalized
          FROM cohort
        ),
        checkpoint_counts AS (
          SELECT c.step_id,
                 count(*) AS captured,
                 count(*) FILTER (WHERE s.status = 'finalized') AS finalized
          FROM cohort AS s
          JOIN ${schema}.submission_checkpoint AS c
            ON c.tenant_id = ${tenantId} AND c.submission_id = s.id
          GROUP BY c.step_id
        ),
        outcome_counts AS (
          SELECT outcome_id, count(*) AS finalized
          FROM cohort
          WHERE status = 'finalized'
          GROUP BY outcome_id
        )
        SELECT totals.started, totals.drafts, totals.finalized,
               coalesce((
                 SELECT jsonb_agg(
                   jsonb_build_object('stepId', step_id, 'captured', captured, 'finalized', finalized)
                   ORDER BY step_id COLLATE "C"
                 )
                 FROM checkpoint_counts
               ), '[]'::jsonb) AS checkpoints,
               coalesce((
                 SELECT jsonb_agg(
                   jsonb_build_object('outcomeId', outcome_id, 'finalized', finalized)
                   ORDER BY outcome_id COLLATE "C" NULLS LAST
                 )
                 FROM outcome_counts
               ), '[]'::jsonb) AS outcomes
        FROM ${schema}.revision AS r
        CROSS JOIN submission_counts AS totals
        WHERE r.tenant_id = ${tenantId} AND r.form_id = ${form.id} AND r.id = ${form.revisionId}
      `);
      if (!row) return null;

      return {
        form,
        started: Number(row.started),
        drafts: Number(row.drafts),
        finalized: Number(row.finalized),
        checkpoints: row.checkpoints,
        outcomes: row.outcomes,
      };
    },

    async querySubmissions(tenantId, input) {
      const rows = (await execute(
        reviewStatement(schema, tenantId, input),
      )) as readonly (SubmissionSummaryRow & {
        answers: Answers;
        version: number;
        finalized_at: string | null;
      })[];
      if (rows[0]?.id === null)
        throw new FormsError("STALE_REVISION", "The review cursor row changed. Restart the query.");
      return rows.map((row) => ({
        ...submissionSummaryOf(row),
        version: row.version,
        finalizedAt: row.finalized_at,
        answers: row.answers,
      }));
    },

    async aggregateSubmissions(tenantId, filters, measure) {
      const row = await one<{
        total: string;
        finalized: string;
        timed: string;
        mean_ms: number | null;
        measured: string;
        total_amount: string | null;
        minimum: string | null;
        maximum: string | null;
        mean: string | null;
      }>(aggregateStatement(schema, tenantId, filters, measure));
      if (!row) invariantFailed("The aggregate returned no row.");
      return {
        total: Number(row.total),
        finalized: Number(row.finalized),
        timed: Number(row.timed),
        averageCompletionMs: row.mean_ms,
        ...(measure && {
          values: {
            count: Number(row.measured),
            sum: row.total_amount,
            min: row.minimum,
            max: row.maximum,
            average: row.mean,
          },
        }),
      };
    },

    async listSubmissions(tenantId, input) {
      const statement = sql`
        SELECT s.id, s.form_id, s.revision_id, s.status, s.outcome_id,
               ${utcTimestamp(sql`s.created_at`)} AS created_at
        FROM ${schema}.submission AS s
        WHERE ${and(submissionPredicates(schema, tenantId, input.filters, input.after))}
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT ${input.limit}
      `;
      const rows = (await execute(statement)) as readonly SubmissionSummaryRow[];
      return rows.map(submissionSummaryOf);
    },

    async listCollectorSubmissions(scope, input) {
      const { formId, status, after, limit } = input;
      const predicates = [
        sql`s.tenant_id = ${scope.tenantId}`,
        sql`s.form_id = ${formId}`,
        sql`s.collector_id = ${scope.collectorId}`,
        sql`NOT s.superseded`,
      ];
      if (status !== undefined) predicates.push(sql`s.status = ${status}`);
      if (after) {
        predicates.push(
          sql`(s.last_saved_at, s.id) < (${after.lastSavedAt}::timestamptz, ${after.id}::uuid)`,
        );
      }

      const rows = (await execute(sql`
        SELECT s.id, s.form_id, s.revision_id, s.version, s.status, s.outcome_id,
               ${utcTimestamp(sql`s.created_at`)} AS created_at,
               ${utcTimestamp(sql`s.last_saved_at`)} AS last_saved_at
        FROM ${schema}.submission AS s
        WHERE ${and(predicates)}
        ORDER BY s.last_saved_at DESC, s.id DESC
        LIMIT ${limit}
      `)) as readonly (SubmissionSummaryRow & { version: number; last_saved_at: string })[];
      return rows.map((row) => {
        const { id, ...summary } = submissionSummaryOf(row);
        return { ...summary, ref: { id, version: row.version }, lastSavedAt: row.last_saved_at };
      });
    },

    async listSubmissionsForExport(tenantId, input, projection) {
      const rows = (await execute(
        exportPageStatement(schema, tenantId, input, projection),
      )) as readonly (SubmissionSummaryRow &
        SubmissionRow & { private_scores: PrivateScores | null })[];

      return rows.map((row): SubmissionExportRow => ({
        ...submissionSummaryOf(row),
        version: row.version,
        answers: row.answers,
        ...(row.context && { context: row.context }),
        ...(projection.includePrivateScores && { privateScores: row.private_scores ?? {} }),
      }));
    },

    async readSubmissionForReview(tenantId, id) {
      const row = await one<SubmissionRow & { private_scores: PrivateScores | null }>(sql`
        SELECT s.id, s.form_id, s.revision_id, s.version, s.status, s.answers, s.context, s.outcome_id,
               s.amends_submission_id,s.superseded,s.migrated_from_id, score.scores AS private_scores
        FROM ${schema}.submission AS s
        LEFT JOIN ${schema}.submission_score AS score
          ON score.tenant_id = s.tenant_id AND score.submission_id = s.id
        WHERE s.tenant_id = ${tenantId} AND s.id = ${id}
      `);
      if (!row) return null;

      return { ...submissionOf(row), privateScores: row.private_scores ?? {} };
    },

    async hasOtherFinalizedResponse(scope, formId, submissionId) {
      await lockAcceptance(
        ["forms/single-response/v1", scope.tenantId, formId, scope.collectorId],
        "The single-response policy requires READ COMMITTED.",
      );

      // A fresh statement snapshot sees the winner's commit after waiting for the lock.
      const existing = await one(sql`
        SELECT 1
        FROM ${schema}.submission
        WHERE tenant_id = ${scope.tenantId}
          AND form_id = ${formId}
          AND collector_id = ${scope.collectorId}
          AND status = 'finalized'
          AND id <> ${submissionId}
        LIMIT 1
      `);
      return existing !== undefined;
    },

    async hasCapacityForCollector(scope, formId, submissionId, maxCollectors) {
      await lockAcceptance(
        ["forms/collector-capacity/v1", scope.tenantId, formId],
        "The collector capacity policy requires READ COMMITTED.",
      );

      // The caller has staged its own response. A fresh snapshot sees previous
      // admissions after the advisory lock and reads at most 64 shard rows.
      const capacity = await one<{ available: boolean }>(sql`
        SELECT c.responses > 1 OR (
          SELECT sum(o.collectors) FROM ${schema}.form_occupancy o
          WHERE (o.tenant_id, o.form_id) = (s.tenant_id, s.form_id)
        ) <= ${maxCollectors} AS available
        FROM ${schema}.submission s
        JOIN ${schema}.collector_occupancy c USING (tenant_id, form_id, collector_id)
        WHERE s.tenant_id = ${scope.tenantId} AND s.form_id = ${formId}
          AND s.collector_id = ${scope.collectorId} AND s.id = ${submissionId}
          AND s.status = 'finalized'
      `);
      return capacity?.available === true;
    },

    async eraseSubmission(tenantId, id) {
      const row = await one<{ id: string }>(sql`
        SELECT id FROM ${schema}.submission
        WHERE tenant_id = ${tenantId} AND id = ${id}
        FOR UPDATE
      `);
      if (!row) return false;

      return (await eraseLockedSubmissions(tenantId, [row.id])) === 1;
    },

    async eraseAbandonedDrafts(tenantId, selector) {
      const { formId, lastSavedBefore, limit } = selector;
      const form = formId === undefined ? sql`` : sql`AND form_id = ${formId}`;
      const rows = (await execute(sql`
        SELECT id, superseded FROM ${schema}.submission
        WHERE tenant_id = ${tenantId} AND status = 'draft'
          AND last_saved_at < ${lastSavedBefore}::timestamptz
          ${form}
        ORDER BY last_saved_at, id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      `)) as readonly EraseCandidate[];

      return eraseBatchCandidates(tenantId, rows);
    },

    async eraseCollectorSubmissions(scope, selector) {
      const { tenantId, collectorId } = scope;
      const { formId, limit } = selector;
      const filters = [sql`tenant_id = ${tenantId}`, sql`collector_id = ${collectorId}`];
      if (formId !== undefined) filters.push(sql`form_id = ${formId}`);
      return eraseBatch(tenantId, and(filters), limit);
    },

    async eraseSubmissionBatch(tenantId, selector) {
      const { formId, createdBefore, limit } = selector;
      const filters = [sql`tenant_id = ${tenantId}`];
      if (formId !== undefined) {
        filters.push(sql`form_id = ${formId}`);
      }
      if (createdBefore !== undefined) {
        filters.push(sql`created_at < ${createdBefore}::timestamptz`);
      }

      return eraseBatch(tenantId, and(filters), limit);
    },

    writeSubmission,
    writeAmendmentDraft(scope, submission, isNew) {
      return writeSubmission(scope, submission, isNew, {});
    },
  };
}
