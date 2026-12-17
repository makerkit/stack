-- Frozen copy of installationSql("text") from the preview release, before the schema became
-- configurable. The upgrade test applies it as an existing install would have. Do not edit.
CREATE SCHEMA forms;

CREATE TABLE forms.installation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  tenant_id_type text NOT NULL,
  schema_version integer NOT NULL
);

INSERT INTO forms.installation (tenant_id_type, schema_version) VALUES ('text', 1);

CREATE TABLE forms.form (
  tenant_id text NOT NULL,
  id uuid NOT NULL,
  key text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  definition jsonb NOT NULL,
  policy jsonb,
  published_revision_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key)
);

CREATE TABLE forms.revision (
  tenant_id text NOT NULL,
  form_id uuid NOT NULL,
  id uuid NOT NULL,
  definition jsonb NOT NULL,
  policy jsonb,
  PRIMARY KEY (tenant_id, form_id, id),
  FOREIGN KEY (tenant_id, form_id) REFERENCES forms.form (tenant_id, id)
);

ALTER TABLE forms.form ADD FOREIGN KEY (tenant_id, id, published_revision_id)
  REFERENCES forms.revision (tenant_id, form_id, id);

CREATE TABLE forms.collection (
  tenant_id text NOT NULL,
  form_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  acceptance text NOT NULL CHECK (acceptance IN ('open', 'closing', 'closed')),
  PRIMARY KEY (tenant_id, form_id, revision_id),
  FOREIGN KEY (tenant_id, form_id, revision_id)
    REFERENCES forms.revision (tenant_id, form_id, id)
);

CREATE TABLE forms.submission (
  tenant_id text NOT NULL,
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
    REFERENCES forms.revision (tenant_id, form_id, id)
);

CREATE INDEX submission_revision_idx ON forms.submission (tenant_id, form_id, revision_id);

CREATE TABLE forms.receipt (
  tenant_id text NOT NULL,
  collector_id text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL,
  submission_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('draft', 'finalized')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, collector_id, key),
  FOREIGN KEY (tenant_id, collector_id, submission_id)
    REFERENCES forms.submission (tenant_id, collector_id, id)
);

CREATE INDEX receipt_expiry_idx ON forms.receipt (expires_at);
CREATE INDEX receipt_submission_idx ON forms.receipt (tenant_id, collector_id, submission_id);

CREATE TABLE forms.submission_score (
  tenant_id text NOT NULL,
  submission_id uuid NOT NULL,
  scores jsonb NOT NULL,
  PRIMARY KEY (tenant_id, submission_id),
  FOREIGN KEY (tenant_id, submission_id)
    REFERENCES forms.submission (tenant_id, id) ON DELETE CASCADE
);


ALTER TABLE forms.submission
  ADD COLUMN created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX submission_review_order_idx
  ON forms.submission (tenant_id, form_id, created_at DESC, id DESC);

CREATE INDEX submission_review_status_order_idx
  ON forms.submission (tenant_id, form_id, status, created_at DESC, id DESC);


ALTER TABLE forms.receipt
  ALTER COLUMN fingerprint DROP NOT NULL,
  ALTER COLUMN submission_id DROP NOT NULL,
  ALTER COLUMN version DROP NOT NULL,
  ALTER COLUMN status DROP NOT NULL,
  ADD CONSTRAINT receipt_metadata_complete CHECK (
    num_nonnulls(fingerprint, submission_id, version, status) IN (0, 4)
  );

CREATE INDEX submission_tenant_time_idx
  ON forms.submission (tenant_id, created_at, id);

CREATE INDEX receipt_erasure_idx
  ON forms.receipt (tenant_id, submission_id) WHERE submission_id IS NOT NULL;


ALTER TABLE forms.revision
  ADD COLUMN editable_version integer CHECK (editable_version > 0),
  ADD COLUMN published_at timestamptz(3),
  ADD COLUMN previous_acceptance text CHECK (previous_acceptance IN ('open', 'closing', 'closed')),
  ADD CONSTRAINT revision_publication_metadata_complete CHECK (
    num_nonnulls(editable_version, published_at, previous_acceptance) IN (0, 3)
  );

