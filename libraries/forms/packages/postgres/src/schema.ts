import { FormsError } from "@makerkit/forms";
import { defineMigrations } from "@makerkit/stack-kit/sql";
import type { MigrationSet } from "@makerkit/stack-kit/sql";

export type TenantIdType = "uuid" | "text" | "bigint";

export function assertTenantIdType(type: TenantIdType): void {
  if (type !== "uuid" && type !== "text" && type !== "bigint") {
    throw new FormsError(
      "INVALID_REQUEST",
      "Choose uuid, text, or bigint for forms tenant storage.",
    );
  }
}

function baseInstallationSql(type: TenantIdType): string {
  assertTenantIdType(type);
  return `CREATE TABLE __SCHEMA__.installation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  tenant_id_type text NOT NULL
);

INSERT INTO __SCHEMA__.installation (tenant_id_type) VALUES ('${type}');

CREATE TABLE __SCHEMA__.form (
  tenant_id ${type} NOT NULL,
  id uuid NOT NULL,
  key text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  definition jsonb NOT NULL,
  policy jsonb,
  published_revision_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key)
);

CREATE TABLE __SCHEMA__.revision (
  tenant_id ${type} NOT NULL,
  form_id uuid NOT NULL,
  id uuid NOT NULL,
  definition jsonb NOT NULL,
  policy jsonb,
  PRIMARY KEY (tenant_id, form_id, id),
  FOREIGN KEY (tenant_id, form_id) REFERENCES __SCHEMA__.form (tenant_id, id)
);

ALTER TABLE __SCHEMA__.form ADD FOREIGN KEY (tenant_id, id, published_revision_id)
  REFERENCES __SCHEMA__.revision (tenant_id, form_id, id);

CREATE TABLE __SCHEMA__.collection (
  tenant_id ${type} NOT NULL,
  form_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  acceptance text NOT NULL CHECK (acceptance IN ('open', 'closing', 'closed')),
  PRIMARY KEY (tenant_id, form_id, revision_id),
  FOREIGN KEY (tenant_id, form_id, revision_id)
    REFERENCES __SCHEMA__.revision (tenant_id, form_id, id)
);

CREATE TABLE __SCHEMA__.submission (
  tenant_id ${type} NOT NULL,
  id uuid NOT NULL,
  collector_id text NOT NULL,
  form_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('draft', 'finalized')),
  answers jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, collector_id, id),
  FOREIGN KEY (tenant_id, form_id, revision_id)
    REFERENCES __SCHEMA__.revision (tenant_id, form_id, id)
);

CREATE INDEX submission_revision_idx ON __SCHEMA__.submission (tenant_id, form_id, revision_id);

CREATE TABLE __SCHEMA__.receipt (
  tenant_id ${type} NOT NULL,
  collector_id text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL,
  submission_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('draft', 'finalized')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, collector_id, key),
  FOREIGN KEY (tenant_id, collector_id, submission_id)
    REFERENCES __SCHEMA__.submission (tenant_id, collector_id, id)
);

CREATE INDEX receipt_expiry_idx ON __SCHEMA__.receipt (expires_at);
CREATE INDEX receipt_submission_idx ON __SCHEMA__.receipt (tenant_id, collector_id, submission_id);
`;
}

function privateScoringMigrationSql(type: TenantIdType): string {
  assertTenantIdType(type);
  return `CREATE TABLE __SCHEMA__.submission_score (
  tenant_id ${type} NOT NULL,
  submission_id uuid NOT NULL,
  scores jsonb NOT NULL,
  PRIMARY KEY (tenant_id, submission_id),
  FOREIGN KEY (tenant_id, submission_id)
    REFERENCES __SCHEMA__.submission (tenant_id, id) ON DELETE CASCADE
);

`;
}

function submissionListingMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.submission
  ADD COLUMN created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX submission_review_order_idx
  ON __SCHEMA__.submission (tenant_id, form_id, created_at DESC, id DESC);

CREATE INDEX submission_review_status_order_idx
  ON __SCHEMA__.submission (tenant_id, form_id, status, created_at DESC, id DESC);

