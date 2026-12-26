/** Version one remains installable. Existing messages get one baseline event. */
export const lifecycleMigration = {
  version: 2,
  name: "0002_message_lifecycle",
  sql: `
ALTER TABLE __SCHEMA__.message
  ALTER COLUMN event_key DROP NOT NULL,
  ADD COLUMN schedule_key text,
  ADD COLUMN schedule_version bigint,
  ADD COLUMN replaced_by_id text,
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN skip_reason text,
  ADD COLUMN receipt_status text,
  ADD COLUMN receipt_at timestamptz,
  ADD COLUMN changed_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  DROP CONSTRAINT message_status_check,
  DROP CONSTRAINT message_lease_check,
  DROP CONSTRAINT message_attempt_check,
  ADD CONSTRAINT lifecycle_status CHECK (status IN
    ('pending','checking','sending','sent','failed','unknown','cancelled','expired','skipped')),
  ADD CONSTRAINT lifecycle_lease CHECK ((status IN ('checking','sending')) = (lease IS NOT NULL)),
  ADD CONSTRAINT lifecycle_attempt CHECK (attempts >= 0 AND
    (attempts > 0 OR status NOT IN ('sending','sent','failed','unknown'))),
  ADD CONSTRAINT lifecycle_schedule CHECK (
    (event_key IS NOT NULL AND schedule_key IS NULL AND schedule_version IS NULL AND replaced_by_id IS NULL)
    OR (event_key IS NULL AND schedule_key IS NOT NULL AND schedule_version IS NOT NULL
      AND schedule_version BETWEEN 1 AND 9007199254740991)),
  ADD CONSTRAINT lifecycle_deadline CHECK (requested_at IS NULL OR expires_at > requested_at),
  ADD CONSTRAINT lifecycle_skip CHECK ((status='skipped') = (skip_reason IS NOT NULL)),
  ADD CONSTRAINT lifecycle_receipt CHECK (
    (receipt_at IS NULL) = (receipt_status IS NULL) AND
    (receipt_status IS NULL OR (status='sent' AND receipt_status IN ('sent','failed','delivered','read'))));

CREATE INDEX message_current ON __SCHEMA__.message (tenant_id,recipient_id,subject)
  WHERE schedule_key IS NOT NULL AND replaced_by_id IS NULL;
DROP INDEX __SCHEMA__.message_ready;
CREATE INDEX message_due ON __SCHEMA__.message (available_at,tenant_id,id)
  WHERE status IN ('pending','checking','sending');

CREATE TABLE __SCHEMA__.message_event (
  tenant_id text NOT NULL,
  message_id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL,
  occurred_at timestamptz NOT NULL,
  status text NOT NULL,
  attempts integer NOT NULL,
  reason text,
  receipt text,
  next_attempt_at timestamptz,
  replaced_by_id text,
  PRIMARY KEY (tenant_id,message_id,seq),
  FOREIGN KEY (tenant_id,message_id) REFERENCES __SCHEMA__.message(tenant_id,id) ON DELETE CASCADE
);

INSERT INTO __SCHEMA__.message_event
  (tenant_id,message_id,kind,occurred_at,status,attempts,reason,next_attempt_at)
  SELECT tenant_id,id,'migrated',changed_at,status,attempts,last_error_code,
    CASE WHEN status='pending' THEN available_at END FROM __SCHEMA__.message;

-- A single append covers claims, batch changes, receipts and settlements, including rollback.
CREATE FUNCTION __SCHEMA__.record_message_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  kind text;
BEGIN
  kind := CASE
    WHEN TG_OP='INSERT' THEN 'published'
    WHEN NEW.replaced_by_id IS DISTINCT FROM OLD.replaced_by_id THEN 'replaced'
    WHEN NEW.receipt_status IS DISTINCT FROM OLD.receipt_status THEN 'receipt'
    WHEN OLD.status='unknown' THEN 'reconciled'
    WHEN NEW.status='pending' AND OLD.status='checking' THEN 'deferred'
    WHEN NEW.status='pending' THEN 'retry'
    ELSE NEW.status END;
  INSERT INTO __SCHEMA__.message_event
    (tenant_id,message_id,kind,occurred_at,status,attempts,reason,receipt,next_attempt_at,replaced_by_id)
  VALUES (NEW.tenant_id,NEW.id,kind,NEW.changed_at,NEW.status,NEW.attempts,
    CASE WHEN kind='skipped' THEN NEW.skip_reason
         WHEN kind IN ('failed','unknown','retry','reconciled') THEN NEW.last_error_code END,
    NEW.receipt_status,CASE WHEN NEW.status='pending' THEN NEW.available_at END,NEW.replaced_by_id);
  RETURN NULL;
END
$$;
CREATE TRIGGER record_message_event AFTER INSERT OR UPDATE ON __SCHEMA__.message
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.record_message_event();
`,
} as const;