CREATE UNIQUE INDEX revision_editable_version_idx
  ON forms.revision (tenant_id, form_id, editable_version)
  WHERE editable_version IS NOT NULL;

CREATE INDEX revision_history_order_idx
  ON forms.revision (tenant_id, form_id, (COALESCE(editable_version, 0)) DESC, id DESC);


CREATE INDEX receipt_tenant_expiry_idx
  ON forms.receipt (tenant_id, expires_at, collector_id, key);


ALTER TABLE forms.submission
  ADD COLUMN context jsonb CHECK (context IS NULL OR jsonb_typeof(context) = 'object');


ALTER TABLE forms.submission
  ADD COLUMN outcome_id text CHECK (outcome_id IS NULL OR status = 'finalized');

ALTER TABLE forms.receipt
  ADD COLUMN outcome_id text,
  ADD CONSTRAINT receipt_outcome_finalized CHECK (
    outcome_id IS NULL OR (submission_id IS NOT NULL AND status = 'finalized')
  );


CREATE TABLE forms.submission_checkpoint (
  tenant_id text NOT NULL,
  submission_id uuid NOT NULL,
  step_id text NOT NULL,
  submission_version integer NOT NULL CHECK (submission_version > 0),
  step_ids jsonb NOT NULL CHECK (jsonb_typeof(step_ids) = 'array'),
  answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  captured_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, submission_id, step_id),
  FOREIGN KEY (tenant_id, submission_id) REFERENCES forms.submission (tenant_id, id)
    ON DELETE CASCADE
);

ALTER TABLE forms.receipt
  ADD COLUMN checkpoint_step_id text,
  ADD CONSTRAINT receipt_checkpoint_draft CHECK (
    checkpoint_step_id IS NULL OR status IS NOT DISTINCT FROM 'draft'
  );


CREATE TABLE forms.submission_amendment (
  tenant_id text NOT NULL,
  collector_id text NOT NULL,
  previous_id uuid NOT NULL,
  next_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, previous_id),
  UNIQUE (tenant_id, next_id),
  CHECK (previous_id <> next_id),
  FOREIGN KEY (tenant_id, collector_id, previous_id)
    REFERENCES forms.submission (tenant_id, collector_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, collector_id, next_id)
    REFERENCES forms.submission (tenant_id, collector_id, id) ON DELETE CASCADE
);


CREATE INDEX submission_review_revision_order_idx
  ON forms.submission (tenant_id, form_id, revision_id, created_at DESC, id DESC);


ALTER TABLE forms.submission
  ADD COLUMN last_saved_at timestamptz(3) NOT NULL DEFAULT statement_timestamp();

CREATE FUNCTION forms.track_submission_save() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.last_saved_at := GREATEST(OLD.last_saved_at, clock_timestamp());
  RETURN NEW;
END;
$$;

CREATE TRIGGER submission_save_activity
  BEFORE UPDATE OF version ON forms.submission
  FOR EACH ROW
  WHEN (OLD.version IS DISTINCT FROM NEW.version)
  EXECUTE FUNCTION forms.track_submission_save();

CREATE INDEX submission_draft_activity_idx
  ON forms.submission (tenant_id, last_saved_at, id)
  WHERE status = 'draft';

CREATE INDEX submission_form_draft_activity_idx
  ON forms.submission (tenant_id, form_id, last_saved_at, id)
  WHERE status = 'draft';


CREATE INDEX submission_finalized_collector_idx
  ON forms.submission (tenant_id, form_id, collector_id, id)
  WHERE status = 'finalized';


CREATE INDEX submission_collector_activity_idx
  ON forms.submission (tenant_id, form_id, collector_id, last_saved_at DESC, id DESC);


ALTER TABLE forms.revision
  ADD COLUMN closed_earlier_revisions boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT revision_cutover_requires_closed CHECK (
    NOT closed_earlier_revisions OR previous_acceptance IS NOT DISTINCT FROM 'closed'
  );