`;
}

function submissionErasureMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.receipt
  ALTER COLUMN fingerprint DROP NOT NULL,
  ALTER COLUMN submission_id DROP NOT NULL,
  ALTER COLUMN version DROP NOT NULL,
  ALTER COLUMN status DROP NOT NULL,
  ADD CONSTRAINT receipt_metadata_complete CHECK (
    num_nonnulls(fingerprint, submission_id, version, status) IN (0, 4)
  );

CREATE INDEX submission_tenant_time_idx
  ON __SCHEMA__.submission (tenant_id, created_at, id);

CREATE INDEX receipt_erasure_idx
  ON __SCHEMA__.receipt (tenant_id, submission_id) WHERE submission_id IS NOT NULL;

`;
}

function publicationHistoryMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.revision
  ADD COLUMN editable_version integer CHECK (editable_version > 0),
  ADD COLUMN published_at timestamptz(3),
  ADD COLUMN previous_acceptance text CHECK (previous_acceptance IN ('open', 'closing', 'closed')),
  ADD CONSTRAINT revision_publication_metadata_complete CHECK (
    num_nonnulls(editable_version, published_at, previous_acceptance) IN (0, 3)
  );

CREATE UNIQUE INDEX revision_editable_version_idx
  ON __SCHEMA__.revision (tenant_id, form_id, editable_version)
  WHERE editable_version IS NOT NULL;

CREATE INDEX revision_history_order_idx
  ON __SCHEMA__.revision (tenant_id, form_id, (COALESCE(editable_version, 0)) DESC, id DESC);

`;
}

function receiptCleanupMigrationSql(): string {
  return `CREATE INDEX receipt_tenant_expiry_idx
  ON __SCHEMA__.receipt (tenant_id, expires_at, collector_id, key);

`;
}

function submissionContextMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.submission
  ADD COLUMN context jsonb CHECK (context IS NULL OR jsonb_typeof(context) = 'object');

`;
}

function submissionOutcomeMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.submission
  ADD COLUMN outcome_id text CHECK (outcome_id IS NULL OR status = 'finalized');

ALTER TABLE __SCHEMA__.receipt
  ADD COLUMN outcome_id text,
  ADD CONSTRAINT receipt_outcome_finalized CHECK (
    outcome_id IS NULL OR (submission_id IS NOT NULL AND status = 'finalized')
  );

`;
}

function submissionCheckpointMigrationSql(type: TenantIdType): string {
  assertTenantIdType(type);

  return `CREATE TABLE __SCHEMA__.submission_checkpoint (
  tenant_id ${type} NOT NULL,
  submission_id uuid NOT NULL,
  step_id text NOT NULL,
  submission_version integer NOT NULL CHECK (submission_version > 0),
  step_ids jsonb NOT NULL CHECK (jsonb_typeof(step_ids) = 'array'),
  answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  captured_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, submission_id, step_id),
  FOREIGN KEY (tenant_id, submission_id) REFERENCES __SCHEMA__.submission (tenant_id, id)
    ON DELETE CASCADE
);

ALTER TABLE __SCHEMA__.receipt
  ADD COLUMN checkpoint_step_id text,
  ADD CONSTRAINT receipt_checkpoint_draft CHECK (
    checkpoint_step_id IS NULL OR status IS NOT DISTINCT FROM 'draft'
  );

`;
}

function submissionAmendmentMigrationSql(type: TenantIdType): string {
  assertTenantIdType(type);

  return `CREATE TABLE __SCHEMA__.submission_amendment (
  tenant_id ${type} NOT NULL,
  collector_id text NOT NULL,
  previous_id uuid NOT NULL,
  next_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, previous_id),
  UNIQUE (tenant_id, next_id),
  CHECK (previous_id <> next_id),
  FOREIGN KEY (tenant_id, collector_id, previous_id)
    REFERENCES __SCHEMA__.submission (tenant_id, collector_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, collector_id, next_id)
    REFERENCES __SCHEMA__.submission (tenant_id, collector_id, id) ON DELETE CASCADE
);

