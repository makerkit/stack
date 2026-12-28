export const initialMigration = {
  version: 1,
  name: "0001_init",
  sql: `
CREATE TABLE __SCHEMA__.message (
  tenant_id text NOT NULL,
  id text NOT NULL,
  recipient_id text NOT NULL,
  event_key text,
  schedule_key text,
  schedule_version bigint,
  replaced_by_id text,
  subject text NOT NULL,
  topic text NOT NULL,
  channel text NOT NULL,
  channels jsonb,
  channel_index integer NOT NULL DEFAULT 0,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  requested_at timestamptz,
  send_at timestamptz NOT NULL,
  available_at timestamptz NOT NULL,
  expires_at timestamptz,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  attempt_base integer NOT NULL DEFAULT 0,
  last_error_code text,
  skip_reason text,
  lease text,
  admitted_at timestamptz,
  frequency_only boolean NOT NULL DEFAULT false,
  limited boolean NOT NULL DEFAULT false,
  mailbox text,
  provider_id text,
  receipt_status text,
  receipt_at timestamptz,
  changed_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  CONSTRAINT message_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT message_event_key UNIQUE (tenant_id, recipient_id, event_key),
  CONSTRAINT message_reference_key UNIQUE (tenant_id, mailbox, provider_id),
  CONSTRAINT message_lease_key UNIQUE (lease),
  CONSTRAINT message_schedule_check CHECK (requested_at IS NULL OR requested_at = send_at),
  CONSTRAINT message_reference_check CHECK (
    (status = 'sent') = (mailbox IS NOT NULL) AND
    (status = 'sent') = (provider_id IS NOT NULL)
  ),
  CONSTRAINT message_error_check CHECK (last_error_code COLLATE "C" ~ '^[A-Z][A-Z0-9_]{0,63}$'
    OR (status='failed' AND last_error_code COLLATE "C" ~ '^PROVIDER_[A-Za-z0-9][A-Za-z0-9_.-]{0,54}$')),
  CONSTRAINT lifecycle_status CHECK (status IN
    ('pending','checking','sending','sent','failed','unknown','cancelled','expired','skipped')),
  CONSTRAINT lifecycle_lease CHECK ((status IN ('checking','sending')) = (lease IS NOT NULL)),
  CONSTRAINT lifecycle_attempt CHECK (attempts >= 0 AND
    (attempts > 0 OR status NOT IN ('sending','sent','failed','unknown'))),
  CONSTRAINT lifecycle_schedule CHECK (
    (event_key IS NOT NULL AND schedule_key IS NULL AND schedule_version IS NULL AND replaced_by_id IS NULL)
    OR (event_key IS NULL AND schedule_key IS NOT NULL AND schedule_version IS NOT NULL
      AND schedule_version BETWEEN 1 AND 9007199254740991)),
  CONSTRAINT lifecycle_deadline CHECK (requested_at IS NULL OR expires_at > requested_at),
  CONSTRAINT lifecycle_skip CHECK ((status='skipped') = (skip_reason IS NOT NULL)),
  CONSTRAINT lifecycle_receipt CHECK (
    (receipt_at IS NULL) = (receipt_status IS NULL) AND
    (receipt_status IS NULL OR (status='sent' AND receipt_status IN ('sent','failed','delivered','read')))),
  CONSTRAINT message_route CHECK (
    (channels IS NULL AND channel_index = 0)
    OR (channels IS NOT NULL AND jsonb_typeof(channels) = 'array'
      AND jsonb_array_length(channels) BETWEEN 1 AND 10
      AND channel_index BETWEEN 0 AND jsonb_array_length(channels) - 1
      AND (channels ->> channel_index) IS NOT DISTINCT FROM channel)),
  CONSTRAINT message_attempt_base CHECK (attempt_base BETWEEN 0 AND attempts)
);
CREATE INDEX message_history ON __SCHEMA__.message (tenant_id, subject, send_at DESC, id DESC);
CREATE INDEX message_current ON __SCHEMA__.message (tenant_id,recipient_id,subject)
  WHERE schedule_key IS NOT NULL AND replaced_by_id IS NULL;
CREATE INDEX message_due ON __SCHEMA__.message (available_at,tenant_id,id)
  WHERE status IN ('pending','checking','sending');
CREATE INDEX message_frequency ON __SCHEMA__.message (tenant_id, recipient_id, admitted_at DESC)
  WHERE status IN ('sending','sent','unknown');
CREATE INDEX message_issues ON __SCHEMA__.message (tenant_id, send_at DESC, id DESC)
  WHERE status IN ('failed','unknown','sending') OR receipt_status='failed';

CREATE TABLE __SCHEMA__.message_event (
  tenant_id text NOT NULL,
  message_id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL,
  occurred_at timestamptz NOT NULL,
  status text NOT NULL,
  attempts integer NOT NULL,
  channel text NOT NULL,
  channel_attempt integer NOT NULL,
  reason text,
  receipt text,
  next_attempt_at timestamptz,
  replaced_by_id text,
  PRIMARY KEY (tenant_id,message_id,seq),
  FOREIGN KEY (tenant_id,message_id) REFERENCES __SCHEMA__.message(tenant_id,id) ON DELETE CASCADE
);

-- A single append covers claims, batch changes, receipts and settlements, including rollback.
CREATE FUNCTION __SCHEMA__.record_message_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  kind text;
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW.status, NEW.lease, NEW.replaced_by_id, NEW.receipt_status, NEW.channel_index)
    IS NOT DISTINCT FROM
    (OLD.status, OLD.lease, OLD.replaced_by_id, OLD.receipt_status, OLD.channel_index)
  THEN RETURN NULL;
  END IF;
  kind := CASE
    WHEN TG_OP = 'INSERT' THEN 'published'
    WHEN NEW.replaced_by_id IS DISTINCT FROM OLD.replaced_by_id THEN 'replaced'
    WHEN NEW.receipt_status IS DISTINCT FROM OLD.receipt_status THEN 'receipt'
    WHEN NEW.channel_index <> OLD.channel_index THEN 'fallback'
    WHEN OLD.status = 'unknown' THEN 'reconciled'
    WHEN NEW.status = 'pending' AND OLD.status = 'checking' THEN 'deferred'
    WHEN NEW.status = 'pending' THEN 'retry'
    ELSE NEW.status END;
  INSERT INTO __SCHEMA__.message_event
    (tenant_id, message_id, kind, occurred_at, status, attempts, reason, receipt,
     next_attempt_at, replaced_by_id, channel, channel_attempt)
  VALUES (NEW.tenant_id, NEW.id, kind, NEW.changed_at, NEW.status, NEW.attempts,
    CASE WHEN kind = 'skipped' THEN NEW.skip_reason
         WHEN NEW.limited AND kind IN ('deferred','expired') THEN 'FREQUENCY_LIMIT'
         WHEN kind IN ('failed','unknown','retry','reconciled','fallback') THEN NEW.last_error_code END,
    NEW.receipt_status, CASE WHEN NEW.status = 'pending' THEN NEW.available_at END,
    NEW.replaced_by_id, NEW.channel, NEW.attempts - NEW.attempt_base);
  RETURN NULL;
END
$$;
CREATE TRIGGER record_message_event AFTER INSERT OR UPDATE ON __SCHEMA__.message
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.record_message_event();
`,
} as const;
