BEGIN;
DO $upgrade$
BEGIN
  -- The NOT NULL rename below checks that its target_schema is this schema, also on a second
  -- run that returns early.
  PERFORM set_config('stack.upgrade_schema', 'integrations', true);
  IF to_regclass('public.makerkit_integration_delivery') IS NULL THEN
    RETURN;
  END IF;
  CREATE SCHEMA IF NOT EXISTS integrations;

  DROP TRIGGER makerkit_integration_delivery_inserted ON public.makerkit_integration_delivery;
  DROP TRIGGER makerkit_integration_delivery_updated ON public.makerkit_integration_delivery;
  DROP TRIGGER makerkit_integration_delivery_deleted ON public.makerkit_integration_delivery;
  DROP TRIGGER makerkit_integration_subscription_updated
    ON public.makerkit_integration_subscription;
  DROP FUNCTION public.makerkit_integration_delivery_changed();
  DROP FUNCTION public.makerkit_integration_subscription_changed();
  DROP FUNCTION public.makerkit_integration_refresh_ready(text);

  ALTER TABLE public.makerkit_integration_receipt SET SCHEMA integrations;
  ALTER TABLE integrations.makerkit_integration_receipt RENAME TO receipt;
  ALTER TABLE integrations.receipt
    RENAME CONSTRAINT makerkit_integration_receipt_pkey TO receipt_pkey;
  ALTER INDEX integrations.makerkit_integration_receipt_retention RENAME TO receipt_retention;

  ALTER TABLE public.makerkit_integration_subscription SET SCHEMA integrations;
  ALTER TABLE integrations.makerkit_integration_subscription RENAME TO subscription;
  ALTER TABLE integrations.subscription
    RENAME CONSTRAINT makerkit_integration_subscription_pkey TO subscription_pkey;
  ALTER TABLE integrations.subscription ADD COLUMN disabled_at timestamptz;

  ALTER TABLE public.makerkit_integration_event SET SCHEMA integrations;
  ALTER TABLE integrations.makerkit_integration_event RENAME TO event;
  ALTER TABLE integrations.event RENAME CONSTRAINT makerkit_integration_event_pkey TO event_pkey;

  ALTER TABLE public.makerkit_integration_tenant_ready SET SCHEMA integrations;
  ALTER TABLE integrations.makerkit_integration_tenant_ready RENAME TO tenant_ready;
  ALTER TABLE integrations.tenant_ready
    RENAME CONSTRAINT makerkit_integration_tenant_ready_pkey TO tenant_ready_pkey;
  ALTER INDEX integrations.makerkit_integration_tenant_due RENAME TO tenant_ready_due;

  ALTER TABLE public.makerkit_integration_delivery SET SCHEMA integrations;
  ALTER TABLE integrations.makerkit_integration_delivery RENAME TO delivery;
  ALTER TABLE integrations.delivery
    RENAME CONSTRAINT makerkit_integration_delivery_pkey TO delivery_pkey;
  ALTER TABLE integrations.delivery
    RENAME CONSTRAINT makerkit_integration_delivery_tenant_event_subscription_key
    TO delivery_event_subscription_key;
  ALTER TABLE integrations.delivery
    RENAME CONSTRAINT makerkit_integration_delivery_tenant_event_fkey TO delivery_event_fkey;
  ALTER TABLE integrations.delivery
    RENAME CONSTRAINT makerkit_integration_delivery_status_check TO delivery_status_check;
  ALTER TABLE integrations.delivery
    RENAME CONSTRAINT makerkit_integration_delivery_body_check TO delivery_body_check;
  ALTER INDEX integrations.makerkit_integration_ready RENAME TO delivery_ready;
  ALTER INDEX integrations.makerkit_integration_history RENAME TO delivery_history;
  ALTER INDEX integrations.makerkit_integration_history_status RENAME TO delivery_history_status;
  DROP INDEX integrations.makerkit_integration_subscription_ready;
  DROP INDEX integrations.makerkit_integration_exhausted;

  -- The preview always allowed 5 attempts, so a leased fifth attempt is a final one.
  -- A retained delivery preserves the JSON type. With no history, a string such
  -- as '3' is ambiguous and must stay a string until the producer confirms it.
  ALTER TABLE integrations.event ADD COLUMN delivery_count integer;
  UPDATE integrations.event e
     SET delivery_count = (SELECT count(*) FROM integrations.delivery d
                           WHERE d.tenant = e.tenant AND d.event = e.id),
         payload = COALESCE((SELECT d.body::jsonb -> 'data' FROM integrations.delivery d
                             WHERE d.tenant = e.tenant AND d.event = e.id
                             ORDER BY d.created, d.id LIMIT 1), e.payload);
  ALTER TABLE integrations.event ALTER COLUMN delivery_count SET NOT NULL;

  ALTER TABLE integrations.delivery ADD COLUMN final_attempt boolean NOT NULL DEFAULT false;
  UPDATE integrations.delivery SET final_attempt = true WHERE status = 'sending' AND attempts = 5;
  ALTER TABLE integrations.delivery
    ADD COLUMN replay_requested boolean NOT NULL DEFAULT false;
  ALTER TABLE integrations.delivery
    DROP CONSTRAINT makerkit_integration_delivery_check,
    DROP CONSTRAINT makerkit_integration_delivery_check1,
    DROP CONSTRAINT makerkit_integration_delivery_tenant_subscription_fkey,
    ADD CONSTRAINT delivery_subscription_fkey FOREIGN KEY (tenant, subscription)
      REFERENCES integrations.subscription (tenant, id) ON DELETE CASCADE,
    ADD CONSTRAINT delivery_lease_check CHECK ((status = 'sending') = (lease IS NOT NULL)),
    ADD CONSTRAINT delivery_attempts_check CHECK (attempts >= 0 AND total_attempts >= attempts),
    ADD CONSTRAINT delivery_final_attempt_check CHECK (NOT final_attempt OR status = 'sending'),
    ADD CONSTRAINT delivery_replay_requested_check
      CHECK (NOT replay_requested OR status = 'sending'),
    ADD CONSTRAINT delivery_last_failure_check CHECK (last_failure IN
      ('deadline','canceled','key_lookup','transport','http','gone','permanent','lease_expired'));
  CREATE INDEX delivery_subscription_ready
    ON integrations.delivery (tenant, subscription, available)
    WHERE status IN ('pending','sending') AND NOT final_attempt;
  CREATE INDEX delivery_final_attempt ON integrations.delivery (tenant, available, id)
    WHERE status = 'sending' AND final_attempt;

  CREATE FUNCTION integrations.refresh_ready(target_tenant text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
  DECLARE
    next_available timestamptz;
  BEGIN
    INSERT INTO integrations.tenant_ready (tenant) VALUES (target_tenant)
      ON CONFLICT DO NOTHING;
    PERFORM 1 FROM integrations.tenant_ready WHERE tenant = target_tenant FOR UPDATE;
    SELECT LEAST(
      (SELECT min(head.available)
       FROM integrations.subscription s
       CROSS JOIN LATERAL (
         SELECT d.available FROM integrations.delivery d
         WHERE (d.tenant, d.subscription) = (s.tenant, s.id)
           AND d.status IN ('pending','sending') AND NOT d.final_attempt
         ORDER BY d.available LIMIT 1
       ) head
       WHERE s.tenant = target_tenant AND s.enabled),
      (SELECT available FROM integrations.delivery
       WHERE tenant = target_tenant AND status = 'sending' AND final_attempt
       ORDER BY available LIMIT 1)
    ) INTO next_available;
    UPDATE integrations.tenant_ready SET available = next_available
      WHERE tenant = target_tenant;
  END;
  $function$;

  CREATE FUNCTION integrations.delivery_changed() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
  DECLARE
    scope record;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      FOR scope IN SELECT DISTINCT tenant FROM new_deliveries ORDER BY tenant LOOP
        PERFORM integrations.refresh_ready(scope.tenant);
      END LOOP;
    ELSIF TG_OP = 'DELETE' THEN
      FOR scope IN SELECT DISTINCT tenant FROM old_deliveries ORDER BY tenant LOOP
        PERFORM integrations.refresh_ready(scope.tenant);
      END LOOP;
    ELSE
      FOR scope IN SELECT tenant FROM new_deliveries
                   UNION SELECT tenant FROM old_deliveries ORDER BY tenant LOOP
        PERFORM integrations.refresh_ready(scope.tenant);
      END LOOP;
    END IF;
    RETURN NULL;
  END;
  $function$;

  CREATE TRIGGER delivery_inserted AFTER INSERT ON integrations.delivery
    REFERENCING NEW TABLE AS new_deliveries
    FOR EACH STATEMENT EXECUTE FUNCTION integrations.delivery_changed();
  CREATE TRIGGER delivery_updated AFTER UPDATE ON integrations.delivery
    REFERENCING NEW TABLE AS new_deliveries OLD TABLE AS old_deliveries
    FOR EACH STATEMENT EXECUTE FUNCTION integrations.delivery_changed();
  CREATE TRIGGER delivery_deleted AFTER DELETE ON integrations.delivery
    REFERENCING OLD TABLE AS old_deliveries
    FOR EACH STATEMENT EXECUTE FUNCTION integrations.delivery_changed();

  CREATE FUNCTION integrations.subscription_changed() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
  DECLARE
    scope record;
  BEGIN
    FOR scope IN
      SELECT DISTINCT n.tenant FROM new_subscriptions n
      JOIN old_subscriptions o USING (tenant, id)
      WHERE n.enabled IS DISTINCT FROM o.enabled ORDER BY n.tenant
    LOOP
      PERFORM integrations.refresh_ready(scope.tenant);
    END LOOP;
    RETURN NULL;
  END;
  $function$;

  CREATE TRIGGER subscription_updated AFTER UPDATE ON integrations.subscription
    REFERENCING NEW TABLE AS new_subscriptions OLD TABLE AS old_subscriptions
    FOR EACH STATEMENT EXECUTE FUNCTION integrations.subscription_changed();
END
$upgrade$;

-- PostgreSQL 18 and later store NOT NULL as named constraints, and a table rename keeps their old
-- names. This block gives the NOT NULL constraints of the listed tables the names a fresh install
-- chooses, following PostgreSQL's AddRelationNotNullConstraints and ChooseConstraintName:
--
-- * A table's own NOT NULL is named <table>_<column>_<label>. makeObjectName shortens the longer
--   of the table and column names one byte at a time, clipped to whole characters, until the
--   name fits 63 bytes, and the label becomes not_null1, not_null2, ... while any constraint in
--   the schema, including a domain's, already has the name.
-- * A NOT NULL that a table only inherits keeps its first parent's name, unless another
--   constraint of the table has it; then it is chosen as above. A child's own NOT NULL on an
--   inherited column that holds its parent's name, as SET NOT NULL on the child leaves it,
--   follows the parent's new name.
-- * Names are chosen in creation order: the tables in target_tables order, and in each table its
--   own NOT NULL columns in column order, then its inherited ones. CREATE TABLE names PRIMARY KEY
--   columns after the inline NOT NULLs, and SET NOT NULL or ADD COLUMN names a column when it
--   runs; when that order matters, because two names truncate to the same prefix, list each
--   NOT NULL column of the listed tables exactly once as 'table.column' in not_null_order, in
--   the order the fresh install named them.
--
-- Constraints of tables that are not listed count as taken. ALTER TABLE renames an inherited
-- NOT NULL only through its parent, and only where every child holds the parent's old name, so
-- the block stops, renaming nothing, when a child's name differs or the child has two parents.
-- Renaming the child's constraint by hand is not enough: the parent's recursive rename still
-- finds the child holding another name. Instead detach the child from each parent, run the
-- upgrade with this block, which then names both tables, and reattach it, in one transaction:
--   ALTER TABLE child NO INHERIT parent;
--   <the upgrade, this block included>
--   ALTER TABLE child INHERIT parent;
-- NO INHERIT keeps the child's columns and constraints but marks them local; INHERIT counts
-- the parent again.
--
-- Run the block in the same transaction as an upgrade block that records the target schema with
-- set_config('stack.upgrade_schema', new_schema, true), for example with psql -1 or between
-- BEGIN and COMMIT. The block stops when that setting is missing or names another schema, and
-- when the schema or a listed table is missing. Older servers have no NOT NULL constraint rows,
-- so the block does nothing there, and a second run changes nothing.
DO $rename_not_null$
DECLARE
  target_schema text := 'integrations';
  target_tables text[] := ARRAY['receipt', 'subscription', 'event', 'delivery', 'tenant_ready'];
  not_null_order text[] := ARRAY[]::text[];
  recorded text := nullif(current_setting('stack.upgrade_schema', true), '');
  namespace_id oid;
  missing text;
  item record;
  taken text[];
  table_names text[];
  label text;
  pass integer;
  available integer;
  table_bytes integer;
  column_bytes integer;
  table_part text;
  column_part text;
  chosen text;
  targets jsonb := '{}';
BEGIN
  IF recorded IS NULL THEN
    RAISE EXCEPTION 'stack.upgrade_schema is not set, so target_schema % cannot be checked', target_schema
      USING HINT = 'Run the upgrade block and this block in one transaction: psql -1, or BEGIN ... COMMIT.';
  END IF;
  IF recorded <> target_schema THEN
    RAISE EXCEPTION 'The upgrade block recorded schema %, but target_schema is %', recorded, target_schema;
  END IF;
  SELECT oid INTO namespace_id FROM pg_catalog.pg_namespace WHERE nspname = target_schema;
  IF namespace_id IS NULL THEN
    RAISE EXCEPTION 'schema % does not exist; set target_schema', target_schema;
  END IF;
  SELECT string_agg(name, ', ') INTO missing
    FROM unnest(target_tables) AS name
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class
                      WHERE relnamespace = namespace_id AND relname = name AND relkind IN ('r', 'p'));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'schema % has no table %', target_schema, missing;
  END IF;

  -- The NOT NULL rows of the listed tables, in the order a fresh install names them.
  CREATE TEMPORARY TABLE rename_not_null_rows ON COMMIT DROP AS
    SELECT c.oid, c.conrelid, t.relname::text AS relname, a.attname::text AS attname,
           c.conname::text AS conname, c.conislocal, c.coninhcount,
           row_number() OVER (ORDER BY
             CASE WHEN cardinality(not_null_order) > 0
                  THEN array_position(not_null_order, t.relname || '.' || a.attname) END,
             array_position(target_tables, t.relname::text), NOT c.conislocal, a.attnum) AS position,
           NULL::text AS target
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.connamespace = namespace_id AND c.contype = 'n'
       AND t.relname = ANY (target_tables);
  IF cardinality(not_null_order) > 0 THEN
    SELECT string_agg(entry, ', ') INTO missing FROM (
      (SELECT entry FROM unnest(not_null_order) AS entry GROUP BY entry HAVING count(*) > 1)
      UNION ALL
      (SELECT relname || '.' || attname AS entry FROM rename_not_null_rows
        EXCEPT SELECT unnest(not_null_order))
      UNION ALL
      (SELECT unnest(not_null_order)
        EXCEPT SELECT relname || '.' || attname FROM rename_not_null_rows)) AS mismatch;
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION 'not_null_order must list each NOT NULL column of the listed tables exactly once: %', missing;
    END IF;
  END IF;

  -- Every constraint name in the schema except the rows above, domains' constraints included.
  taken := ARRAY(
    SELECT c.conname::text FROM pg_catalog.pg_constraint c
     WHERE c.connamespace = namespace_id
       AND c.oid NOT IN (SELECT oid FROM rename_not_null_rows));

  FOR item IN SELECT * FROM rename_not_null_rows ORDER BY position LOOP
    chosen := NULL;
    -- Names already used by the table's other constraints.
    table_names := ARRAY(
      SELECT c.conname::text FROM pg_catalog.pg_constraint c
       WHERE c.conrelid = item.conrelid
         AND c.oid NOT IN (SELECT oid FROM rename_not_null_rows WHERE conrelid = item.conrelid))
      || ARRAY(SELECT target FROM rename_not_null_rows
                WHERE conrelid = item.conrelid AND target IS NOT NULL);
    -- An inherited row takes its first parent's name. So does a child's own row with a single
    -- parent whose name it already shares, as a SET NOT NULL on the child leaves it.
    IF NOT item.conislocal OR item.coninhcount = 1 THEN
      SELECT coalesce(targets ->> p.oid::text, p.conname) INTO chosen
        FROM pg_catalog.pg_inherits i
        JOIN pg_catalog.pg_attribute pa ON pa.attrelid = i.inhparent AND pa.attname = item.attname
        JOIN pg_catalog.pg_constraint p
          ON p.conrelid = i.inhparent AND p.contype = 'n' AND p.conkey[1] = pa.attnum
       WHERE i.inhrelid = item.conrelid
         AND (NOT item.conislocal OR p.conname = item.conname)
       ORDER BY i.inhseqno
       LIMIT 1;
      IF chosen = ANY (table_names) THEN
        chosen := NULL;
      END IF;
    END IF;
    pass := 0;
    WHILE chosen IS NULL LOOP
      label := 'not_null' || CASE WHEN pass = 0 THEN '' ELSE pass::text END;
      available := 63 - (1 + octet_length(label) + 1);
      table_bytes := octet_length(item.relname);
      column_bytes := octet_length(item.attname);
      WHILE table_bytes + column_bytes > available LOOP
        IF table_bytes > column_bytes THEN
          table_bytes := table_bytes - 1;
        ELSE
          column_bytes := column_bytes - 1;
        END IF;
      END LOOP;
      table_part := item.relname;
      WHILE octet_length(table_part) > table_bytes LOOP
        table_part := left(table_part, -1);
      END LOOP;
      column_part := item.attname;
      WHILE octet_length(column_part) > column_bytes LOOP
        column_part := left(column_part, -1);
      END LOOP;
      chosen := table_part || '_' || column_part || '_' || label;
      IF chosen = ANY (taken) OR chosen = ANY (table_names) THEN
        chosen := NULL;
        pass := pass + 1;
      END IF;
    END LOOP;
    taken := taken || chosen;
    targets := targets || jsonb_build_object(item.oid::text, chosen);
    UPDATE rename_not_null_rows SET target = chosen WHERE oid = item.oid;
  END LOOP;

  -- ALTER TABLE renames an inherited constraint only through its parent, recursing into every
  -- child by the old name, so each child must hold its parent's old name and need its new one.
  FOR item IN
    SELECT r.conname, r.conrelid::regclass::text AS child, parent.parent
      FROM rename_not_null_rows r
      LEFT JOIN LATERAL (
        SELECT i.inhparent::regclass::text AS parent FROM pg_catalog.pg_inherits i
         WHERE i.inhrelid = r.conrelid ORDER BY i.inhseqno LIMIT 1) AS parent ON true
     WHERE r.coninhcount > 0 AND r.conname <> r.target
       AND (r.coninhcount > 1 OR NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_inherits i
           JOIN pg_catalog.pg_constraint p ON p.conrelid = i.inhparent AND p.contype = 'n'
           JOIN rename_not_null_rows pr ON pr.oid = p.oid
          WHERE i.inhrelid = r.conrelid AND p.conname = r.conname AND pr.target = r.target))
    UNION ALL
    SELECT c.conname::text, i.inhrelid::regclass::text, r.conrelid::regclass::text
      FROM rename_not_null_rows r
      JOIN pg_catalog.pg_inherits i ON i.inhparent = r.conrelid
      JOIN pg_catalog.pg_constraint c ON c.conrelid = i.inhrelid AND c.contype = 'n'
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
                                    AND a.attname = r.attname
     WHERE r.conname <> r.target AND c.conname <> r.conname
  LOOP
    RAISE EXCEPTION 'cannot rename NOT NULL constraint % of %: ALTER TABLE renames an inherited '
      'constraint only through its parent, and only where each child holds the parent''s name; '
      'the block stopped and renamed nothing, the parent included', item.conname, item.child
      USING HINT = format('Detach the child from each parent, run the upgrade with this block, '
        'and reattach it, all in one transaction: ALTER TABLE %s NO INHERIT %s; '
        '<the upgrade>; ALTER TABLE %s INHERIT %s;',
        item.child, item.parent, item.child, item.parent);
  END LOOP;

  -- A temporary name first, so two constraints can swap names on one table.
  FOR item IN
    SELECT * FROM rename_not_null_rows WHERE coninhcount = 0 AND conname <> target ORDER BY position
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I',
      item.conrelid::regclass, item.conname, 'rename_not_null_' || item.oid);
  END LOOP;
  FOR item IN
    SELECT * FROM rename_not_null_rows WHERE coninhcount = 0 AND conname <> target ORDER BY position
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I',
      item.conrelid::regclass, 'rename_not_null_' || item.oid, item.target);
  END LOOP;
  DROP TABLE rename_not_null_rows;
END
$rename_not_null$;
COMMIT;