`;
}

function submissionRevisionReviewMigrationSql(): string {
  return `CREATE INDEX submission_review_revision_order_idx
  ON __SCHEMA__.submission (tenant_id, form_id, revision_id, created_at DESC, id DESC);

`;
}

function draftActivityMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.submission
  ADD COLUMN last_saved_at timestamptz(3) NOT NULL DEFAULT statement_timestamp();

CREATE FUNCTION __SCHEMA__.track_submission_save() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.last_saved_at := GREATEST(OLD.last_saved_at, clock_timestamp());
  RETURN NEW;
END;
$$;

CREATE TRIGGER submission_save_activity
  BEFORE UPDATE OF version ON __SCHEMA__.submission
  FOR EACH ROW
  WHEN (OLD.version IS DISTINCT FROM NEW.version)
  EXECUTE FUNCTION __SCHEMA__.track_submission_save();

CREATE INDEX submission_draft_activity_idx
  ON __SCHEMA__.submission (tenant_id, last_saved_at, id)
  WHERE status = 'draft';

CREATE INDEX submission_form_draft_activity_idx
  ON __SCHEMA__.submission (tenant_id, form_id, last_saved_at, id)
  WHERE status = 'draft';

`;
}

function finalizedResponseLookupMigrationSql(): string {
  return `CREATE INDEX submission_finalized_collector_idx
  ON __SCHEMA__.submission (tenant_id, form_id, collector_id, id)
  WHERE status = 'finalized';

`;
}

function collectorHistoryMigrationSql(): string {
  return `CREATE INDEX submission_collector_activity_idx
  ON __SCHEMA__.submission (tenant_id, form_id, collector_id, last_saved_at DESC, id DESC);

`;
}

function publicationCutoverMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.revision
  ADD COLUMN closed_earlier_revisions boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT revision_cutover_requires_closed CHECK (
    NOT closed_earlier_revisions OR previous_acceptance IS NOT DISTINCT FROM 'closed'
  );

`;
}

function amendmentDraftMigrationSql(): string {
  return `ALTER TABLE __SCHEMA__.submission
  ADD COLUMN amends_submission_id uuid,
  ADD CONSTRAINT submission_amendment_draft_only CHECK (
    amends_submission_id IS NULL OR (status = 'draft' AND amends_submission_id <> id)
  );

`;
}

function collectorErasureMigrationSql(): string {
  return `CREATE INDEX submission_collector_erasure_idx
  ON __SCHEMA__.submission (tenant_id, collector_id, created_at, id);

`;
}

function submissionRevisionStatusReviewMigrationSql(): string {
  return `CREATE INDEX submission_review_revision_status_order_idx
  ON __SCHEMA__.submission (tenant_id, form_id, revision_id, status, created_at DESC, id DESC);

CREATE INDEX submission_review_outcome_order_idx
  ON __SCHEMA__.submission (tenant_id, form_id, outcome_id, created_at DESC, id DESC)
  WHERE outcome_id IS NOT NULL;

CREATE INDEX submission_review_revision_outcome_order_idx
  ON __SCHEMA__.submission (tenant_id, form_id, revision_id, outcome_id, created_at DESC, id DESC)
  WHERE outcome_id IS NOT NULL;

`;
}

function collectorOccupancySql(type: TenantIdType): string {
  return `CREATE TABLE __SCHEMA__.form_occupancy (
  tenant_id ${type} NOT NULL,
  form_id uuid NOT NULL,
  shard integer NOT NULL CHECK (shard BETWEEN 0 AND 63),
  collectors bigint NOT NULL DEFAULT 0 CHECK (collectors >= 0),
  PRIMARY KEY (tenant_id, form_id, shard)
);

CREATE TABLE __SCHEMA__.collector_occupancy (
  tenant_id ${type} NOT NULL,
  form_id uuid NOT NULL,
  collector_id text NOT NULL,
  shard integer GENERATED ALWAYS AS ((hashtextextended(collector_id, 0) & 63)::integer) STORED,
  responses bigint NOT NULL CHECK (responses > 0),
  PRIMARY KEY (tenant_id, form_id, collector_id),
  FOREIGN KEY (tenant_id, form_id, shard) REFERENCES __SCHEMA__.form_occupancy (tenant_id, form_id, shard) ON DELETE CASCADE
);

