/* Canonical SQL mirrored by migrations/0001_init.sql. */
export const migrationSource = String.raw`-- Canonical Booking schema version 1. Install in a single transaction.
SELECT set_config('booking.saved_search_path', current_setting('search_path'), true);
SET LOCAL search_path = pg_catalog, pg_temp;

DO $extension$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_extension
    WHERE extname = 'btree_gist'
  ) THEN
    BEGIN
      CREATE EXTENSION btree_gist WITH SCHEMA public;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'btree_gist is required; ask a database administrator to provision it.',
        DETAIL = 'btree_gist_unavailable';
    END;
  END IF;
END
$extension$;

CREATE SCHEMA IF NOT EXISTS __BOOKING_SCHEMA__;

CREATE TABLE __BOOKING_SCHEMA__.resources (
  tenant_id text NOT NULL,
  id text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  default_schedule_id text,
  metadata jsonb NOT NULL DEFAULT '{}',
  archived_at timestamptz
    CHECK (date_trunc('milliseconds', archived_at) = archived_at),
  created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', created_at) = created_at),
  updated_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', updated_at) = updated_at),
  version int4 NOT NULL DEFAULT 1
    CHECK (version > 0),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE __BOOKING_SCHEMA__.schedules (
  tenant_id text NOT NULL,
  id text NOT NULL,
  resource_id text,
  name text NOT NULL,
  time_zone text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', created_at) = created_at),
  updated_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', updated_at) = updated_at),
  version int4 NOT NULL DEFAULT 1
    CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, resource_id)
    REFERENCES __BOOKING_SCHEMA__.resources (tenant_id, id)
);

ALTER TABLE __BOOKING_SCHEMA__.resources
  ADD CONSTRAINT resources_default_schedule_fk
  FOREIGN KEY (tenant_id, default_schedule_id)
  REFERENCES __BOOKING_SCHEMA__.schedules (tenant_id, id);

CREATE TABLE __BOOKING_SCHEMA__.schedule_rules (
  tenant_id text NOT NULL,
  id text NOT NULL,
  schedule_id text NOT NULL,
  weekday int2 NOT NULL
    CHECK (
      weekday >= 1
      AND weekday <= 7
    ),
  start_minute int2 NOT NULL
    CHECK (
      start_minute >= 0
      AND start_minute <= 1439
    ),
  end_minute int2 NOT NULL
    CHECK (
      end_minute >= 1
      AND end_minute <= 1440
    ),
  CHECK (end_minute > start_minute),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES __BOOKING_SCHEMA__.schedules (tenant_id, id)
    ON DELETE CASCADE
);

CREATE TABLE __BOOKING_SCHEMA__.schedule_overrides (
  tenant_id text NOT NULL,
  id text NOT NULL,
  schedule_id text NOT NULL,
  date date NOT NULL
    CHECK (date >= date '0001-01-01'),
  start_minute int2
    CHECK (
      start_minute >= 0
      AND start_minute <= 1439
    ),
  end_minute int2
    CHECK (
      end_minute >= 1
      AND end_minute <= 1440
    ),
  mode text NOT NULL DEFAULT 'replace' CHECK (mode = 'replace'),
  CHECK ((start_minute IS NULL) = (end_minute IS NULL)),
  CHECK (end_minute IS NULL OR end_minute > start_minute),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES __BOOKING_SCHEMA__.schedules (tenant_id, id)
    ON DELETE CASCADE
);

CREATE TABLE __BOOKING_SCHEMA__.booking_types (
  tenant_id text NOT NULL,
  id text NOT NULL,
  slug text,
  name text NOT NULL,
  duration_minutes int4 NOT NULL CHECK (duration_minutes > 0) CHECK (duration_minutes <= 527040),
  slot_interval_minutes int4 CHECK (slot_interval_minutes > 0),
  buffer_before_minutes int4 NOT NULL DEFAULT 0
    CHECK (buffer_before_minutes >= 0),
  buffer_after_minutes int4 NOT NULL DEFAULT 0
    CHECK (buffer_after_minutes >= 0),
  min_notice_minutes int4 NOT NULL DEFAULT 0
    CHECK (min_notice_minutes >= 0),
  booking_window jsonb NOT NULL DEFAULT '{"kind":"rolling","days":365}',
  metadata jsonb NOT NULL DEFAULT '{}',
  archived_at timestamptz
    CHECK (date_trunc('milliseconds', archived_at) = archived_at),
  created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', created_at) = created_at),
  updated_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', updated_at) = updated_at),
  version int4 NOT NULL DEFAULT 1
    CHECK (version > 0),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE __BOOKING_SCHEMA__.booking_type_assignments (
  tenant_id text NOT NULL,
  booking_type_id text NOT NULL,
  resource_id text NOT NULL,
  schedule_id text,
  PRIMARY KEY (tenant_id, booking_type_id, resource_id),
  FOREIGN KEY (tenant_id, booking_type_id)
    REFERENCES __BOOKING_SCHEMA__.booking_types (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, resource_id)
    REFERENCES __BOOKING_SCHEMA__.resources (tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES __BOOKING_SCHEMA__.schedules (tenant_id, id)
);

CREATE TABLE __BOOKING_SCHEMA__.bookings (
  tenant_id text NOT NULL,
  id text NOT NULL,
  booking_type_id text NOT NULL,
  status text NOT NULL CHECK (
    status = 'held'
    OR status = 'pending'
    OR status = 'confirmed'
    OR status = 'cancelled'
    OR status = 'rejected'
    OR status = 'expired'
  ),
  starts_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', starts_at) = starts_at),
  ends_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', ends_at) = ends_at),
  CHECK (ends_at > starts_at),
  version int4 NOT NULL DEFAULT 1,
  metadata jsonb NOT NULL DEFAULT '{}',
  cancelled_at timestamptz
    CHECK (date_trunc('milliseconds', cancelled_at) = cancelled_at),
  cancellation_reason text,
  created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', created_at) = created_at),
  updated_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', updated_at) = updated_at),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, booking_type_id)
    REFERENCES __BOOKING_SCHEMA__.booking_types (tenant_id, id)
);

CREATE TABLE __BOOKING_SCHEMA__.allocations (
  tenant_id text NOT NULL,
  id text NOT NULL,
  booking_id text NOT NULL,
  resource_id text NOT NULL,
  starts_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', starts_at) = starts_at),
  ends_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', ends_at) = ends_at),
  blocked_starts_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', blocked_starts_at) = blocked_starts_at),
  blocked_ends_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', blocked_ends_at) = blocked_ends_at),
  blocking bool NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, booking_id, resource_id),
  FOREIGN KEY (tenant_id, booking_id)
    REFERENCES __BOOKING_SCHEMA__.bookings (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, resource_id)
    REFERENCES __BOOKING_SCHEMA__.resources (tenant_id, id),
  CHECK (ends_at > starts_at),
  CHECK (blocked_ends_at > blocked_starts_at),
  CHECK (
    blocked_starts_at <= starts_at
    AND blocked_ends_at >= ends_at
  )
);

CREATE TABLE __BOOKING_SCHEMA__.attendees (
  ordinal int NOT NULL,
  tenant_id text NOT NULL,
  id text NOT NULL,
  booking_id text NOT NULL,
  name text,
  email text,
  time_zone text,
  external_id text,
  role text NOT NULL DEFAULT 'attendee',
  metadata jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, booking_id)
    REFERENCES __BOOKING_SCHEMA__.bookings (tenant_id, id)
    ON DELETE CASCADE
);

CREATE TABLE __BOOKING_SCHEMA__.booking_events (
  sequence int NOT NULL CHECK (sequence > 0),
  tenant_id text NOT NULL,
  id text NOT NULL,
  booking_id text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', occurred_at) = occurred_at),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, booking_id, sequence)
);

CREATE TABLE __BOOKING_SCHEMA__.idempotency_keys (
  tenant_id text NOT NULL,
  scope text NOT NULL,
  key text NOT NULL CHECK (length(key) <= 255),
  request_hash text NOT NULL,
  hash_version int2 NOT NULL DEFAULT 1,
  booking_id text,
  created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', created_at) = created_at),
  expires_at timestamptz NOT NULL
    CHECK (date_trunc('milliseconds', expires_at) = expires_at),
  PRIMARY KEY (tenant_id, scope, key)
);

CREATE TABLE __BOOKING_SCHEMA__.schema_migrations (
  namespace text NOT NULL DEFAULT 'core',
  version int4 NOT NULL CHECK (version > 0),
  name text NOT NULL,
  checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', applied_at) = applied_at),
  PRIMARY KEY (namespace, version)
);

-- Resolve the extension namespace from catalogs, never from search_path.
DO $exclusion$
DECLARE
  extension_schema text;
BEGIN
  SELECT n.nspname
  INTO STRICT extension_schema
  FROM pg_extension AS e
  JOIN pg_namespace AS n ON n.oid = e.extnamespace
  WHERE e.extname = 'btree_gist';
  EXECUTE format($ddl$
    ALTER TABLE __BOOKING_SCHEMA__.allocations
      ADD CONSTRAINT allocations_no_overlap EXCLUDE USING gist (
        tenant_id %I.gist_text_ops WITH =,
        resource_id %I.gist_text_ops WITH =,
        tstzrange(blocked_starts_at, blocked_ends_at, '[)')
          range_ops WITH &&
      )
      WHERE (blocking)
  $ddl$, extension_schema, extension_schema);
END
$exclusion$;

CREATE INDEX schedules_resource_idx
  ON __BOOKING_SCHEMA__.schedules (tenant_id, resource_id);

CREATE INDEX resources_default_schedule_idx
  ON __BOOKING_SCHEMA__.resources (tenant_id, default_schedule_id)
  WHERE default_schedule_id IS NOT NULL;

CREATE INDEX booking_type_assignments_schedule_idx
  ON __BOOKING_SCHEMA__.booking_type_assignments (tenant_id, schedule_id)
  WHERE schedule_id IS NOT NULL;

CREATE INDEX schedule_rules_schedule_idx
  ON __BOOKING_SCHEMA__.schedule_rules (tenant_id, schedule_id);

CREATE INDEX schedule_overrides_schedule_date_idx
  ON __BOOKING_SCHEMA__.schedule_overrides (tenant_id, schedule_id, date);

CREATE UNIQUE INDEX booking_types_slug_unique
  ON __BOOKING_SCHEMA__.booking_types (tenant_id, slug)
  WHERE slug IS NOT NULL;

CREATE INDEX booking_type_assignments_resource_idx
  ON __BOOKING_SCHEMA__.booking_type_assignments (tenant_id, resource_id);

CREATE INDEX bookings_starts_at_idx
  ON __BOOKING_SCHEMA__.bookings (tenant_id, starts_at);

CREATE INDEX attendees_booking_idx
  ON __BOOKING_SCHEMA__.attendees (tenant_id, booking_id);

CREATE INDEX booking_events_booking_occurred_idx
  ON __BOOKING_SCHEMA__.booking_events (tenant_id, booking_id, occurred_at);

CREATE INDEX idempotency_keys_expires_at_idx
  ON __BOOKING_SCHEMA__.idempotency_keys (tenant_id, expires_at);

-- Give the caller's transaction its original search_path back.

-- Cursor comparisons use bytewise ordering, independent of the database locale.
-- A default-collation primary key cannot serve that ordering on localized databases.
CREATE INDEX resources_page_idx
  ON __BOOKING_SCHEMA__.resources (tenant_id, id COLLATE "C");

CREATE INDEX schedules_page_idx
  ON __BOOKING_SCHEMA__.schedules (tenant_id, id COLLATE "C");

CREATE INDEX booking_types_page_idx
  ON __BOOKING_SCHEMA__.booking_types (tenant_id, id COLLATE "C");

CREATE INDEX bookings_page_idx
  ON __BOOKING_SCHEMA__.bookings (tenant_id, starts_at, id COLLATE "C");

-- Date-window reads use overlap, including bookings starting before the window.
-- Resolve btree_gist where it was installed, independent of search_path.
DO $range_index$
DECLARE
  extension_schema text;
BEGIN
  SELECT n.nspname
  INTO STRICT extension_schema
  FROM pg_extension AS e
  JOIN pg_namespace AS n ON n.oid = e.extnamespace
  WHERE e.extname = 'btree_gist';

  EXECUTE format($ddl$
    CREATE INDEX bookings_overlap_idx
      ON __BOOKING_SCHEMA__.bookings USING gist (
        tenant_id %I.gist_text_ops,
        tstzrange(starts_at, ends_at, '[)') range_ops
      )
  $ddl$, extension_schema);
END
$range_index$;

ALTER TABLE __BOOKING_SCHEMA__.booking_types
  ADD COLUMN assignment_strategy text NOT NULL DEFAULT 'collective'
    CHECK (assignment_strategy IN ('collective', 'round-robin')),
  ADD COLUMN last_awarded_resource_id text;

ALTER TABLE __BOOKING_SCHEMA__.resources
  ADD COLUMN capacity integer NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 32767);
ALTER TABLE __BOOKING_SCHEMA__.allocations
  ADD COLUMN seats integer NOT NULL DEFAULT 1 CHECK (seats BETWEEN 1 AND 32767),
  ADD COLUMN capacity_mode text NOT NULL DEFAULT 'exclusive'
    CHECK (capacity_mode IN ('exclusive', 'shared')),
  ADD CONSTRAINT allocations_shared_nonblocking_check CHECK (capacity_mode <> 'shared' OR NOT blocking);
DO $shared_range_index$
DECLARE
  extension_schema text;
BEGIN
  SELECT n.nspname
  INTO STRICT extension_schema
  FROM pg_extension AS e
  JOIN pg_namespace AS n ON n.oid = e.extnamespace
  WHERE e.extname = 'btree_gist';

  EXECUTE format($ddl$
    CREATE INDEX allocations_shared_overlap_idx
      ON __BOOKING_SCHEMA__.allocations USING gist (
        tenant_id %I.gist_text_ops,
        resource_id %I.gist_text_ops,
        tstzrange(blocked_starts_at, blocked_ends_at, '[)') range_ops
      )
      WHERE capacity_mode = 'shared'
  $ddl$, extension_schema, extension_schema);
END
$shared_range_index$;

ALTER TABLE __BOOKING_SCHEMA__.booking_types
  ADD COLUMN per_day_limit integer CHECK (per_day_limit BETWEEN 1 AND 32767),
  ADD COLUMN per_week_limit integer CHECK (per_week_limit BETWEEN 1 AND 32767);
CREATE INDEX bookings_limit_type_idx
  ON __BOOKING_SCHEMA__.bookings (tenant_id, booking_type_id)
  WHERE status IN ('held','pending','confirmed');

ALTER TABLE __BOOKING_SCHEMA__.bookings
  ADD COLUMN series_id text,
  ADD COLUMN series_index integer,
  ADD CONSTRAINT bookings_series_membership_check CHECK (
    (series_id IS NULL AND series_index IS NULL) OR
    (series_id IS NOT NULL AND length(series_id) > 0 AND series_index IS NOT NULL
     AND series_index BETWEEN 0 AND 51 AND ((series_index = 0) = (series_id = id)))
  );
CREATE UNIQUE INDEX bookings_series_member_idx
  ON __BOOKING_SCHEMA__.bookings (tenant_id, series_id, series_index)
  WHERE series_id IS NOT NULL;

ALTER TABLE __BOOKING_SCHEMA__.bookings
  ADD COLUMN hold_expires_at timestamptz
  CONSTRAINT bookings_hold_expires_at_check CHECK (
    hold_expires_at = date_trunc('milliseconds', hold_expires_at)
  );
CREATE INDEX bookings_due_holds_idx
  ON __BOOKING_SCHEMA__.bookings (tenant_id, hold_expires_at, id COLLATE "C")
  WHERE status = 'held' AND hold_expires_at IS NOT NULL;

ALTER TABLE __BOOKING_SCHEMA__.booking_types ADD COLUMN requires_confirmation boolean NOT NULL DEFAULT false;

-- Calendar days and weeks of a booking limit follow this IANA zone; NULL means UTC.
-- The service resolves the periods and sends them with each booking command, so the
-- command function never asks server tzdata for a day boundary.
ALTER TABLE __BOOKING_SCHEMA__.booking_types
  ADD COLUMN limit_time_zone text,
  ADD CONSTRAINT booking_types_limit_time_zone_check CHECK (
    limit_time_zone IS NULL
    OR (length(limit_time_zone) BETWEEN 1 AND 64
      AND (per_day_limit IS NOT NULL OR per_week_limit IS NOT NULL))
  );
ALTER TABLE __BOOKING_SCHEMA__.bookings ADD COLUMN approval_required boolean NOT NULL DEFAULT false;

-- ALTER takes ACCESS EXCLUSIVE and holds it through trigger installation and commit.
ALTER TABLE __BOOKING_SCHEMA__.booking_events ADD COLUMN outbox_position bigint;
CREATE TABLE __BOOKING_SCHEMA__.booking_event_heads (
  tenant_id text PRIMARY KEY,
  last_position bigint NOT NULL CHECK (last_position > 0)
);
CREATE TABLE __BOOKING_SCHEMA__.booking_webhook_cursors (
  tenant_id text NOT NULL,
  consumer_id text NOT NULL,
  position bigint NOT NULL CHECK (position >= 0),
  lease_token text,
  lease_until timestamptz CHECK (date_trunc('milliseconds', lease_until) = lease_until),
  retry_at timestamptz CHECK (date_trunc('milliseconds', retry_at) = retry_at),
  PRIMARY KEY (tenant_id, consumer_id),
  CONSTRAINT booking_webhook_cursors_lease_check CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

WITH historical AS (
  SELECT tenant_id, id, row_number() OVER (
    PARTITION BY tenant_id ORDER BY booking_id COLLATE "C", sequence, id COLLATE "C"
  ) AS position
  FROM __BOOKING_SCHEMA__.booking_events
)
UPDATE __BOOKING_SCHEMA__.booking_events e SET outbox_position = h.position
FROM historical h WHERE e.tenant_id = h.tenant_id AND e.id = h.id;
INSERT INTO __BOOKING_SCHEMA__.booking_event_heads (tenant_id, last_position)
  SELECT tenant_id, max(outbox_position) FROM __BOOKING_SCHEMA__.booking_events GROUP BY tenant_id;
ALTER TABLE __BOOKING_SCHEMA__.booking_events
  ALTER COLUMN outbox_position SET NOT NULL,
  ADD CONSTRAINT booking_events_outbox_position_check CHECK (outbox_position > 0),
  ADD CONSTRAINT booking_events_outbox_unique UNIQUE (tenant_id, outbox_position);

-- Recurring creates stage their events until the final constraint phase. This
-- avoids holding the tenant position row while admitting the rest of a series.
CREATE TABLE __BOOKING_SCHEMA__.booking_events_pending (
  sequence int NOT NULL CHECK (sequence > 0),
  tenant_id text NOT NULL,
  id text NOT NULL,
  booking_id text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now())
    CHECK (date_trunc('milliseconds', occurred_at) = occurred_at),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, booking_id, sequence)
);

-- The old server role already has INSERT on booking_events. Its previous grants
-- continue to work and it does not need any privileges on the counter table.
CREATE FUNCTION __BOOKING_SCHEMA__.assign_event_position() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $outbox$
BEGIN
  IF current_setting('booking.defer_series_events', true) = 'on' AND NEW.type = 'created' AND EXISTS (
    SELECT 1 FROM __BOOKING_SCHEMA__.bookings b
    WHERE (b.tenant_id, b.id) = (NEW.tenant_id, NEW.booking_id) AND b.series_id IS NOT NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM __BOOKING_SCHEMA__.booking_events_pending p
    WHERE (p.tenant_id, p.id) = (NEW.tenant_id, NEW.id)
  ) THEN
    INSERT INTO __BOOKING_SCHEMA__.booking_events_pending
      (tenant_id, id, booking_id, sequence, type, payload, occurred_at)
    VALUES (NEW.tenant_id, NEW.id, NEW.booking_id, NEW.sequence, NEW.type, NEW.payload, NEW.occurred_at);
    RETURN NULL;
  END IF;

  INSERT INTO __BOOKING_SCHEMA__.booking_event_heads AS h (tenant_id, last_position)
    VALUES (NEW.tenant_id, 1)
    ON CONFLICT (tenant_id) DO UPDATE SET last_position = h.last_position + 1
    RETURNING last_position INTO NEW.outbox_position;
  RETURN NEW;
END
$outbox$;
CREATE TRIGGER assign_event_position BEFORE INSERT ON __BOOKING_SCHEMA__.booking_events
  FOR EACH ROW EXECUTE FUNCTION __BOOKING_SCHEMA__.assign_event_position();

CREATE FUNCTION __BOOKING_SCHEMA__.flush_booking_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $flush$
BEGIN
  INSERT INTO __BOOKING_SCHEMA__.booking_events
    (tenant_id, id, booking_id, sequence, type, payload, occurred_at)
  VALUES (NEW.tenant_id, NEW.id, NEW.booking_id, NEW.sequence, NEW.type, NEW.payload, NEW.occurred_at);
  DELETE FROM __BOOKING_SCHEMA__.booking_events_pending
    WHERE (tenant_id, id) = (NEW.tenant_id, NEW.id);
  RETURN NULL;
END
$flush$;

CREATE CONSTRAINT TRIGGER flush_booking_event AFTER INSERT ON __BOOKING_SCHEMA__.booking_events_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION __BOOKING_SCHEMA__.flush_booking_event();

-- Explicitly keep the new objects private even when the installer has named
-- grantees in ALTER DEFAULT PRIVILEGES. Dispatcher grants are issued separately.
REVOKE ALL ON FUNCTION __BOOKING_SCHEMA__.assign_event_position(), __BOOKING_SCHEMA__.flush_booking_event() FROM PUBLIC;
REVOKE ALL ON TABLE __BOOKING_SCHEMA__.booking_event_heads, __BOOKING_SCHEMA__.booking_webhook_cursors, __BOOKING_SCHEMA__.booking_events_pending FROM PUBLIC;
DO $outbox_grants$
DECLARE
  grant_row record;
BEGIN
  FOR grant_row IN
    SELECT DISTINCT p.proname, role.rolname
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
    JOIN pg_roles role ON role.oid = a.grantee
    WHERE p.oid IN ('__BOOKING_SCHEMA__.assign_event_position()'::regprocedure, '__BOOKING_SCHEMA__.flush_booking_event()'::regprocedure)
      AND a.grantee <> p.proowner
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION __BOOKING_SCHEMA__.%I() FROM %I', grant_row.proname, grant_row.rolname);
  END LOOP;
  FOR grant_row IN
    SELECT DISTINCT c.relname, role.rolname
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
    JOIN pg_roles role ON role.oid = a.grantee
    WHERE c.oid IN ('__BOOKING_SCHEMA__.booking_event_heads'::regclass, '__BOOKING_SCHEMA__.booking_webhook_cursors'::regclass, '__BOOKING_SCHEMA__.booking_events_pending'::regclass)
      AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE __BOOKING_SCHEMA__.%I FROM %I', grant_row.relname, grant_row.rolname);
  END LOOP;
END
$outbox_grants$;

CREATE OR REPLACE FUNCTION __BOOKING_SCHEMA__.execute_command(cmd jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $command$
DECLARE
  command_type text;
  locked_default text;
  transferring boolean;
  previous_type_id text;
  previous_series_id text;
  previous_seats integer;
  rotate boolean;
  type_id text;
  daily_cap integer;
  weekly_cap integer;
  limit_zone text;
  zoned_limits_wire boolean := false;
  period_unit text;
  period_width interval;
  period_cap integer;
  first_period timestamp;
  after_period timestamp;
  quota_full boolean;
  periods_missing boolean;
  periods_cover boolean;
  approval_policy boolean;
  managed_approval boolean;
  approval_wire boolean;
  hold_wire boolean;
  hold_deadline timestamptz;
  decision_time timestamptz;
  -- Holds due at or before this instant no longer reserve capacity or count toward limits.
  release_time timestamptz;
  series_wire boolean := false;
  limits_wire boolean := false;
  capacity_wire boolean := false;
  available_allocations jsonb := '[]'::jsonb;
  available_capacity integer;
  requested_seats integer;
  active boolean;
  previous_booking_start timestamptz;
  previous_booking_end timestamptz;
  peak bigint;
  strategy text;
  last_award text;
  chosen jsonb;
  tenant text;
  entity jsonb;
  allocations jsonb;
  item jsonb;
  field text;
  required_fields text[];
  booking_id text;
  status text;
  start_at timestamptz;
  end_at timestamptz;
  instant_value timestamptz;
  failure_reason text;
  violated_constraint text;
  resource_lock bigint;
  resource_archived_at timestamptz;
  current_version integer;
  stored_updated_at timestamptz;
  write_at timestamptz;
  attendee_ordinal bigint;
  -- The adapter's injected clock (cmd.now), or NULL when the database clock decides.
  injected_time timestamptz;
  command_time timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.statement_timestamp());
  -- Strict ISO 8601 with at most millisecond precision and an explicit offset.
  instant_pattern constant text :=
    '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,3})?(Z|[+-][0-9]{2}:[0-9]{2})$';
  claim __BOOKING_SCHEMA__.idempotency_keys%ROWTYPE;
  affected bigint;
BEGIN
  -- IS DISTINCT FROM is deliberate: missing JSON fields must fail closed.
  IF jsonb_typeof(cmd) IS DISTINCT FROM 'object'
     OR NOT (cmd ? 'v') OR cmd->'v' NOT IN ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb, '5'::jsonb, '6'::jsonb, '7'::jsonb, '8'::jsonb, '9'::jsonb, '10'::jsonb, '11'::jsonb, '12'::jsonb)
     OR jsonb_typeof(cmd->'type') IS DISTINCT FROM 'string'
     OR jsonb_typeof(cmd->'tenantId') IS DISTINCT FROM 'string'
     OR length(cmd->>'tenantId') = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;
  command_type := cmd->>'type';
  tenant := cmd->>'tenantId';
  transferring := cmd ? 'transfer';
  IF transferring AND (
    command_type <> 'booking.reschedule'
    OR jsonb_typeof(cmd->'transfer') IS DISTINCT FROM 'object'
    OR jsonb_typeof(cmd#>'{transfer,bookingTypeId}') IS DISTINCT FROM 'string'
    OR length(cmd#>>'{transfer,bookingTypeId}') = 0
    OR jsonb_typeof(cmd#>'{transfer,expectedVersion}') IS DISTINCT FROM 'number'
    OR (cmd#>>'{transfer,expectedVersion}') !~ '^[1-9][0-9]*$'
    OR (cmd#>>'{transfer,expectedVersion}')::numeric > 2147483647
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;
  hold_wire := cmd ?| ARRAY['holdTtlMinutes','holdAction'];
  rotate := command_type = 'booking.createRoundRobin';

  IF rotate THEN
    IF jsonb_typeof(cmd->'expectedBookingTypeVersion') IS DISTINCT FROM 'number'
       OR (cmd->>'expectedBookingTypeVersion') !~ '^[1-9][0-9]*$'
       OR (cmd->>'expectedBookingTypeVersion')::numeric > 2147483647 THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    -- Run the existing create validation, claim, event and booking write paths.
    command_type := 'booking.create';
  END IF;

  -- Keys must be present (possibly JSON null); unknown command types fail here.
  required_fields := CASE command_type
    WHEN 'booking.create' THEN ARRAY['idempotency', 'booking', 'event']
    WHEN 'booking.reschedule' THEN ARRAY[
      'idempotency', 'bookingId', 'expectedVersion', 'startsAt', 'endsAt', 'allocations', 'event'
    ]
    WHEN 'booking.setStatus' THEN ARRAY[
      'idempotency', 'bookingId', 'expectedVersion', 'status', 'blocking', 'cancellation', 'event'
    ]
    WHEN 'resource.upsert' THEN ARRAY['resource']
    WHEN 'schedule.upsert' THEN ARRAY['schedule']
    WHEN 'schedule.delete' THEN ARRAY['scheduleId']
    WHEN 'schedule.setOverrides' THEN ARRAY['scheduleId', 'overrides', 'updatedAt']
    WHEN 'bookingType.upsert' THEN ARRAY['bookingType']
    WHEN 'idempotency.purgeExpired' THEN ARRAY['before']
    ELSE NULL
  END;
  IF required_fields IS NULL OR NOT cmd ?& required_fields THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  -- Create/upsert commands carry one tenant-owned entity; it must belong to cmd.tenantId.
  entity := CASE command_type
    WHEN 'booking.create' THEN cmd->'booking'
    WHEN 'resource.upsert' THEN cmd->'resource'
    WHEN 'schedule.upsert' THEN cmd->'schedule'
    WHEN 'bookingType.upsert' THEN cmd->'bookingType'
    ELSE NULL
  END;
  IF entity IS NOT NULL THEN
    IF jsonb_typeof(entity) IS DISTINCT FROM 'object'
       OR entity->'tenantId' IS DISTINCT FROM cmd->'tenantId'
       OR jsonb_typeof(entity->'id') IS DISTINCT FROM 'string'
       OR length(entity->>'id') = 0
       OR jsonb_typeof(entity->'createdAt') IS DISTINCT FROM 'string'
       OR jsonb_typeof(entity->'updatedAt') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END IF;

  -- PRD 11 DEC004: zero means insert-only; positive versions guard updates.
  IF command_type IN ('resource.upsert', 'schedule.upsert', 'bookingType.upsert', 'schedule.setOverrides', 'schedule.delete')
     AND cmd ? 'expectedVersion' THEN
    IF jsonb_typeof(cmd->'expectedVersion') IS DISTINCT FROM 'number'
       OR (cmd->>'expectedVersion') !~ '^(0|[1-9][0-9]*)$'
       OR (cmd->>'expectedVersion')::numeric > 2147483647
       OR (command_type IN ('schedule.setOverrides','schedule.delete') AND cmd->'expectedVersion' = '0'::jsonb) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END IF;

  IF command_type = 'schedule.delete' AND (
    jsonb_typeof(cmd->'scheduleId') IS DISTINCT FROM 'string'
    OR length(cmd->>'scheduleId') = 0
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  IF command_type = 'schedule.upsert' AND cmd ? 'defaultForResourceId' AND (
    jsonb_typeof(cmd->'defaultForResourceId') IS DISTINCT FROM 'string'
    OR length(cmd->>'defaultForResourceId') = 0
    OR jsonb_typeof(cmd->'resourceUpdatedAt') IS DISTINCT FROM 'string'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  -- Booking commands: the event must describe the same tenant and booking it is recorded on.
  IF command_type IN ('booking.create', 'booking.reschedule', 'booking.setStatus') THEN
    booking_id := CASE
      WHEN command_type = 'booking.create' THEN entity->>'id'
      ELSE cmd->>'bookingId'
    END;
    IF (command_type <> 'booking.create' AND jsonb_typeof(cmd->'bookingId') IS DISTINCT FROM 'string')
       OR booking_id IS NULL OR length(booking_id) = 0
       OR jsonb_typeof(cmd->'event') IS DISTINCT FROM 'object'
       OR cmd#>'{event,tenantId}' IS DISTINCT FROM cmd->'tenantId'
       OR cmd#>>'{event,bookingId}' IS DISTINCT FROM booking_id
       OR jsonb_typeof(cmd#>'{event,bookingId}') IS DISTINCT FROM 'string'
       OR jsonb_typeof(cmd#>'{event,id}') IS DISTINCT FROM 'string'
       OR length(cmd#>>'{event,id}') = 0
       OR jsonb_typeof(cmd#>'{event,type}') IS DISTINCT FROM 'string'
       OR cmd#>>'{event,type}' NOT IN ('created', 'rescheduled', 'cancelled', 'confirmed', 'expired', 'approved', 'rejected')
       OR jsonb_typeof(cmd#>'{event,payload}') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;

    -- Versions are positive int4 values; the regex rejects fractions and exponents first.
    IF command_type <> 'booking.create' THEN
      IF jsonb_typeof(cmd->'expectedVersion') IS DISTINCT FROM 'number'
         OR (cmd->>'expectedVersion') !~ '^[1-9][0-9]*$'
         OR (cmd->>'expectedVersion')::numeric > 2147483647 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    ELSE
      IF jsonb_typeof(entity->'version') IS DISTINCT FROM 'number'
         OR (entity->>'version') !~ '^[1-9][0-9]*$'
         OR (entity->>'version')::numeric > 2147483647
         OR jsonb_typeof(entity->'bookingTypeId') IS DISTINCT FROM 'string'
         OR length(entity->>'bookingTypeId') = 0
         OR jsonb_typeof(entity->'attendees') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END IF;

    -- idempotency is either JSON null (opted out) or a complete claim descriptor.
    IF cmd->'idempotency' <> 'null'::jsonb THEN
      IF jsonb_typeof(cmd->'idempotency') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      FOREACH field IN ARRAY ARRAY['scope', 'key', 'requestHash', 'expiresAt'] LOOP
        IF jsonb_typeof(cmd->'idempotency'->field) IS DISTINCT FROM 'string'
           OR length(cmd->'idempotency'->>field) = 0 THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
      END LOOP;
      IF length(cmd#>>'{idempotency,key}') > 255 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END IF;
  END IF;

  -- Status and cancellation live on the booking for create, on the command for setStatus.
  IF command_type IN ('booking.create', 'booking.setStatus') THEN
    item := CASE WHEN command_type = 'booking.create' THEN entity ELSE cmd END;
    status := item->>'status';
    IF jsonb_typeof(item->'status') IS DISTINCT FROM 'string'
       OR (rotate AND status <> 'confirmed' AND NOT (status = 'held' AND cmd ? 'holdTtlMinutes')
           AND NOT (status = 'pending' AND cmd ? 'requestApproval'))
       OR status NOT IN ('held', 'pending', 'confirmed', 'cancelled', 'rejected', 'expired')
       OR NOT item ? 'cancellation'
       OR (item->'cancellation' <> 'null'::jsonb AND (
         jsonb_typeof(item->'cancellation') IS DISTINCT FROM 'object'
         OR NOT (item->'cancellation') ?& ARRAY['at', 'reason']
         OR jsonb_typeof(item#>'{cancellation,at}') IS DISTINCT FROM 'string'
         OR jsonb_typeof(item#>'{cancellation,reason}') NOT IN ('string', 'null')
       )) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;

    -- The caller's blocking flag must agree with the status it derives from.
    IF command_type = 'booking.setStatus'
       AND cmd->'blocking' IS DISTINCT FROM to_jsonb(status IN ('held', 'pending', 'confirmed')) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END IF;

  IF (command_type = 'booking.create' AND entity ? 'holdExpiresAt')
     OR (cmd ? 'holdTtlMinutes' AND (
       command_type <> 'booking.create' OR status IS DISTINCT FROM 'held'
       OR entity ?| ARRAY['seriesId','seriesIndex'] OR entity->'cancellation' IS DISTINCT FROM 'null'::jsonb
       OR cmd#>>'{event,type}' IS DISTINCT FROM 'created'
       OR jsonb_typeof(cmd->'holdTtlMinutes') IS DISTINCT FROM 'number'
       OR (cmd->>'holdTtlMinutes') !~ '^[1-9][0-9]{0,3}$'
       OR (cmd->>'holdTtlMinutes')::numeric > 1440))
     OR (cmd ? 'holdAction' AND (
       command_type <> 'booking.setStatus' OR cmd->'cancellation' IS DISTINCT FROM 'null'::jsonb
       OR cmd->'holdAction' NOT IN ('"confirm"'::jsonb, '"expire"'::jsonb)
       OR status IS DISTINCT FROM CASE cmd->>'holdAction' WHEN 'confirm' THEN 'confirmed' ELSE 'expired' END
       OR cmd#>>'{event,type}' IS DISTINCT FROM status))
     OR (NOT (cmd ? 'holdAction') AND cmd#>>'{event,type}' IN ('confirmed','expired')) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  approval_wire := cmd ?| ARRAY['requestApproval','approvalAction'] OR
    (command_type = 'bookingType.upsert' AND entity ? 'requiresConfirmation');
  IF (command_type = 'booking.create' AND entity ? 'approvalRequired')
     OR (command_type = 'bookingType.upsert' AND entity ? 'requiresConfirmation'
         AND jsonb_typeof(entity->'requiresConfirmation') IS DISTINCT FROM 'boolean')
     OR (cmd ? 'requestApproval' AND (
         command_type <> 'booking.create' OR cmd->'requestApproval' IS DISTINCT FROM 'true'::jsonb
         OR status IS DISTINCT FROM 'pending' OR cmd ? 'holdTtlMinutes'
         OR entity->'cancellation' IS DISTINCT FROM 'null'::jsonb OR cmd#>>'{event,type}' IS DISTINCT FROM 'created'))
     OR (cmd ? 'approvalAction' AND (
         command_type <> 'booking.setStatus' OR cmd ? 'holdAction'
         OR cmd->'approvalAction' NOT IN ('"approve"'::jsonb,'"reject"'::jsonb)
         OR cmd->'cancellation' IS DISTINCT FROM 'null'::jsonb
         OR status IS DISTINCT FROM CASE cmd->>'approvalAction' WHEN 'approve' THEN 'confirmed' ELSE 'rejected' END
         OR cmd#>>'{event,type}' IS DISTINCT FROM CASE cmd->>'approvalAction' WHEN 'approve' THEN 'approved' ELSE 'rejected' END))
     OR (NOT (cmd ? 'approvalAction') AND cmd#>>'{event,type}' IN ('approved','rejected')) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  -- Booking allocations and booking-type assignments share the per-resource checks below.
  IF command_type IN ('booking.create', 'booking.reschedule') THEN
    item := CASE WHEN command_type = 'booking.create' THEN entity ELSE cmd END;
    allocations := item->'allocations';
    IF jsonb_typeof(allocations) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    IF jsonb_array_length(allocations) = 0 OR (rotate AND jsonb_array_length(allocations) > 32) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  ELSIF command_type = 'bookingType.upsert' THEN
    IF entity ? 'assignmentStrategy' AND (
      jsonb_typeof(entity->'assignmentStrategy') IS DISTINCT FROM 'string'
      OR entity->>'assignmentStrategy' NOT IN ('collective', 'round-robin')
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    allocations := entity->'assignments';
    IF jsonb_typeof(allocations) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END IF;

  IF allocations IS NOT NULL THEN
    FOR item IN SELECT value FROM jsonb_array_elements(allocations) LOOP
      IF jsonb_typeof(item) IS DISTINCT FROM 'object'
         OR jsonb_typeof(item->'resourceId') IS DISTINCT FROM 'string'
         OR length(item->>'resourceId') = 0 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END LOOP;

    -- Each resource appears at most once: allocation ids and lock keys derive from it.
    IF (
      SELECT count(*) <> count(DISTINCT value->>'resourceId')
      FROM jsonb_array_elements(allocations)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END IF;

  IF command_type = 'resource.upsert' AND entity ? 'capacity' THEN
    IF jsonb_typeof(entity->'capacity') IS DISTINCT FROM 'number'
       OR (entity->>'capacity') !~ '^[1-9][0-9]{0,4}$'
       OR (entity->>'capacity')::numeric > 32767 THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    capacity_wire := (entity->>'capacity')::integer > 1;
  END IF;
  IF command_type IN ('booking.create','booking.reschedule') THEN
    FOR item IN SELECT value FROM jsonb_array_elements(allocations) LOOP
      IF item ? 'seats' AND (jsonb_typeof(item->'seats') IS DISTINCT FROM 'number'
         OR (item->>'seats') !~ '^[1-9][0-9]{0,4}$'
         OR (item->>'seats')::numeric > 32767) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      IF requested_seats IS NOT NULL
         AND requested_seats <> COALESCE((item->>'seats')::integer, 1) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      requested_seats := COALESCE((item->>'seats')::integer, 1);
    END LOOP;
    capacity_wire := requested_seats > 1;
  END IF;

  IF command_type = 'bookingType.upsert' THEN
    limits_wire := entity ? 'bookingLimits' OR cmd ? 'clearBookingLimits';
    IF cmd ? 'clearBookingLimits' AND (
      cmd->'clearBookingLimits' IS DISTINCT FROM 'true'::jsonb OR entity ? 'bookingLimits'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    IF entity ? 'bookingLimits' THEN
      IF jsonb_typeof(entity->'bookingLimits') IS DISTINCT FROM 'object'
         OR NOT (entity->'bookingLimits') ?| ARRAY['perDay','perWeek'] THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      FOREACH field IN ARRAY ARRAY['perDay','perWeek'] LOOP
        IF (entity->'bookingLimits') ? field AND (
          jsonb_typeof(entity->'bookingLimits'->field) IS DISTINCT FROM 'number'
          OR (entity->'bookingLimits'->>field) !~ '^[1-9][0-9]{0,4}$'
          OR (entity->'bookingLimits'->>field)::numeric > 32767
        ) THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
      END LOOP;
      zoned_limits_wire := (entity->'bookingLimits') ? 'timeZone';
      IF zoned_limits_wire AND (
        jsonb_typeof(entity#>'{bookingLimits,timeZone}') IS DISTINCT FROM 'string'
        OR length(entity#>>'{bookingLimits,timeZone}') = 0
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END IF;
  END IF;

  -- Calendar periods for a type whose limits name a time zone. Their instants are
  -- validated with the other instants below, and their coverage under the type lock.
  IF cmd ? 'limitPeriods' THEN
    zoned_limits_wire := true;
    IF command_type NOT IN ('booking.create', 'booking.reschedule')
       OR jsonb_typeof(cmd->'limitPeriods') IS DISTINCT FROM 'object'
       OR jsonb_typeof(cmd#>'{limitPeriods,timeZone}') IS DISTINCT FROM 'string'
       OR length(cmd#>>'{limitPeriods,timeZone}') = 0
       OR jsonb_typeof(cmd#>'{limitPeriods,periods}') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    IF jsonb_array_length(cmd#>'{limitPeriods,periods}') NOT BETWEEN 1 AND 512 THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(cmd#>'{limitPeriods,periods}') LOOP
      IF jsonb_typeof(item) IS DISTINCT FROM 'object'
         OR jsonb_typeof(item->'unit') IS DISTINCT FROM 'string'
         OR item->>'unit' NOT IN ('day', 'week') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END LOOP;
  END IF;

  IF command_type = 'booking.create' THEN
    series_wire := entity ?| ARRAY['seriesId','seriesIndex'];
    IF series_wire AND (
      jsonb_typeof(entity->'seriesId') IS DISTINCT FROM 'string' OR length(entity->>'seriesId') = 0
      OR jsonb_typeof(entity->'seriesIndex') IS DISTINCT FROM 'number'
      OR (entity->>'seriesIndex') !~ '^(0|[1-9][0-9]?)$'
      OR (entity->>'seriesIndex')::numeric > 51
      OR (((entity->>'seriesIndex')::numeric = 0) IS DISTINCT FROM (entity->>'seriesId' = entity->>'id'))
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END IF;

  -- Older databases reject newer envelopes before they can discard series membership.
  -- Version 1 of this function would ignore cmd.now and fall back to the database clock.
  IF cmd->'v' IS DISTINCT FROM to_jsonb(CASE
    WHEN zoned_limits_wire THEN 12
    WHEN (command_type = 'schedule.delete' AND cmd ? 'expectedVersion')
      OR cmd ? 'originalStartsAt' OR cmd#>'{admission,noticeThrough}' IS NOT NULL THEN 11
    WHEN cmd ? 'now' THEN 10
    WHEN cmd ? 'admission' THEN 9
    WHEN transferring THEN 8
    WHEN approval_wire THEN 7
    WHEN hold_wire THEN 6
    WHEN series_wire THEN 5
    WHEN limits_wire THEN 4
    WHEN capacity_wire THEN 3
    WHEN rotate OR (command_type = 'bookingType.upsert'
      AND entity->>'assignmentStrategy' = 'round-robin') THEN 2
    ELSE 1 END) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  IF cmd#>'{admission,completeSeries}' IS NOT NULL AND (
      NOT series_wire OR cmd#>'{admission,completeSeries}' IS DISTINCT FROM 'true'::jsonb
      OR cmd#>'{admission,noticeThrough}' IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  IF (cmd ? 'originalStartsAt' AND (
       command_type NOT IN ('booking.reschedule', 'booking.setStatus')
       OR jsonb_typeof(cmd->'originalStartsAt') IS DISTINCT FROM 'string'))
     OR (cmd#>'{admission,noticeThrough}' IS NOT NULL
       AND jsonb_typeof(cmd#>'{admission,noticeThrough}') IS DISTINCT FROM 'string') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  IF command_type = 'schedule.setOverrides' AND (
    jsonb_typeof(cmd->'scheduleId') IS DISTINCT FROM 'string'
    OR length(cmd->>'scheduleId') = 0
    OR jsonb_typeof(cmd->'overrides') IS DISTINCT FROM 'array'
    OR jsonb_typeof(cmd->'updatedAt') IS DISTINCT FROM 'string'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END IF;

  -- Validate instant syntax before PostgreSQL's deliberately permissive timestamp cast.
  -- This also rejects infinity and precision that cannot round-trip in the public API.
  -- The casts into instant_value still matter: the pattern accepts e.g. month 13, which
  -- only the cast rejects, and the handler below maps that to command_invalid.
  BEGIN
    FOR item IN
      SELECT value FROM jsonb_array_elements(jsonb_build_array(
        cmd->'now', cmd->'updatedAt', cmd->'resourceUpdatedAt', cmd->'before', cmd#>'{event,at}', cmd#>'{idempotency,expiresAt}',
        cmd->'startsAt', cmd->'endsAt', cmd#>'{cancellation,at}',
        cmd->'originalStartsAt', cmd#>'{admission,noticeThrough}',
        entity->'startsAt', entity->'endsAt', entity#>'{cancellation,at}',
        entity->'createdAt', entity->'updatedAt', entity->'archivedAt'
      )) WHERE value IS DISTINCT FROM 'null'::jsonb
    LOOP
      IF jsonb_typeof(item) IS DISTINCT FROM 'string'
         OR (item#>>'{}') !~ instant_pattern THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      instant_value := (item#>>'{}')::timestamptz;
      IF instant_value < TIMESTAMPTZ '0001-01-01 00:00:00+00'
         OR instant_value > TIMESTAMPTZ '9999-12-31 23:59:59.999+00' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END LOOP;

    FOR item IN
      SELECT value FROM jsonb_array_elements(coalesce(cmd#>'{limitPeriods,periods}', '[]'::jsonb))
    LOOP
      FOREACH field IN ARRAY ARRAY['startsAt', 'endsAt'] LOOP
        IF jsonb_typeof(item->field) IS DISTINCT FROM 'string'
           OR (item->>field) !~ instant_pattern THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
        instant_value := (item->>field)::timestamptz;
        IF instant_value < TIMESTAMPTZ '0001-01-01 00:00:00+00'
           OR instant_value > TIMESTAMPTZ '9999-12-31 23:59:59.999+00' THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
      END LOOP;
      IF (item->>'startsAt')::timestamptz >= (item->>'endsAt')::timestamptz THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
    END LOOP;

    -- The loop above skips JSON nulls, so required instants are checked separately.
    IF cmd ? 'now' THEN
      IF jsonb_typeof(cmd->'now') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      injected_time := (cmd->>'now')::timestamptz;
      command_time := injected_time;
    END IF;
    IF command_type = 'idempotency.purgeExpired' AND jsonb_typeof(cmd->'before') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
    IF command_type LIKE 'booking.%' AND jsonb_typeof(cmd#>'{event,at}') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;

    -- Every allocation covers exactly the booking window; its blocked window may only widen it.
    IF command_type IN ('booking.create', 'booking.reschedule') THEN
      item := CASE WHEN command_type = 'booking.create' THEN entity ELSE cmd END;
      IF jsonb_typeof(item->'startsAt') IS DISTINCT FROM 'string'
         OR jsonb_typeof(item->'endsAt') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      start_at := (item->>'startsAt')::timestamptz;
      end_at := (item->>'endsAt')::timestamptz;

      IF end_at <= start_at THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;

      FOR item IN SELECT value FROM jsonb_array_elements(allocations) LOOP
        FOREACH field IN ARRAY ARRAY['startsAt', 'endsAt', 'blockedStartsAt', 'blockedEndsAt'] LOOP
          IF jsonb_typeof(item->field) IS DISTINCT FROM 'string'
             OR (item->>field) !~ instant_pattern THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;
          instant_value := (item->>field)::timestamptz;
          IF instant_value < TIMESTAMPTZ '0001-01-01 00:00:00+00'
             OR instant_value > TIMESTAMPTZ '9999-12-31 23:59:59.999+00' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;
        END LOOP;

        IF (item->>'startsAt')::timestamptz <> start_at
           OR (item->>'endsAt')::timestamptz <> end_at
           OR (item->>'blockedStartsAt')::timestamptz > start_at
           OR (item->>'blockedEndsAt')::timestamptz < end_at THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
      END LOOP;
    END IF;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow
    OR invalid_time_zone_displacement_value THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
  END;

  IF command_type IN ('booking.create', 'booking.reschedule', 'booking.setStatus')
     AND cmd->'idempotency' <> 'null'::jsonb
     AND (cmd#>>'{idempotency,expiresAt}')::timestamptz <= command_time THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'idempotency_clock_skew');
  END IF;

  -- Semantic zone validation lives in the codec/services, using core's parser.
  -- SQL guards are syntactic: server tzdata can omit valid IANA backward links.
  FOR item IN
    SELECT entity->'timeZone'
    WHERE command_type = 'schedule.upsert'
    UNION ALL
    SELECT entity#>'{bookingLimits,timeZone}'
    WHERE command_type = 'bookingType.upsert' AND entity#>'{bookingLimits,timeZone}' IS NOT NULL
    UNION ALL
    SELECT cmd#>'{limitPeriods,timeZone}'
    WHERE cmd ? 'limitPeriods'
    UNION ALL
    SELECT value->'timeZone'
    FROM jsonb_array_elements(CASE
      WHEN command_type = 'booking.create' THEN entity->'attendees'
      ELSE '[]'::jsonb
    END)
  LOOP
    IF item IS DISTINCT FROM 'null'::jsonb AND (
      jsonb_typeof(item) IS DISTINCT FROM 'string'
      OR length(item#>>'{}') > 64
      OR ((item#>>'{}') ~* '^(GMT|UTC|UT)?[+-]'
          AND (item#>>'{}') !~* '^GMT[+-]0$')
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END IF;
  END LOOP;

  -- COMMAND SCOPE: every future write, including claim/expiry replacement, goes here.
  -- Raise PBC01 with a literal expected reason; never RETURN a failure after writes.
  BEGIN
    -- Shared claim path: later booking mutations opt in when their branches land.
    -- Keep this before resource locks and inside the command exception scope: a replay
    -- returns without taking resource locks, and a claim inserted by a command that
    -- later fails (e.g. allocation conflict) is rolled back with the rest of the scope.
    -- ON CONFLICT DO NOTHING is safe here (idempotency_keys, not allocations): the
    -- conflicting row is then locked and inspected explicitly.
    IF command_type IN ('booking.create', 'booking.reschedule', 'booking.setStatus')
       AND cmd->'idempotency' <> 'null'::jsonb THEN
      LOOP
        INSERT INTO __BOOKING_SCHEMA__.idempotency_keys (
          tenant_id, scope, key, request_hash, hash_version, created_at, expires_at
        ) VALUES (
          tenant, cmd#>>'{idempotency,scope}', cmd#>>'{idempotency,key}',
          cmd#>>'{idempotency,requestHash}', 1, command_time,
          (cmd#>>'{idempotency,expiresAt}')::timestamptz
        ) ON CONFLICT (tenant_id, scope, key) DO NOTHING;

        -- Inserted: this call owns the claim and proceeds to the write.
        IF FOUND THEN EXIT; END IF;

        SELECT * INTO claim FROM __BOOKING_SCHEMA__.idempotency_keys
          WHERE tenant_id = tenant AND scope = cmd#>>'{idempotency,scope}'
            AND key = cmd#>>'{idempotency,key}'
          FOR UPDATE;
        -- A concurrent purge/expiry replacement may remove the conflicting row.
        IF NOT FOUND THEN CONTINUE; END IF;

        -- An expired claim is replaced rather than replayed.
        IF claim.expires_at <= command_time THEN
          DELETE FROM __BOOKING_SCHEMA__.idempotency_keys
            WHERE tenant_id = tenant AND scope = claim.scope AND key = claim.key;
          CONTINUE;
        END IF;

        IF claim.hash_version <> 1 THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC02', MESSAGE = 'idempotency_hash_version_unsupported';
        END IF;
        IF claim.request_hash <> cmd#>>'{idempotency,requestHash}' THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'idempotency_mismatch';
        END IF;

        -- A live, matching claim must point at its booking; anything else is corruption.
        IF claim.booking_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM __BOOKING_SCHEMA__.bookings
          WHERE tenant_id = tenant AND id = claim.booking_id
        ) THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC02', MESSAGE = 'idempotency_state_invalid';
        END IF;
        RETURN jsonb_build_object(
          'ok', true, 'replayed', true, 'bookingId', claim.booking_id, 'affected', 0
        );
      END LOOP;
    END IF;

    -- Lock before comparing, so concurrent updates recheck the committed version.
    -- Positive versions never insert a missing entity; zero is checked by ON CONFLICT.
    IF command_type IN ('resource.upsert', 'schedule.upsert', 'bookingType.upsert', 'schedule.delete')
       AND cmd ? 'expectedVersion'
       AND (cmd->>'expectedVersion')::integer > 0 THEN
      CASE command_type
        WHEN 'resource.upsert' THEN
          SELECT version INTO current_version
          FROM __BOOKING_SCHEMA__.resources
          WHERE tenant_id = tenant AND id = entity->>'id'
          FOR UPDATE;
        WHEN 'schedule.upsert', 'schedule.delete' THEN
          SELECT version INTO current_version
          FROM __BOOKING_SCHEMA__.schedules
          WHERE tenant_id = tenant AND id = CASE WHEN command_type = 'schedule.delete'
            THEN cmd->>'scheduleId' ELSE entity->>'id' END
          FOR UPDATE;
        WHEN 'bookingType.upsert' THEN
          SELECT version INTO current_version
          FROM __BOOKING_SCHEMA__.booking_types
          WHERE tenant_id = tenant AND id = entity->>'id'
          FOR UPDATE;
      END CASE;

      IF current_version IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'not_found';
      END IF;

      IF current_version <> (cmd->>'expectedVersion')::integer THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
      END IF;
    END IF;

    IF command_type IN ('booking.create','booking.reschedule','booking.setStatus') THEN
      IF command_type = 'booking.create' THEN
        type_id := entity->>'bookingTypeId';
      ELSIF transferring THEN
        type_id := cmd#>>'{transfer,bookingTypeId}';
      ELSE
        -- Lock the type before any resource locks.
        SELECT booking_type_id INTO type_id FROM __BOOKING_SCHEMA__.bookings
        WHERE tenant_id = tenant AND id = cmd->>'bookingId';
      END IF;

      IF NOT rotate AND NOT transferring THEN
        -- Unlimited types share the existing read lock. Rechecking both NULLs
        -- after waiting makes a concurrent policy change take the stronger path.
        SELECT assignment_strategy, requires_confirmation INTO strategy, approval_policy FROM __BOOKING_SCHEMA__.booking_types
        WHERE tenant_id = tenant AND id = type_id
          AND per_day_limit IS NULL AND per_week_limit IS NULL
        FOR SHARE;
      END IF;
      IF rotate OR transferring OR NOT FOUND THEN
        SELECT version, assignment_strategy, last_awarded_resource_id, per_day_limit, per_week_limit,
          limit_time_zone, requires_confirmation
        INTO current_version, strategy, last_award, daily_cap, weekly_cap, limit_zone, approval_policy
        FROM __BOOKING_SCHEMA__.booking_types
        WHERE tenant_id = tenant AND id = type_id
          AND (NOT (rotate OR transferring) OR archived_at IS NULL)
        FOR NO KEY UPDATE;
      END IF;

      IF transferring AND (
        current_version IS DISTINCT FROM (cmd#>>'{transfer,expectedVersion}')::integer
        OR strategy <> 'collective' OR approval_policy
      ) THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
      END IF;
    END IF;

    IF command_type = 'booking.create' THEN
      -- Resolve the admission mode under the type lock. Legacy writers cannot
      -- confirm a booking that now requires review; hold decisions are grandfathered.
      IF approval_policy AND cmd ? 'holdTtlMinutes' THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_hold_unsupported';
      END IF;
      IF approval_policy <> (cmd ? 'requestApproval') THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_policy_changed';
      END IF;
      IF rotate THEN
        IF strategy IS DISTINCT FROM 'round-robin'
           OR current_version <> (cmd->>'expectedBookingTypeVersion')::integer THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
        END IF;
        IF EXISTS (
          SELECT value->>'resourceId' FROM jsonb_array_elements(allocations)
          EXCEPT
          SELECT resource_id FROM __BOOKING_SCHEMA__.booking_type_assignments
          WHERE tenant_id = tenant AND booking_type_id = entity->>'bookingTypeId'
        ) THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
      ELSE
        IF strategy = 'round-robin' THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
        END IF;
      END IF;

      -- DEC010: signed bigint total order. These keys share the single-bigint advisory key
      -- space with stack-kit's migration lock; a 64-bit hash collision would only make this
      -- writer queue behind a migration run, which takes that lock before any DDL.
      -- Every writer takes its resource locks in ascending key order, so two bookings
      -- sharing resources queue instead of deadlocking. Locks are taken before any
      -- insert so concurrent writers to the same resource serialize here.
      FOR resource_lock IN
        SELECT DISTINCT hashtextextended(jsonb_build_array(tenant, value->>'resourceId')::text, 0) AS lock_key
        FROM jsonb_array_elements(allocations)
        ORDER BY lock_key
      LOOP
        PERFORM pg_advisory_xact_lock(resource_lock);
      END LOOP;
      active := status IN ('held', 'pending', 'confirmed');
    ELSIF command_type IN ('booking.reschedule', 'booking.setStatus') THEN
      -- DEC011: use the same resource-before-booking lock order as create/reschedule.
      FOR resource_lock IN
        SELECT DISTINCT hashtextextended(jsonb_build_array(tenant, resource_id)::text, 0) AS lock_key
        FROM (
          SELECT resource_id FROM __BOOKING_SCHEMA__.allocations AS stored_allocation
          WHERE tenant_id = tenant AND stored_allocation.booking_id = cmd->>'bookingId'
          UNION ALL
          SELECT value->>'resourceId' FROM jsonb_array_elements(allocations)
          WHERE transferring
        ) AS resources
        ORDER BY lock_key
      LOOP
        PERFORM pg_advisory_xact_lock(resource_lock);
      END LOOP;

      SELECT version, updated_at, bookings.status, starts_at, ends_at, hold_expires_at,
        approval_required, booking_type_id, series_id
      INTO current_version, stored_updated_at, status, previous_booking_start, previous_booking_end,
        hold_deadline, managed_approval, previous_type_id, previous_series_id
      FROM __BOOKING_SCHEMA__.bookings
      WHERE tenant_id = tenant
        AND id = booking_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'not_found';
      END IF;
      IF current_version <> (cmd->>'expectedVersion')::integer THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
      END IF;

      IF cmd ? 'approvalAction' THEN
        IF NOT managed_approval OR status <> 'pending' THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_invalid_state';
        END IF;
        IF cmd->>'approvalAction' = 'approve' AND coalesce(injected_time, date_trunc('milliseconds', clock_timestamp())) >= previous_booking_start THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_expired';
        END IF;
      ELSIF managed_approval AND (
        status NOT IN ('pending','confirmed') OR
        (command_type = 'booking.reschedule' AND status <> 'confirmed') OR
        (command_type = 'booking.setStatus' AND cmd->>'status' <> 'cancelled')
      ) THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_invalid_state';
      END IF;

      -- Refuse invalid states here. Check successful decisions again after event publication.
      IF cmd ? 'holdAction' THEN
        IF hold_deadline IS NULL OR status <> 'held' THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'hold_invalid_state';
        END IF;
        decision_time := coalesce(injected_time, date_trunc('milliseconds', clock_timestamp()));
        IF cmd->>'holdAction' = 'confirm' AND decision_time >= hold_deadline THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'hold_expired';
        ELSIF cmd->>'holdAction' = 'expire' AND decision_time < hold_deadline THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'hold_not_due';
        END IF;
      ELSIF hold_deadline IS NOT NULL AND (
        -- Cancelling releases a hold. Once confirmed, the booking moves and cancels as usual.
        (status = 'held' AND command_type = 'booking.setStatus' AND cmd->>'status' = 'cancelled')
        OR (status = 'confirmed'
          AND (command_type = 'booking.reschedule' OR cmd->>'status' = 'cancelled'))
      ) IS NOT TRUE THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'hold_invalid_state';
      END IF;

      -- Both booking mutations advance updated_at by at least one millisecond.
      IF current_version = 2147483647
         OR stored_updated_at >= TIMESTAMPTZ '9999-12-31 23:59:59.999+00' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      IF command_type = 'booking.reschedule' THEN
        -- MVP reschedules cannot add, drop or replace resources. Check both directions
        -- so a partial allocation list cannot leave old ranges behind.
        IF transferring THEN
          SELECT min(seats) INTO previous_seats FROM __BOOKING_SCHEMA__.allocations a
          WHERE a.tenant_id = tenant AND a.booking_id = cmd->>'bookingId';
          IF status <> 'confirmed' OR previous_series_id IS NOT NULL OR previous_type_id = type_id
            OR previous_seats IS DISTINCT FROM requested_seats
            OR end_at - start_at <> previous_booking_end - previous_booking_start
            OR EXISTS (
              SELECT resource_id FROM __BOOKING_SCHEMA__.booking_type_assignments
              WHERE tenant_id = tenant AND booking_type_id = type_id
              EXCEPT SELECT value->>'resourceId' FROM jsonb_array_elements(allocations)
            ) OR EXISTS (
              SELECT value->>'resourceId' FROM jsonb_array_elements(allocations)
              EXCEPT SELECT resource_id FROM __BOOKING_SCHEMA__.booking_type_assignments
              WHERE tenant_id = tenant AND booking_type_id = type_id
            )
          THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;
        ELSIF EXISTS (
          SELECT resource_id, seats
          FROM __BOOKING_SCHEMA__.allocations AS stored_allocation
          WHERE tenant_id = tenant
            AND stored_allocation.booking_id = cmd->>'bookingId'
          EXCEPT
          SELECT value->>'resourceId', COALESCE((value->>'seats')::integer, 1) FROM jsonb_array_elements(allocations)
        ) OR EXISTS (
          SELECT value->>'resourceId', COALESCE((value->>'seats')::integer, 1) FROM jsonb_array_elements(allocations)
          EXCEPT
          SELECT resource_id, seats
          FROM __BOOKING_SCHEMA__.allocations AS stored_allocation
          WHERE tenant_id = tenant
            AND stored_allocation.booking_id = cmd->>'bookingId'
        ) THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
        active := status IN ('held', 'pending', 'confirmed');
      ELSE
        active := (cmd->>'blocking')::boolean;
        start_at := previous_booking_start;
        end_at := previous_booking_end;
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'resourceId', a.resource_id, 'seats', a.seats,
          'blockedStartsAt', a.blocked_starts_at, 'blockedEndsAt', a.blocked_ends_at
        )), '[]'::jsonb) INTO allocations
        FROM __BOOKING_SCHEMA__.allocations a
        WHERE a.tenant_id = tenant AND a.booking_id = cmd->>'bookingId';
      END IF;
    END IF;

    -- Validate preflight against locked configuration, after replay and resource locks.
    IF cmd ? 'admission' THEN
      IF command_type NOT IN ('booking.create','booking.reschedule')
        OR jsonb_typeof(cmd#>'{admission,resources}') IS DISTINCT FROM 'array'
        OR jsonb_typeof(cmd#>'{admission,bookingTypeVersion}') IS DISTINCT FROM 'number'
      THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      IF jsonb_array_length(cmd#>'{admission,resources}') <> jsonb_array_length(allocations)
        OR EXISTS (
          SELECT value->>'resourceId' FROM jsonb_array_elements(allocations)
          EXCEPT SELECT value->>'resourceId' FROM jsonb_array_elements(cmd#>'{admission,resources}')
        ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
      END IF;
      PERFORM 1 FROM __BOOKING_SCHEMA__.booking_types
        WHERE tenant_id = tenant AND id = type_id AND archived_at IS NULL
        AND version = (cmd#>>'{admission,bookingTypeVersion}')::integer FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
      END IF;
      FOR item IN SELECT value FROM jsonb_array_elements(cmd#>'{admission,resources}')
        ORDER BY (value->>'resourceId') COLLATE "C"
      LOOP
        PERFORM 1 FROM __BOOKING_SCHEMA__.resources r JOIN __BOOKING_SCHEMA__.schedules s
          ON s.tenant_id = r.tenant_id AND s.id = item->>'scheduleId'
          WHERE r.tenant_id = tenant AND r.id = item->>'resourceId' AND r.archived_at IS NULL
          AND r.version = (item->>'resourceVersion')::integer
          AND s.version = (item->>'scheduleVersion')::integer FOR SHARE OF r, s;
        IF NOT FOUND THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
        END IF;
      END LOOP;
    END IF;

    -- Sample after the resource locks: a confirmation of the same hold has either
    -- committed already or will read a later clock and be refused as hold_expired.
    IF command_type IN ('booking.create','booking.reschedule','booking.setStatus') THEN
      release_time := coalesce(injected_time, date_trunc('milliseconds', clock_timestamp()));
    END IF;

    IF active
       AND (command_type <> 'booking.setStatus' OR status NOT IN ('held','pending','confirmed'))
       AND (cmd#>>'{limitPeriods,timeZone}') IS DISTINCT FROM limit_zone THEN
      -- The command was computed against limits that have since changed zone or been removed.
      RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
    END IF;

    IF (daily_cap IS NOT NULL OR weekly_cap IS NOT NULL) AND active
       AND (command_type <> 'booking.setStatus' OR status NOT IN ('held','pending','confirmed')) THEN
      -- At REPEATABLE READ an advisory or row lock alone cannot refresh the
      -- snapshot. Fence acquisitions with a row version, without a visible edit.
      UPDATE __BOOKING_SCHEMA__.booking_types SET per_day_limit = per_day_limit
      WHERE tenant_id = tenant AND id = type_id;

      FOR period_unit, period_width, period_cap IN
        SELECT * FROM (VALUES ('day', interval '1 day', daily_cap),
                              ('week', interval '7 days', weekly_cap)) AS caps(unit, width, cap)
        WHERE cap IS NOT NULL
      LOOP
        IF limit_zone IS NOT NULL THEN
          -- Count against the calendar periods the service resolved in the limit's zone.
          -- For each limited unit they must be ascending, meet end to start, and cover
          -- the booked window; storage owns the caps and the atomic count.
          SELECT count(*) = 0,
            bool_and(previous_hi IS NULL OR previous_hi = lo)
              AND min(lo) <= start_at AND max(hi) >= end_at
          INTO periods_missing, periods_cover
          FROM (
            SELECT lo, hi, lag(hi) OVER (ORDER BY position) AS previous_hi
            FROM (
              SELECT (period->>'startsAt')::timestamptz AS lo,
                (period->>'endsAt')::timestamptz AS hi,
                position
              FROM jsonb_array_elements(cmd#>'{limitPeriods,periods}')
                WITH ORDINALITY AS p(period, position)
              WHERE period->>'unit' = period_unit
            ) AS unit_periods
          ) AS ordered_periods;
          IF periods_missing THEN
            -- No periods for a limited unit: that limit was added after the command was computed.
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
          END IF;
          IF periods_cover IS NOT TRUE THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;

          SELECT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(cmd#>'{limitPeriods,periods}') AS p(period)
            WHERE period->>'unit' = period_unit
              AND (
                SELECT count(*)
                FROM __BOOKING_SCHEMA__.bookings b
                WHERE b.tenant_id = tenant AND b.booking_type_id = type_id
                  AND b.status IN ('held','pending','confirmed')
                  AND (b.status <> 'held' OR b.hold_expires_at IS NULL OR b.hold_expires_at > release_time)
                  AND (command_type = 'booking.create' OR b.id <> cmd->>'bookingId')
                  AND tstzrange(b.starts_at, b.ends_at, '[)') &&
                    tstzrange((period->>'startsAt')::timestamptz, (period->>'endsAt')::timestamptz, '[)')
              ) >= period_cap
          ) INTO quota_full;
          IF quota_full THEN
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'booking_limit_reached';
          END IF;
          CONTINUE;
        END IF;

        first_period := date_trunc(period_unit, start_at AT TIME ZONE 'UTC');
        after_period := date_trunc(period_unit, (end_at - interval '1 millisecond') AT TIME ZONE 'UTC') + period_width;
        -- A booking contributes once to every period it touches. Sweep its
        -- first and after-last buckets, avoiding expansion of long bookings.
        WITH spans AS (
          SELECT greatest(first_period, date_trunc(period_unit, b.starts_at AT TIME ZONE 'UTC')) AS lo,
            least(after_period, date_trunc(period_unit,
              (b.ends_at - interval '1 millisecond') AT TIME ZONE 'UTC') + period_width) AS hi
          FROM __BOOKING_SCHEMA__.bookings b
          WHERE b.tenant_id = tenant AND b.booking_type_id = type_id
            AND b.status IN ('held','pending','confirmed')
            AND (b.status <> 'held' OR b.hold_expires_at IS NULL OR b.hold_expires_at > release_time)
            AND (command_type = 'booking.create' OR b.id <> cmd->>'bookingId')
            AND tstzrange(b.starts_at,b.ends_at,'[)') &&
              tstzrange(first_period AT TIME ZONE 'UTC',after_period AT TIME ZONE 'UTC','[)')
        ), changes AS (
          SELECT lo AS bucket, 1 AS delta FROM spans
          UNION ALL
          SELECT hi, -1 FROM spans
        ), usage AS (
          SELECT sum(sum(delta)) OVER (ORDER BY bucket) AS consumed FROM changes GROUP BY bucket
        )
        SELECT EXISTS (SELECT 1 FROM usage WHERE consumed >= period_cap) INTO quota_full;
        IF quota_full THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'booking_limit_reached';
        END IF;
      END LOOP;
    END IF;

    -- All relevant advisory locks are held. Sweep clipped [start,end) occupancy
    -- events, summing simultaneous arrivals and departures before taking a peak.
    -- The exclusive GiST constraint remains authoritative for capacity-one writes.
    IF command_type IN ('booking.create','booking.reschedule','booking.setStatus') THEN
      FOR item IN SELECT value FROM jsonb_array_elements(allocations) LOOP
        SELECT capacity INTO available_capacity FROM __BOOKING_SCHEMA__.resources
        WHERE tenant_id = tenant AND id = item->>'resourceId';
        IF NOT FOUND THEN
          RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'allocation_resource_missing';
        END IF;
        -- Advisory locking alone cannot refresh a REPEATABLE READ snapshot.
        -- A shared resource row version forces stale writers to retry. This
        -- private MVCC fence leaves configuration version and timestamps intact.
        IF active AND available_capacity > 1 THEN
          UPDATE __BOOKING_SCHEMA__.resources SET capacity = capacity
          WHERE tenant_id = tenant AND id = item->>'resourceId';
        END IF;
        requested_seats := COALESCE((item->>'seats')::integer, 1);
        -- A hold reserves capacity until its deadline and can never be confirmed after it.
        -- Release the exclusion claim an overdue hold still has on this locked resource.
        -- The hold keeps its status until the expiry sweep records the change and its event.
        IF active THEN
          UPDATE __BOOKING_SCHEMA__.allocations a
          SET blocking = false
          FROM __BOOKING_SCHEMA__.bookings b
          WHERE a.tenant_id = tenant AND a.resource_id = item->>'resourceId'
            AND a.blocking
            AND (command_type = 'booking.create' OR a.booking_id <> cmd->>'bookingId')
            AND tstzrange(a.blocked_starts_at, a.blocked_ends_at, '[)') &&
              tstzrange((item->>'blockedStartsAt')::timestamptz, (item->>'blockedEndsAt')::timestamptz, '[)')
            AND b.tenant_id = a.tenant_id AND b.id = a.booking_id
            AND b.status = 'held' AND b.hold_expires_at <= release_time;
        END IF;
        peak := 0;
        IF active AND (available_capacity > 1 OR rotate) THEN
          WITH candidates AS (
            SELECT a.seats, a.blocked_starts_at, a.blocked_ends_at
            FROM __BOOKING_SCHEMA__.allocations a
            WHERE a.tenant_id = tenant AND a.resource_id = item->>'resourceId'
              AND (command_type = 'booking.create' OR a.booking_id <> cmd->>'bookingId')
              AND a.blocking
              AND tstzrange(a.blocked_starts_at, a.blocked_ends_at, '[)') &&
                tstzrange((item->>'blockedStartsAt')::timestamptz, (item->>'blockedEndsAt')::timestamptz, '[)')
            UNION ALL
            SELECT a.seats, a.blocked_starts_at, a.blocked_ends_at
            FROM __BOOKING_SCHEMA__.allocations a
            WHERE a.tenant_id = tenant AND a.resource_id = item->>'resourceId'
              AND (command_type = 'booking.create' OR a.booking_id <> cmd->>'bookingId')
              AND a.capacity_mode = 'shared'
              AND tstzrange(a.blocked_starts_at, a.blocked_ends_at, '[)') &&
                tstzrange((item->>'blockedStartsAt')::timestamptz, (item->>'blockedEndsAt')::timestamptz, '[)')
              AND EXISTS (
                SELECT 1 FROM __BOOKING_SCHEMA__.bookings b
                WHERE b.tenant_id = a.tenant_id AND b.id = a.booking_id
                  AND b.status IN ('held','pending','confirmed')
                  AND (b.status <> 'held' OR b.hold_expires_at IS NULL OR b.hold_expires_at > release_time)
                OFFSET 0
              )
          ), occupied AS (
            SELECT seats,
              greatest(blocked_starts_at,(item->>'blockedStartsAt')::timestamptz) AS lo,
              least(blocked_ends_at,(item->>'blockedEndsAt')::timestamptz) AS hi
            FROM candidates
          ), deltas AS (
            SELECT lo AS instant, seats AS delta FROM occupied
            UNION ALL
            SELECT hi, -seats FROM occupied
          ), usage AS (
            SELECT sum(sum(delta)) OVER (ORDER BY instant) AS load FROM deltas GROUP BY instant
          )
          SELECT COALESCE(max(load),0) INTO peak FROM usage;
        END IF;
        IF peak + requested_seats > available_capacity THEN
          IF rotate THEN CONTINUE; END IF;
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'conflict';
        END IF;
        IF command_type = 'booking.create' OR transferring THEN
          available_allocations := available_allocations || jsonb_build_array(item || jsonb_build_object(
            'capacityMode', CASE WHEN available_capacity > 1 THEN 'shared' ELSE 'exclusive' END));
        END IF;
      END LOOP;
      IF command_type = 'booking.create' OR transferring THEN
        allocations := available_allocations;
      END IF;
    END IF;

    CASE command_type
      WHEN 'booking.create' THEN
        IF jsonb_typeof(entity->'metadata') IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(entity->'attendees') LOOP
          IF jsonb_typeof(item) IS DISTINCT FROM 'object'
             OR jsonb_typeof(item->'name') IS DISTINCT FROM 'string'
             OR jsonb_typeof(item->'email') IS DISTINCT FROM 'string'
             OR NOT item ?& ARRAY['timeZone', 'externalId', 'role']
             OR jsonb_typeof(item->'timeZone') NOT IN ('string', 'null')
             OR jsonb_typeof(item->'externalId') NOT IN ('string', 'null')
             OR jsonb_typeof(item->'role') NOT IN ('string', 'null')
             OR jsonb_typeof(item->'metadata') IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;
        END LOOP;

        IF rotate THEN
          -- The peak sweep removed candidates with insufficient seats under lock.
          SELECT candidate.value INTO chosen
          FROM jsonb_array_elements(allocations) AS candidate(value)
          ORDER BY CASE WHEN last_award IS NULL
                    OR (candidate.value->>'resourceId') COLLATE "C" > last_award COLLATE "C"
                    THEN 0 ELSE 1 END,
                   (candidate.value->>'resourceId') COLLATE "C"
          LIMIT 1;
          IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'conflict';
          END IF;

          allocations := jsonb_build_array(chosen);
          UPDATE __BOOKING_SCHEMA__.booking_types
          SET last_awarded_resource_id = chosen->>'resourceId'
          WHERE tenant_id = tenant AND id = entity->>'bookingTypeId';
        END IF;

        write_at := greatest((entity->>'createdAt')::timestamptz,
          (entity->>'updatedAt')::timestamptz, (cmd#>>'{event,at}')::timestamptz);

        IF series_wire AND (entity->>'seriesIndex')::integer > 0 AND NOT EXISTS (
          SELECT 1 FROM __BOOKING_SCHEMA__.bookings b
          WHERE b.tenant_id = tenant AND b.id = entity->>'seriesId'
            AND b.series_index = 0 AND b.booking_type_id = entity->>'bookingTypeId'
        ) THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;

        IF cmd ? 'requestApproval'
           AND coalesce(injected_time, date_trunc('milliseconds', clock_timestamp())) >= start_at THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_expired';
        END IF;

        IF cmd ? 'holdTtlMinutes' THEN
          decision_time := coalesce(injected_time, date_trunc('milliseconds', clock_timestamp()));
          IF decision_time >= start_at THEN
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'hold_expired';
          END IF;
          hold_deadline := least(start_at, decision_time + (cmd->>'holdTtlMinutes')::integer * interval '1 minute');
        END IF;

        INSERT INTO __BOOKING_SCHEMA__.bookings (
          tenant_id, id, booking_type_id, status, starts_at, ends_at, version,
          metadata, cancelled_at, cancellation_reason, created_at, updated_at, series_id, series_index, hold_expires_at, approval_required
        ) VALUES (
          tenant, booking_id, entity->>'bookingTypeId', status, start_at, end_at,
          (entity->>'version')::int, entity->'metadata',
          CASE WHEN entity->'cancellation' = 'null'::jsonb THEN NULL
            ELSE greatest((entity#>>'{cancellation,at}')::timestamptz, write_at) END,
          entity#>>'{cancellation,reason}', (entity->>'createdAt')::timestamptz, write_at,
          entity->>'seriesId', (entity->>'seriesIndex')::integer, hold_deadline, cmd ? 'requestApproval'
        );

        -- DEC018: JSON tuple identities avoid delimiter collisions.
        -- Never use ON CONFLICT here: exclusion violations must reach the handler.
        -- Inserts run in resource_id order (C collation, matching the write-path rule).
        FOR item IN
          SELECT value FROM jsonb_array_elements(allocations)
          ORDER BY (value->>'resourceId') COLLATE "C"
        LOOP
          INSERT INTO __BOOKING_SCHEMA__.allocations (
            tenant_id, id, booking_id, resource_id, starts_at, ends_at,
            blocked_starts_at, blocked_ends_at, blocking, capacity_mode, seats
          ) VALUES (
            tenant, jsonb_build_array(booking_id, 'allocation', item->>'resourceId')::text,
            booking_id, item->>'resourceId', (item->>'startsAt')::timestamptz,
            (item->>'endsAt')::timestamptz, (item->>'blockedStartsAt')::timestamptz,
            (item->>'blockedEndsAt')::timestamptz, active AND item->>'capacityMode' = 'exclusive',
            item->>'capacityMode', COALESCE((item->>'seats')::integer,1)
          );
        END LOOP;

        FOR item, attendee_ordinal IN
          SELECT value, ordinality - 1
          FROM jsonb_array_elements(entity->'attendees') WITH ORDINALITY
        LOOP
          INSERT INTO __BOOKING_SCHEMA__.attendees (
            ordinal, tenant_id, id, booking_id, name, email, time_zone, external_id, role, metadata
          ) VALUES (
            attendee_ordinal, tenant, jsonb_build_array(booking_id, 'attendee', attendee_ordinal)::text,
            booking_id, item->>'name', item->>'email', item->>'timeZone',
            item->>'externalId', coalesce(item->>'role', 'attendee'), item->'metadata'
          );
        END LOOP;

        INSERT INTO __BOOKING_SCHEMA__.booking_events (
          tenant_id, id, booking_id, type, payload, occurred_at, sequence
        ) VALUES (
          tenant, cmd#>>'{event,id}', booking_id, cmd#>>'{event,type}',
          cmd#>'{event,payload}', write_at, (entity->>'version')::integer
        );

        -- Bind the claim to its booking so later replays can return it.
        IF cmd->'idempotency' <> 'null'::jsonb THEN
          UPDATE __BOOKING_SCHEMA__.idempotency_keys SET booking_id = entity->>'id'
            WHERE tenant_id = tenant AND scope = cmd#>>'{idempotency,scope}'
              AND key = cmd#>>'{idempotency,key}';
        END IF;
      WHEN 'booking.reschedule' THEN
        -- The version guard and row lock make causal time independent of server clock skew.
        write_at := greatest((cmd#>>'{event,at}')::timestamptz, stored_updated_at + interval '1 millisecond');

        UPDATE __BOOKING_SCHEMA__.bookings
        SET starts_at = start_at,
            ends_at = end_at,
            booking_type_id = CASE WHEN transferring THEN type_id ELSE booking_type_id END,
            version = version + 1,
            updated_at = write_at
        WHERE tenant_id = tenant
          AND id = booking_id
          AND version = (cmd->>'expectedVersion')::integer;

        IF transferring THEN
          DELETE FROM __BOOKING_SCHEMA__.allocations AS old
          WHERE old.tenant_id = tenant AND old.booking_id = cmd->>'bookingId';
          -- DEC018: JSON tuple identities avoid delimiter collisions.
          -- Never use ON CONFLICT here: exclusion violations must reach the handler.
          -- Inserts run in resource_id order (C collation, matching the write-path rule).
          FOR item IN
            SELECT value FROM jsonb_array_elements(allocations)
            ORDER BY (value->>'resourceId') COLLATE "C"
          LOOP
            INSERT INTO __BOOKING_SCHEMA__.allocations (
              tenant_id, id, booking_id, resource_id, starts_at, ends_at,
              blocked_starts_at, blocked_ends_at, blocking, capacity_mode, seats
            ) VALUES (
              tenant, jsonb_build_array(booking_id, 'allocation', item->>'resourceId')::text,
              booking_id, item->>'resourceId', (item->>'startsAt')::timestamptz,
              (item->>'endsAt')::timestamptz, (item->>'blockedStartsAt')::timestamptz,
              (item->>'blockedEndsAt')::timestamptz, active AND item->>'capacityMode' = 'exclusive',
              item->>'capacityMode', COALESCE((item->>'seats')::integer,1)
            );
          END LOOP;
        ELSE
          -- Update existing rows: exclusion ignores each row's own previous range (N6).
          FOR item IN
            SELECT value FROM jsonb_array_elements(allocations)
            ORDER BY (value->>'resourceId') COLLATE "C"
          LOOP
            UPDATE __BOOKING_SCHEMA__.allocations AS stored_allocation
            SET starts_at = (item->>'startsAt')::timestamptz,
                ends_at = (item->>'endsAt')::timestamptz,
                blocked_starts_at = (item->>'blockedStartsAt')::timestamptz,
                blocked_ends_at = (item->>'blockedEndsAt')::timestamptz
            WHERE tenant_id = tenant
              AND stored_allocation.booking_id = cmd->>'bookingId'
              AND resource_id = item->>'resourceId';
          END LOOP;
        END IF;

        INSERT INTO __BOOKING_SCHEMA__.booking_events (
          tenant_id, id, booking_id, type, payload, occurred_at, sequence
        ) VALUES (
          tenant, cmd#>>'{event,id}', booking_id, cmd#>>'{event,type}',
          cmd#>'{event,payload}', write_at, current_version + 1
        );

        IF cmd->'idempotency' <> 'null'::jsonb THEN
          UPDATE __BOOKING_SCHEMA__.idempotency_keys
          SET booking_id = cmd->>'bookingId'
          WHERE tenant_id = tenant
            AND scope = cmd#>>'{idempotency,scope}'
            AND key = cmd#>>'{idempotency,key}';
        END IF;
      WHEN 'booking.setStatus' THEN
        -- The version guard and row lock make causal time independent of server clock skew.
        write_at := greatest((cmd#>>'{event,at}')::timestamptz, stored_updated_at + interval '1 millisecond');

        UPDATE __BOOKING_SCHEMA__.bookings
        SET status = cmd->>'status',
            cancelled_at = CASE WHEN cmd->'cancellation' = 'null'::jsonb THEN NULL
              ELSE greatest((cmd#>>'{cancellation,at}')::timestamptz, write_at) END,
            cancellation_reason = cmd#>>'{cancellation,reason}',
            version = version + 1,
            updated_at = write_at
        WHERE tenant_id = tenant
          AND id = booking_id
          AND version = (cmd->>'expectedVersion')::integer;

        -- R2/I4: re-enabling blocking invokes exclusion on every existing range.
        -- A conflict rolls back the booking, earlier flags and claim together.
        FOR item IN
          SELECT to_jsonb(stored_allocation)
          FROM __BOOKING_SCHEMA__.allocations AS stored_allocation
          WHERE tenant_id = tenant
            AND stored_allocation.booking_id = cmd->>'bookingId'
          ORDER BY resource_id COLLATE "C"
        LOOP
          UPDATE __BOOKING_SCHEMA__.allocations AS stored_allocation
          SET blocking = (cmd->>'blocking')::boolean AND stored_allocation.capacity_mode = 'exclusive'
          WHERE tenant_id = tenant
            AND stored_allocation.booking_id = cmd->>'bookingId'
            AND resource_id = item->>'resource_id';
        END LOOP;

        INSERT INTO __BOOKING_SCHEMA__.booking_events (
          tenant_id, id, booking_id, type, payload, occurred_at, sequence
        ) VALUES (
          tenant, cmd#>>'{event,id}', booking_id, cmd#>>'{event,type}',
          cmd#>'{event,payload}', write_at, current_version + 1
        );

        IF cmd->'idempotency' <> 'null'::jsonb THEN
          UPDATE __BOOKING_SCHEMA__.idempotency_keys
          SET booking_id = cmd->>'bookingId'
          WHERE tenant_id = tenant
            AND scope = cmd#>>'{idempotency,scope}'
            AND key = cmd#>>'{idempotency,key}';
        END IF;
      WHEN 'resource.upsert' THEN
        -- Retain the validation suite's failure-injection anchor as an inert comment.
        -- RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'command_not_implemented'; -- US001f
        IF NOT entity ?& ARRAY['kind', 'name', 'defaultScheduleId', 'metadata', 'archivedAt']
           OR jsonb_typeof(entity->'kind') IS DISTINCT FROM 'string'
           OR jsonb_typeof(entity->'name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(entity->'metadata') IS DISTINCT FROM 'object'
           OR jsonb_typeof(entity->'defaultScheduleId') NOT IN ('string', 'null') THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;

        INSERT INTO __BOOKING_SCHEMA__.resources (
          tenant_id, id, kind, name, default_schedule_id, metadata,
          archived_at, created_at, updated_at, capacity
        )
        VALUES (
          tenant, entity->>'id', entity->>'kind', entity->>'name',
          entity->>'defaultScheduleId', entity->'metadata',
          (entity->>'archivedAt')::timestamptz,
          (entity->>'createdAt')::timestamptz,
          (entity->>'updatedAt')::timestamptz, COALESCE((entity->>'capacity')::integer,1)
        )
        ON CONFLICT (tenant_id, id) DO UPDATE
        SET kind = EXCLUDED.kind,
            name = EXCLUDED.name,
            -- Keep the previous default through RETURNING until we can inspect
            -- assignments using a fresh snapshot after any ON CONFLICT wait.
            default_schedule_id = COALESCE(EXCLUDED.default_schedule_id, resources.default_schedule_id),
            metadata = EXCLUDED.metadata,
            archived_at = EXCLUDED.archived_at,
            updated_at = EXCLUDED.updated_at,
            version = resources.version + 1
        WHERE (NOT (entity ? 'capacity') OR EXCLUDED.capacity = resources.capacity)
          AND COALESCE((cmd->>'expectedVersion')::integer, -1) <> 0
        RETURNING default_schedule_id INTO locked_default;

        -- The unique index also catches a concurrent insert after this statement began.
        -- Stop before replacing children or changing a resource's default schedule.
        IF NOT FOUND THEN
          IF COALESCE((cmd->>'expectedVersion')::integer,-1) <> 0 AND entity ? 'capacity'
             AND EXISTS (SELECT 1 FROM __BOOKING_SCHEMA__.resources
               WHERE tenant_id = tenant AND id = entity->>'id' AND capacity <> (entity->>'capacity')::integer) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
        END IF;

        -- An insert or an already-null default needs no further work. In particular,
        -- don't reject unrelated edits to legacy resources that never had a schedule.
        IF entity->'defaultScheduleId' = 'null'::jsonb AND locked_default IS NOT NULL THEN
          IF EXISTS (
            SELECT 1
            FROM __BOOKING_SCHEMA__.booking_type_assignments assignment
            JOIN __BOOKING_SCHEMA__.booking_types booking_type
              ON booking_type.tenant_id = assignment.tenant_id
             AND booking_type.id = assignment.booking_type_id
            WHERE assignment.tenant_id = tenant
              AND assignment.resource_id = entity->>'id'
              AND assignment.schedule_id IS NULL
              AND booking_type.archived_at IS NULL
          ) THEN
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'conflict';
          END IF;

          UPDATE __BOOKING_SCHEMA__.resources
          SET default_schedule_id = NULL
          WHERE tenant_id = tenant AND id = entity->>'id';
        END IF;

        RETURN jsonb_build_object(
          'ok', true, 'replayed', false, 'bookingId', NULL, 'affected', 1
        );
      WHEN 'schedule.delete' THEN
        -- Both resource defaults and assignment references use NO ACTION in 0001.
        -- Catch only this branch's FK failure; the command scope restores all writes.
        BEGIN
          DELETE FROM __BOOKING_SCHEMA__.schedules
          WHERE tenant_id = tenant AND id = cmd->>'scheduleId';

          IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'not_found';
          END IF;
        EXCEPTION WHEN foreign_key_violation THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'conflict';
        END;

        RETURN jsonb_build_object(
          'ok', true, 'replayed', false, 'bookingId', NULL, 'affected', 1
        );
      WHEN 'schedule.upsert', 'schedule.setOverrides' THEN
        DECLARE
          target_schedule_id text;
          replacement_overrides jsonb;
          date_override jsonb;
          interval_value jsonb;
          child_ordinal bigint;
          override_date date;
          start_minute integer;
          end_minute integer;
        BEGIN
          IF command_type = 'schedule.upsert' THEN
            IF NOT entity ?& ARRAY['resourceId', 'name', 'timeZone', 'rules', 'overrides']
               OR jsonb_typeof(entity->'resourceId') NOT IN ('string', 'null')
               OR jsonb_typeof(entity->'name') IS DISTINCT FROM 'string'
               OR jsonb_typeof(entity->'timeZone') IS DISTINCT FROM 'string'
               OR jsonb_typeof(entity->'rules') IS DISTINCT FROM 'array'
               OR jsonb_typeof(entity->'overrides') IS DISTINCT FROM 'array' THEN
              RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
            END IF;

            target_schedule_id := entity->>'id';
            replacement_overrides := entity->'overrides';

            -- The parent row lock serializes complete aggregate replacements, including
            -- override-only commands. Preserve creation time on existing schedules.
            INSERT INTO __BOOKING_SCHEMA__.schedules (
              tenant_id, id, resource_id, name, time_zone, created_at, updated_at
            )
            VALUES (
              tenant, target_schedule_id, entity->>'resourceId', entity->>'name',
              entity->>'timeZone', (entity->>'createdAt')::timestamptz,
              (entity->>'updatedAt')::timestamptz
            )
            ON CONFLICT (tenant_id, id) DO UPDATE
            SET resource_id = EXCLUDED.resource_id,
                name = EXCLUDED.name,
                time_zone = EXCLUDED.time_zone,
                updated_at = greatest(EXCLUDED.updated_at, schedules.updated_at + interval '1 millisecond'),
                version = schedules.version + 1
            WHERE COALESCE((cmd->>'expectedVersion')::integer, -1) <> 0
            RETURNING updated_at INTO stored_updated_at;

            -- The unique index also catches a concurrent insert after this statement began.
            -- Stop before replacing children or changing a resource's default schedule.
            IF NOT FOUND THEN
              RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
            END IF;

            IF cmd ? 'defaultForResourceId' THEN
              UPDATE __BOOKING_SCHEMA__.resources
              SET default_schedule_id = target_schedule_id,
                  version = version + 1,
                  updated_at = (cmd->>'resourceUpdatedAt')::timestamptz
              WHERE tenant_id = tenant AND id = cmd->>'defaultForResourceId';

              IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'not_found';
              END IF;
            END IF;

            DELETE FROM __BOOKING_SCHEMA__.schedule_rules
            WHERE tenant_id = tenant
              AND schedule_rules.schedule_id = target_schedule_id;

            FOR item, child_ordinal IN
              SELECT value, ordinality - 1
              FROM jsonb_array_elements(entity->'rules') WITH ORDINALITY
            LOOP
              IF jsonb_typeof(item) IS DISTINCT FROM 'object'
                 OR jsonb_typeof(item->'weekday') IS DISTINCT FROM 'number'
                 OR (item->>'weekday') !~ '^[1-7]$'
                 OR jsonb_typeof(item->'start') IS DISTINCT FROM 'string'
                 OR (item->>'start') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                 OR jsonb_typeof(item->'end') IS DISTINCT FROM 'string'
                 OR (item->>'end') !~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
              END IF;

              start_minute := split_part(item->>'start', ':', 1)::integer * 60
                + split_part(item->>'start', ':', 2)::integer;
              end_minute := split_part(item->>'end', ':', 1)::integer * 60
                + split_part(item->>'end', ':', 2)::integer;

              IF end_minute <= start_minute THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
              END IF;

              INSERT INTO __BOOKING_SCHEMA__.schedule_rules (
                tenant_id, id, schedule_id, weekday, start_minute, end_minute
              )
              VALUES (
                tenant, jsonb_build_array(target_schedule_id, 'rule', child_ordinal)::text,
                target_schedule_id, (item->>'weekday')::smallint, start_minute, end_minute
              );
            END LOOP;
          ELSE
            target_schedule_id := cmd->>'scheduleId';
            replacement_overrides := cmd->'overrides';

            SELECT version INTO current_version
            FROM __BOOKING_SCHEMA__.schedules
            WHERE tenant_id = tenant
              AND id = target_schedule_id
            FOR UPDATE;

            IF NOT FOUND THEN
              RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'not_found';
            END IF;

            IF cmd ? 'expectedVersion'
               AND current_version <> (cmd->>'expectedVersion')::integer THEN
              RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
            END IF;

            UPDATE __BOOKING_SCHEMA__.schedules
            SET version = version + 1,
                updated_at = greatest((cmd->>'updatedAt')::timestamptz, updated_at + interval '1 millisecond')
            WHERE tenant_id = tenant
              AND id = target_schedule_id
            RETURNING updated_at INTO stored_updated_at;
          END IF;

          -- Strictly increasing milliseconds must still fit the public UTC year domain.
          IF stored_updated_at > TIMESTAMPTZ '9999-12-31 23:59:59.999+00' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;

          IF (
            SELECT count(*) <> count(DISTINCT value->>'date')
            FROM jsonb_array_elements(replacement_overrides)
          ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;

          DELETE FROM __BOOKING_SCHEMA__.schedule_overrides
          WHERE tenant_id = tenant
            AND schedule_overrides.schedule_id = target_schedule_id
            AND (
              command_type = 'schedule.upsert'
              OR to_char(date, 'YYYY-MM-DD') IN (
                SELECT value->>'date'
                FROM jsonb_array_elements(replacement_overrides)
              )
            );

          FOR date_override IN
            SELECT value FROM jsonb_array_elements(replacement_overrides)
          LOOP
            IF jsonb_typeof(date_override) IS DISTINCT FROM 'object'
               OR jsonb_typeof(date_override->'date') IS DISTINCT FROM 'string'
               OR (date_override->>'date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
               OR jsonb_typeof(date_override->'intervals') IS DISTINCT FROM 'array' THEN
              RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
            END IF;

            BEGIN
              override_date := (date_override->>'date')::date;
            EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
              RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
            END;

            -- One paired-null row represents an explicitly closed date (C7).
            -- Empty setOverrides input retains existing dates; upsert replaces the aggregate.
            IF jsonb_array_length(date_override->'intervals') = 0 THEN
              INSERT INTO __BOOKING_SCHEMA__.schedule_overrides (
                tenant_id, id, schedule_id, date, start_minute, end_minute
              )
              VALUES (
                tenant, jsonb_build_array(target_schedule_id, 'override', date_override->>'date', 0)::text,
                target_schedule_id, override_date, NULL, NULL
              );
            END IF;

            FOR interval_value, child_ordinal IN
              SELECT value, ordinality - 1
              FROM jsonb_array_elements(date_override->'intervals') WITH ORDINALITY
            LOOP
              IF jsonb_typeof(interval_value) IS DISTINCT FROM 'object'
                 OR jsonb_typeof(interval_value->'start') IS DISTINCT FROM 'string'
                 OR (interval_value->>'start') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                 OR jsonb_typeof(interval_value->'end') IS DISTINCT FROM 'string'
                 OR (interval_value->>'end') !~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
              END IF;

              start_minute := split_part(interval_value->>'start', ':', 1)::integer * 60
                + split_part(interval_value->>'start', ':', 2)::integer;
              end_minute := split_part(interval_value->>'end', ':', 1)::integer * 60
                + split_part(interval_value->>'end', ':', 2)::integer;

              IF end_minute <= start_minute THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
              END IF;

              INSERT INTO __BOOKING_SCHEMA__.schedule_overrides (
                tenant_id, id, schedule_id, date, start_minute, end_minute
              )
              VALUES (
                tenant, jsonb_build_array(target_schedule_id, 'override', date_override->>'date', child_ordinal)::text,
                target_schedule_id, override_date, start_minute, end_minute
              );
            END LOOP;
          END LOOP;

          RETURN jsonb_build_object(
            'ok', true, 'replayed', false, 'bookingId', NULL, 'affected', 1
          );
        END;
      WHEN 'bookingType.upsert' THEN
        IF NOT entity ?& ARRAY[
             'name', 'slug', 'durationMinutes', 'slotIntervalMinutes',
             'bufferBeforeMinutes', 'bufferAfterMinutes', 'minNoticeMinutes',
             'bookingWindow', 'metadata', 'archivedAt'
           ]
           OR jsonb_typeof(entity->'name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(entity->'slug') NOT IN ('string', 'null')
           OR jsonb_typeof(entity->'metadata') IS DISTINCT FROM 'object'
           OR jsonb_typeof(entity->'bookingWindow') IS DISTINCT FROM 'object'
           OR entity#>'{bookingWindow,kind}' IS DISTINCT FROM '"rolling"'::jsonb THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;

        -- Reject fractional, out-of-range and nonnumeric minute values before casts.
        FOREACH field IN ARRAY ARRAY[
          'durationMinutes', 'slotIntervalMinutes', 'bufferBeforeMinutes',
          'bufferAfterMinutes', 'minNoticeMinutes'
        ] LOOP
          IF jsonb_typeof(entity->field) IS DISTINCT FROM 'number'
             OR (entity->>field) !~ '^[0-9]+$'
             OR (entity->>field)::numeric > 2147483647 THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;
        END LOOP;

        -- Core requires Number.isSafeInteger((days + 1) * 86_400_000).
        -- Buffers share the 366-day duration cap, so a blocked window around any
        -- supported instant stays inside the supported years.
        IF (entity->>'durationMinutes')::integer = 0
           OR (entity->>'durationMinutes')::integer > 527040
           OR (entity->>'slotIntervalMinutes')::integer = 0
           OR (entity->>'bufferBeforeMinutes')::integer > 527040
           OR (entity->>'bufferAfterMinutes')::integer > 527040
           OR jsonb_typeof(entity#>'{bookingWindow,days}') IS DISTINCT FROM 'number'
           OR (entity#>>'{bookingWindow,days}') !~ '^[0-9]+$'
           OR (entity#>>'{bookingWindow,days}')::numeric > 3660 THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
        END IF;

        -- Upserting the parent locks it until transaction end, serializing complete
        -- replacements for this booking type. Existing creation time is immutable.
        INSERT INTO __BOOKING_SCHEMA__.booking_types (
          tenant_id, id, name, slug, duration_minutes, slot_interval_minutes,
          buffer_before_minutes, buffer_after_minutes, min_notice_minutes,
          booking_window, metadata, archived_at, created_at, updated_at, assignment_strategy,
          per_day_limit, per_week_limit, limit_time_zone, requires_confirmation
        )
        VALUES (
          tenant, entity->>'id', entity->>'name', entity->>'slug',
          (entity->>'durationMinutes')::integer, (entity->>'slotIntervalMinutes')::integer,
          (entity->>'bufferBeforeMinutes')::integer, (entity->>'bufferAfterMinutes')::integer,
          (entity->>'minNoticeMinutes')::integer, entity->'bookingWindow', entity->'metadata',
          (entity->>'archivedAt')::timestamptz,
          (entity->>'createdAt')::timestamptz, (entity->>'updatedAt')::timestamptz,
          COALESCE(entity->>'assignmentStrategy', 'collective'),
          (entity#>>'{bookingLimits,perDay}')::integer, (entity#>>'{bookingLimits,perWeek}')::integer,
          entity#>>'{bookingLimits,timeZone}',
          COALESCE((entity->>'requiresConfirmation')::boolean, false)
        )
        ON CONFLICT (tenant_id, id) DO UPDATE
        SET requires_confirmation = COALESCE((entity->>'requiresConfirmation')::boolean, booking_types.requires_confirmation),
            per_day_limit = CASE WHEN limits_wire THEN EXCLUDED.per_day_limit ELSE booking_types.per_day_limit END,
            per_week_limit = CASE WHEN limits_wire THEN EXCLUDED.per_week_limit ELSE booking_types.per_week_limit END,
            limit_time_zone = CASE WHEN limits_wire THEN EXCLUDED.limit_time_zone ELSE booking_types.limit_time_zone END,
            assignment_strategy = COALESCE(entity->>'assignmentStrategy', booking_types.assignment_strategy),
            last_awarded_resource_id = CASE
              WHEN entity ? 'assignmentStrategy' AND EXCLUDED.assignment_strategy <> booking_types.assignment_strategy
              THEN NULL ELSE booking_types.last_awarded_resource_id END,
            name = EXCLUDED.name,
            slug = EXCLUDED.slug,
            duration_minutes = EXCLUDED.duration_minutes,
            slot_interval_minutes = EXCLUDED.slot_interval_minutes,
            buffer_before_minutes = EXCLUDED.buffer_before_minutes,
            buffer_after_minutes = EXCLUDED.buffer_after_minutes,
            min_notice_minutes = EXCLUDED.min_notice_minutes,
            booking_window = EXCLUDED.booking_window,
            metadata = EXCLUDED.metadata,
            archived_at = EXCLUDED.archived_at,
            updated_at = EXCLUDED.updated_at,
            version = booking_types.version + 1
        WHERE COALESCE((cmd->>'expectedVersion')::integer, -1) <> 0;

        -- The unique index also catches a concurrent insert after this statement began.
        -- Stop before replacing children or changing a resource's default schedule.
        IF NOT FOUND THEN
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'version_mismatch';
        END IF;

        -- Lock in resource order before replacing the old assignments. FK key locks
        -- alone do not conflict with an archive. Keeping a reference is not a new
        -- assignment. An archived type can also drop a schedule during cleanup.
        FOR item IN
          SELECT value FROM jsonb_array_elements(allocations)
          ORDER BY (value->>'resourceId') COLLATE "C"
        LOOP
          -- Retained defaults are fenced below too. Acquire their locks in this
          -- same pass so two edits cannot take retained and new rows in reverse.
          SELECT archived_at INTO resource_archived_at
          FROM __BOOKING_SCHEMA__.resources
          WHERE tenant_id = tenant AND id = item->>'resourceId'
          FOR NO KEY UPDATE;

          IF resource_archived_at IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM __BOOKING_SCHEMA__.booking_type_assignments a
            WHERE a.tenant_id = tenant AND a.booking_type_id = entity->>'id'
              AND a.resource_id = item->>'resourceId'
              AND (a.schedule_id IS NOT DISTINCT FROM (item->>'scheduleId')
                OR (entity->'archivedAt' <> 'null'::jsonb AND item->'scheduleId' = 'null'::jsonb))
          ) THEN
            RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'conflict';
          END IF;
        END LOOP;

        DELETE FROM __BOOKING_SCHEMA__.booking_type_assignments
        WHERE tenant_id = tenant
          AND booking_type_id = entity->>'id';

        FOR item IN
          SELECT value FROM jsonb_array_elements(allocations)
          ORDER BY (value->>'resourceId') COLLATE "C"
        LOOP
          IF NOT item ? 'scheduleId'
             OR jsonb_typeof(item->'scheduleId') NOT IN ('string', 'null') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
          END IF;

          INSERT INTO __BOOKING_SCHEMA__.booking_type_assignments (
            tenant_id, booking_type_id, resource_id, schedule_id
          )
          VALUES (
            tenant, entity->>'id', item->>'resourceId', item->>'scheduleId'
          );

          -- schedule_required: an active assignment without its own schedule uses the
          -- resource's default. The resource-side check cannot see this uncommitted type, so
          -- fence the resource row here. The UPDATE waits for a transaction clearing the
          -- default and rereads the row after it commits; at REPEATABLE READ a clear that
          -- commits after this snapshot, or one whose snapshot predates this fence, fails
          -- with a serialization error instead. Assignments are sorted, so fences on several
          -- resources are taken in one order, after the booking type row like booking writes.
          -- This must stay a write, not FOR SHARE or FOR KEY SHARE: only a new row version
          -- makes a REPEATABLE READ clear whose snapshot predates this type fail; a share
          -- lock leaves the version unchanged and that stale clear would commit. The cost:
          -- REPEATABLE READ bookings on this resource that overlap the edit fail with 40001,
          -- READ COMMITTED ones wait for it, and a transaction that books this type after
          -- holding the resource can deadlock (40P01) with the edit. All are retryable.
          IF item->'scheduleId' = 'null'::jsonb AND entity->'archivedAt' = 'null'::jsonb THEN
            UPDATE __BOOKING_SCHEMA__.resources SET default_schedule_id = default_schedule_id
            WHERE tenant_id = tenant AND id = item->>'resourceId'
              AND default_schedule_id IS NOT NULL;
            IF NOT FOUND THEN
              RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'conflict';
            END IF;
          END IF;
        END LOOP;

        RETURN jsonb_build_object(
          'ok', true, 'replayed', false, 'bookingId', NULL, 'affected', 1
        );
      WHEN 'idempotency.purgeExpired' THEN
        DELETE FROM __BOOKING_SCHEMA__.idempotency_keys
          WHERE tenant_id = tenant
            AND expires_at <= least((cmd->>'before')::timestamptz, command_time);
        GET DIAGNOSTICS affected = ROW_COUNT;
        RETURN jsonb_build_object(
          'ok', true, 'replayed', false, 'bookingId', NULL, 'affected', affected
        );
      ELSE
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command_invalid';
    END CASE;

    -- Only the three booking writes reach this point. Publish a series after its
    -- last occurrence has acquired all resource locks, before the final clock sample.
    -- A wait for the tenant event counter must also count against the deadline.
    IF cmd#>'{admission,completeSeries}' = 'true'::jsonb
       AND current_setting('booking.defer_series_events', true) = 'on' THEN
      SET CONSTRAINTS __BOOKING_SCHEMA__.flush_booking_event IMMEDIATE;
    END IF;

    -- Replays have returned above. Any refusal rolls back the event, cursor,
    -- idempotency claim and reservation together in the command subtransaction.
    decision_time := coalesce(injected_time, date_trunc('milliseconds', clock_timestamp()));
    IF (cmd ? 'requestApproval' OR cmd->>'approvalAction' = 'approve')
       AND decision_time >= start_at THEN
      RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'approval_expired';
    END IF;
    IF (cmd ? 'holdTtlMinutes' OR cmd->>'holdAction' = 'confirm')
       AND decision_time >= hold_deadline THEN
      RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'hold_expired';
    END IF;
    IF decision_time >= (cmd->>'originalStartsAt')::timestamptz THEN
      RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'booking_started';
    END IF;
    IF decision_time > (cmd#>>'{admission,noticeThrough}')::timestamptz THEN
      RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = 'min_notice';
    END IF;

    RETURN jsonb_build_object(
      'ok', true, 'replayed', false, 'bookingId', booking_id, 'affected', 1
    );
  -- Only the documented expected outcomes become results; everything else re-raises
  -- so the driver-error normalizer sees the original SQLSTATE.
  EXCEPTION
    WHEN SQLSTATE 'PBC01' THEN
      GET STACKED DIAGNOSTICS failure_reason = MESSAGE_TEXT;
      IF failure_reason NOT IN ('booking_started', 'min_notice', 'approval_policy_changed', 'approval_invalid_state', 'approval_hold_unsupported', 'approval_expired', 'hold_expired', 'hold_not_due', 'hold_invalid_state', 'booking_limit_reached', 'conflict', 'version_mismatch', 'idempotency_mismatch', 'not_found') THEN
        RAISE;
      END IF;
      RETURN jsonb_build_object('ok', false, 'reason', failure_reason);
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
      IF command_type <> 'bookingType.upsert'
         OR violated_constraint IS DISTINCT FROM 'booking_types_slug_unique' THEN
        RAISE;
      END IF;
      RETURN jsonb_build_object('ok', false, 'reason', 'slug_taken');
    WHEN exclusion_violation THEN
      GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
      IF violated_constraint IS DISTINCT FROM 'allocations_no_overlap' THEN
        RAISE;
      END IF;
      RETURN jsonb_build_object('ok', false, 'reason', 'conflict');
  END;
END
$command$;

REVOKE ALL ON FUNCTION __BOOKING_SCHEMA__.execute_command(jsonb) FROM PUBLIC;

-- Default privileges can name arbitrary application roles. Keep only the owner;
-- the application explicitly grants its server role access after installation.
DO $command_grants$
DECLARE
  grantee_name text;
BEGIN
  FOR grantee_name IN
    SELECT DISTINCT role.rolname
    FROM pg_proc AS procedure
    CROSS JOIN LATERAL aclexplode(procedure.proacl) AS privilege
    JOIN pg_roles AS role ON role.oid = privilege.grantee
    WHERE procedure.oid = '__BOOKING_SCHEMA__.execute_command(jsonb)'::regprocedure
      AND privilege.privilege_type = 'EXECUTE'
      AND privilege.grantee <> procedure.proowner
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION __BOOKING_SCHEMA__.execute_command(jsonb) FROM %I',
      grantee_name
    );
  END LOOP;
END
$command_grants$;

SELECT set_config('search_path', current_setting('booking.saved_search_path'), true);
`;
