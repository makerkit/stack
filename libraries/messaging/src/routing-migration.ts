/** Upgrade existing histories without manufacturing submission events. */
export const routingMigration = {
  version: 3,
  name: "0003_message_routing",
  sql: `
DROP TRIGGER record_message_event ON __SCHEMA__.message;

ALTER TABLE __SCHEMA__.message
  ADD COLUMN channels jsonb,
  ADD COLUMN channel_index integer NOT NULL DEFAULT 0,
  ADD COLUMN attempt_base integer NOT NULL DEFAULT 0,
  ADD COLUMN admitted_at timestamptz,
  ADD COLUMN frequency_only boolean NOT NULL DEFAULT false,
  ADD COLUMN limited boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT message_route CHECK (
    (channels IS NULL AND channel_index = 0)
    OR (channels IS NOT NULL AND jsonb_typeof(channels) = 'array'
      AND jsonb_array_length(channels) BETWEEN 1 AND 10
      AND channel_index BETWEEN 0 AND jsonb_array_length(channels) - 1
      AND (channels ->> channel_index) IS NOT DISTINCT FROM channel)),
  ADD CONSTRAINT message_attempt_base CHECK (attempt_base BETWEEN 0 AND attempts);

UPDATE __SCHEMA__.message m
SET admitted_at = coalesce((
  SELECT occurred_at FROM __SCHEMA__.message_event e
  WHERE e.tenant_id = m.tenant_id AND e.message_id = m.id AND e.kind = 'sending'
  ORDER BY seq DESC LIMIT 1
), m.changed_at)
WHERE m.status IN ('sending','sent','unknown');
CREATE INDEX message_frequency ON __SCHEMA__.message (tenant_id, recipient_id, admitted_at DESC)
  WHERE status IN ('sending','sent','unknown');

ALTER TABLE __SCHEMA__.message_event
  ADD COLUMN channel text,
  ADD COLUMN channel_attempt integer;
UPDATE __SCHEMA__.message_event e
SET channel = m.channel, channel_attempt = e.attempts
FROM __SCHEMA__.message m WHERE e.tenant_id = m.tenant_id AND e.message_id = m.id;
ALTER TABLE __SCHEMA__.message_event
  ALTER COLUMN channel SET NOT NULL,
  ALTER COLUMN channel_attempt SET NOT NULL;

CREATE OR REPLACE FUNCTION __SCHEMA__.record_message_event() RETURNS trigger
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