CREATE FUNCTION __SCHEMA__.track_collector_occupancy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $occupancy$
DECLARE
  item __SCHEMA__.submission%ROWTYPE;
  change integer;
  count_after bigint;
  bucket integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'finalized' THEN RETURN NULL; END IF;
    item := OLD;
    change := -1;
  ELSE
    IF TG_OP = 'UPDATE' THEN
      IF (NEW.tenant_id, NEW.form_id, NEW.collector_id) IS DISTINCT FROM
         (OLD.tenant_id, OLD.form_id, OLD.collector_id) THEN
        RAISE EXCEPTION 'Submission occupancy identity is immutable' USING ERRCODE = '23514';
      END IF;
      IF OLD.status = NEW.status THEN RETURN NULL; END IF;
    END IF;
    item := NEW;
    change := CASE WHEN NEW.status = 'finalized' THEN 1 ELSE -1 END;
    IF TG_OP = 'INSERT' AND change = -1 THEN RETURN NULL; END IF;
  END IF;

  -- Ordinary finalizations lock only the collector's shard.
  bucket := (hashtextextended(item.collector_id, 0) & 63)::integer;
  IF change = 1 THEN
    INSERT INTO __SCHEMA__.form_occupancy (tenant_id, form_id, shard)
    VALUES (item.tenant_id, item.form_id, bucket)
    ON CONFLICT (tenant_id, form_id, shard) DO NOTHING;
  END IF;
  PERFORM 1 FROM __SCHEMA__.form_occupancy
    WHERE (tenant_id, form_id, shard) = (item.tenant_id, item.form_id, bucket) FOR UPDATE;

  IF change = 1 THEN
    INSERT INTO __SCHEMA__.collector_occupancy AS c (tenant_id, form_id, collector_id, responses)
    VALUES (item.tenant_id, item.form_id, item.collector_id, 1)
    ON CONFLICT (tenant_id, form_id, collector_id)
    DO UPDATE SET responses = c.responses + 1
    RETURNING responses INTO count_after;
    IF count_after = 1 THEN
      UPDATE __SCHEMA__.form_occupancy SET collectors = collectors + 1
        WHERE (tenant_id, form_id, shard) = (item.tenant_id, item.form_id, bucket);
    END IF;
  ELSE
    DELETE FROM __SCHEMA__.collector_occupancy
      WHERE (tenant_id, form_id, collector_id) = (item.tenant_id, item.form_id, item.collector_id)
        AND responses = 1;
    IF FOUND THEN
      UPDATE __SCHEMA__.form_occupancy SET collectors = collectors - 1
        WHERE (tenant_id, form_id, shard) = (item.tenant_id, item.form_id, bucket);
    ELSE
      UPDATE __SCHEMA__.collector_occupancy SET responses = responses - 1
        WHERE (tenant_id, form_id, collector_id) = (item.tenant_id, item.form_id, item.collector_id);
      IF NOT FOUND THEN RAISE EXCEPTION 'Submission occupancy is missing'; END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$occupancy$;

CREATE TRIGGER submission_collector_occupancy
  AFTER INSERT OR UPDATE OR DELETE ON __SCHEMA__.submission
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.track_collector_occupancy();