ALTER TABLE forms.submission
  ADD COLUMN amends_submission_id uuid,
  ADD CONSTRAINT submission_amendment_draft_only CHECK (
    amends_submission_id IS NULL OR (status = 'draft' AND amends_submission_id <> id)
  );


CREATE INDEX submission_collector_erasure_idx
  ON forms.submission (tenant_id, collector_id, created_at, id);


CREATE INDEX submission_review_revision_status_order_idx
  ON forms.submission (tenant_id, form_id, revision_id, status, created_at DESC, id DESC);

CREATE INDEX submission_review_outcome_order_idx
  ON forms.submission (tenant_id, form_id, outcome_id, created_at DESC, id DESC)
  WHERE outcome_id IS NOT NULL;

CREATE INDEX submission_review_revision_outcome_order_idx
  ON forms.submission (tenant_id, form_id, revision_id, outcome_id, created_at DESC, id DESC)
  WHERE outcome_id IS NOT NULL;


CREATE TABLE forms.form_occupancy (
  tenant_id text NOT NULL,
  form_id uuid NOT NULL,
  shard integer NOT NULL CHECK (shard BETWEEN 0 AND 63),
  collectors bigint NOT NULL DEFAULT 0 CHECK (collectors >= 0),
  PRIMARY KEY (tenant_id, form_id, shard)
);

CREATE TABLE forms.collector_occupancy (
  tenant_id text NOT NULL,
  form_id uuid NOT NULL,
  collector_id text NOT NULL,
  shard integer GENERATED ALWAYS AS ((hashtextextended(collector_id, 0) & 63)::integer) STORED,
  responses bigint NOT NULL CHECK (responses > 0),
  PRIMARY KEY (tenant_id, form_id, collector_id),
  FOREIGN KEY (tenant_id, form_id, shard) REFERENCES forms.form_occupancy (tenant_id, form_id, shard) ON DELETE CASCADE
);

CREATE FUNCTION forms.track_collector_occupancy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $occupancy$
DECLARE
  item forms.submission%ROWTYPE;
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
    INSERT INTO forms.form_occupancy (tenant_id, form_id, shard)
    VALUES (item.tenant_id, item.form_id, bucket)
    ON CONFLICT (tenant_id, form_id, shard) DO NOTHING;
  END IF;
  PERFORM 1 FROM forms.form_occupancy
    WHERE (tenant_id, form_id, shard) = (item.tenant_id, item.form_id, bucket) FOR UPDATE;

  IF change = 1 THEN
    INSERT INTO forms.collector_occupancy AS c (tenant_id, form_id, collector_id, responses)
    VALUES (item.tenant_id, item.form_id, item.collector_id, 1)
    ON CONFLICT (tenant_id, form_id, collector_id)
    DO UPDATE SET responses = c.responses + 1
    RETURNING responses INTO count_after;
    IF count_after = 1 THEN
      UPDATE forms.form_occupancy SET collectors = collectors + 1
        WHERE (tenant_id, form_id, shard) = (item.tenant_id, item.form_id, bucket);
    END IF;
  ELSE
    DELETE FROM forms.collector_occupancy
      WHERE (tenant_id, form_id, collector_id) = (item.tenant_id, item.form_id, item.collector_id)
        AND responses = 1;
    IF FOUND THEN
      UPDATE forms.form_occupancy SET collectors = collectors - 1
        WHERE (tenant_id, form_id, shard) = (item.tenant_id, item.form_id, bucket);
    ELSE
      UPDATE forms.collector_occupancy SET responses = responses - 1
        WHERE (tenant_id, form_id, collector_id) = (item.tenant_id, item.form_id, item.collector_id);
      IF NOT FOUND THEN RAISE EXCEPTION 'Submission occupancy is missing'; END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$occupancy$;

CREATE TRIGGER submission_collector_occupancy
  AFTER INSERT OR UPDATE OR DELETE ON forms.submission
  FOR EACH ROW EXECUTE FUNCTION forms.track_collector_occupancy();

