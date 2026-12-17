/** `usageMeteringSchema` exactly as @makerkit/usage-metering 0.1 exported it, for the upgrade test. */
export const previewSchema = `
CREATE TABLE makerkit_usage_event (
  tenant_id text NOT NULL,
  meter text NOT NULL,
  idempotency_key text NOT NULL,
  quantity bigint NOT NULL CHECK (quantity <> 0),
  occurred_at timestamptz(3) NOT NULL,
  adjustment_of text,
  is_original boolean GENERATED ALWAYS AS (adjustment_of IS NULL) STORED,
  adjustment_requires_original boolean GENERATED ALWAYS AS (true) STORED,
  CHECK (adjustment_of IS NOT NULL OR quantity > 0),
  CHECK (adjustment_of IS DISTINCT FROM idempotency_key),
  PRIMARY KEY (tenant_id, meter, idempotency_key),
  UNIQUE (tenant_id, meter, idempotency_key, occurred_at, is_original),
  FOREIGN KEY (tenant_id, meter, adjustment_of, occurred_at, adjustment_requires_original)
    REFERENCES makerkit_usage_event (tenant_id, meter, idempotency_key, occurred_at, is_original)
);
CREATE INDEX makerkit_usage_window ON makerkit_usage_event (tenant_id,meter,occurred_at);

CREATE TABLE makerkit_usage_daily (
  tenant_id text NOT NULL,
  meter text NOT NULL,
  day_start timestamptz NOT NULL,
  shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 31),
  quantity numeric NOT NULL,
  events bigint NOT NULL CHECK (events > 0),
  PRIMARY KEY (tenant_id, meter, day_start, shard)
);

CREATE FUNCTION makerkit_usage_accumulate_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_SCHEMA IS DISTINCT FROM current_setting('makerkit.usage_schema', true)
    OR TG_TABLE_NAME <> 'makerkit_usage_event' THEN
    RAISE EXCEPTION 'Usage rollup trigger requires the installed event table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  EXECUTE format($rollup$
    INSERT INTO %I.makerkit_usage_daily AS daily
      (tenant_id, meter, day_start, shard, quantity, events)
    SELECT tenant_id, meter, date_trunc('day', occurred_at, 'UTC'),
           hashtext(idempotency_key) & 31, sum(quantity), count(*)
    FROM inserted_events
    GROUP BY tenant_id, meter, date_trunc('day', occurred_at, 'UTC'), hashtext(idempotency_key) & 31
    ORDER BY tenant_id, meter, date_trunc('day', occurred_at, 'UTC'), hashtext(idempotency_key) & 31
    ON CONFLICT (tenant_id, meter, day_start, shard) DO UPDATE
    SET quantity = daily.quantity + EXCLUDED.quantity,
        events = daily.events + EXCLUDED.events
  $rollup$, TG_TABLE_SCHEMA);
  RETURN NULL;
END
$$;

CREATE TRIGGER makerkit_usage_accumulate
AFTER INSERT ON makerkit_usage_event
REFERENCING NEW TABLE AS inserted_events
FOR EACH STATEMENT EXECUTE FUNCTION makerkit_usage_accumulate_insert();

REVOKE ALL ON FUNCTION makerkit_usage_accumulate_insert() FROM PUBLIC;

DO $$
DECLARE
  installed_schema text := pg_catalog.current_schema();
  grantee text;
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION %I.makerkit_usage_accumulate_insert() SET makerkit.usage_schema TO %L',
    installed_schema, installed_schema
  );
  -- Named default grants must not authorize other roles to attach the owner trigger.
  FOR grantee IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
    JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
    WHERE p.oid = 'makerkit_usage_accumulate_insert()'::regprocedure
      AND a.grantee <> p.proowner
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION %I.makerkit_usage_accumulate_insert() FROM %I CASCADE',
      installed_schema, grantee
    );
  END LOOP;
END
$$;

CREATE FUNCTION makerkit_usage_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Usage events are append-only' USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER makerkit_usage_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON makerkit_usage_event
FOR EACH STATEMENT EXECUTE FUNCTION makerkit_usage_reject_mutation();
`;