`;
}

function installationSql(type: TenantIdType): string {
  return [
    baseInstallationSql(type),
    privateScoringMigrationSql(type),
    submissionListingMigrationSql(),
    submissionErasureMigrationSql(),
    publicationHistoryMigrationSql(),
    receiptCleanupMigrationSql(),
    submissionContextMigrationSql(),
    submissionOutcomeMigrationSql(),
    submissionCheckpointMigrationSql(type),
    submissionAmendmentMigrationSql(type),
    submissionRevisionReviewMigrationSql(),
    draftActivityMigrationSql(),
    finalizedResponseLookupMigrationSql(),
    collectorHistoryMigrationSql(),
    publicationCutoverMigrationSql(),
    amendmentDraftMigrationSql(),
    collectorErasureMigrationSql(),
    submissionRevisionStatusReviewMigrationSql(),
    collectorOccupancySql(type),
    previewToV1Sql(type),
  ].join("\n");
}

const lifecycleSql = `ALTER TABLE __SCHEMA__.form
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN purging boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT purging_requires_archive CHECK (NOT purging OR archived_at IS NOT NULL);

ALTER TABLE __SCHEMA__.submission
  ADD COLUMN superseded boolean NOT NULL DEFAULT false,
  ADD COLUMN migrated_from_id uuid,
  ADD CONSTRAINT superseded_draft_only CHECK (NOT superseded OR status = 'draft'),
  ADD CONSTRAINT migration_source FOREIGN KEY (tenant_id, collector_id, migrated_from_id)
    REFERENCES __SCHEMA__.submission (tenant_id, collector_id, id)
    ON DELETE SET NULL (migrated_from_id);

CREATE UNIQUE INDEX submission_successor_idx
  ON __SCHEMA__.submission (tenant_id, collector_id, migrated_from_id)
  WHERE migrated_from_id IS NOT NULL;

ALTER TABLE __SCHEMA__.collection
  ADD COLUMN opens_at timestamptz,
  ADD COLUMN closes_at timestamptz,
  ADD CONSTRAINT collection_window_order CHECK (opens_at < closes_at);

CREATE INDEX form_archived_key_idx ON __SCHEMA__.form (tenant_id, key)
  WHERE archived_at IS NOT NULL;
`;

// Historical drafts have no reliable completion time. Do not infer one from creation or activity.
const completionSql = `ALTER TABLE __SCHEMA__.submission
  ADD COLUMN finalized_at timestamptz(3);

CREATE FUNCTION __SCHEMA__.track_finalization() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'finalized' AND (TG_OP='INSERT' OR OLD.status='draft') THEN
    NEW.finalized_at := GREATEST(NEW.created_at, clock_timestamp());
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER submission_finalization
  BEFORE INSERT OR UPDATE OF status ON __SCHEMA__.submission
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.track_finalization();

CREATE INDEX submission_form_finalized_idx
  ON __SCHEMA__.submission (tenant_id,form_id,finalized_at DESC NULLS LAST,id DESC);
`;

// Both installation paths use the same DDL. The untracked preview already has
// the tables and occupancy triggers at the start of installationSql.
export function previewToV1Sql(type: TenantIdType): string {
  assertTenantIdType(type);
  const librarySql = `CREATE TABLE __SCHEMA__.field_library (
  tenant_id ${type} NOT NULL,
  key text COLLATE "C" NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  entry jsonb NOT NULL,
  PRIMARY KEY (tenant_id, key, version)
);
`;
  return [lifecycleSql, completionSql, librarySql].join("\n");
}

function defineFormsMigrations(type: TenantIdType): MigrationSet {
  return defineMigrations({
    namespace: "forms",
    defaultSchema: "forms",
    migrations: [{ version: 1, name: "0001_init", sql: installationSql(type) }],
  });
}

// One set per tenant column type, built once so every call returns the same frozen object.
const migrationSets: Record<TenantIdType, MigrationSet> = {
  uuid: defineFormsMigrations("uuid"),
  text: defineFormsMigrations("text"),
  bigint: defineFormsMigrations("bigint"),
};

/**
 * The Forms migrations for the tenant column type the installation uses. Pass them to
 * `migrate` from `@makerkit/stack-kit/sql`; the schema defaults to `forms`. Keep the same
 * tenant type for the lifetime of the installation: the checksums differ per type.
 *
 * @throws `FormsError` `INVALID_REQUEST` for an unknown tenant type.
 */
export function formsMigrations(tenantIdType: TenantIdType): MigrationSet {
  assertTenantIdType(tenantIdType);
  return migrationSets[tenantIdType];
}
