-- notificationsMigration from the preview release (0.1.x), verbatim. The upgrade test applies it
-- to a scratch schema and runs the upgrade fixture against it.
CREATE TABLE makerkit_notification_preferences (
  tenant_id text NOT NULL,
  recipient_id text NOT NULL,
  topic text NOT NULL,
  inbox boolean NOT NULL,
  email boolean NOT NULL,
  PRIMARY KEY (tenant_id, recipient_id, topic)
);
CREATE TABLE makerkit_notification (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  recipient_id text NOT NULL,
  event_key text NOT NULL,
  topic text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  defaults jsonb NOT NULL,
  inbox boolean NOT NULL,
  created_at bigint NOT NULL DEFAULT floor(extract(epoch FROM clock_timestamp()) * 1000),
  read_at bigint,
  email_state text NOT NULL CHECK (email_state IN ('suppressed','pending','sending','sent','failed')),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease text UNIQUE,
  attempt integer NOT NULL DEFAULT 0,
  CHECK (CASE email_state
    WHEN 'suppressed' THEN attempt = 0
    WHEN 'pending' THEN attempt BETWEEN 0 AND 4
    WHEN 'sending' THEN attempt BETWEEN 1 AND 6
    WHEN 'sent' THEN attempt BETWEEN 1 AND 5
    WHEN 'failed' THEN attempt BETWEEN 5 AND 6
  END),
  CHECK ((email_state = 'sending') = (lease IS NOT NULL)),
  UNIQUE (tenant_id, recipient_id, event_key)
);
CREATE INDEX makerkit_notification_inbox
  ON makerkit_notification (tenant_id, recipient_id, created_at DESC, id DESC) WHERE inbox;
CREATE INDEX makerkit_notification_unread
  ON makerkit_notification (tenant_id, recipient_id) WHERE inbox AND read_at IS NULL;
CREATE INDEX makerkit_notification_ready
  ON makerkit_notification (available_at, id) WHERE email_state IN ('pending','sending');
