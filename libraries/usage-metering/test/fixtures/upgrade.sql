DO $upgrade$
DECLARE
  old_schema text := 'public';
  new_schema text := 'usage_metering';
  item record;
BEGIN
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', new_schema);
  -- Drop the preview triggers with their functions before moving the ledger.
  EXECUTE format('DROP FUNCTION IF EXISTS %I.makerkit_usage_accumulate_insert() CASCADE', old_schema);
  EXECUTE format('DROP FUNCTION IF EXISTS %I.makerkit_usage_reject_mutation() CASCADE', old_schema);

  FOR item IN SELECT * FROM (VALUES
    ('makerkit_usage_event', 'event'),
    ('makerkit_usage_daily', 'daily_usage')
  ) AS t(old_name, new_name) LOOP
    IF to_regclass(format('%I.%I', old_schema, item.old_name)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I SET SCHEMA %I', old_schema, item.old_name, new_schema);
    END IF;
    IF to_regclass(format('%I.%I', new_schema, item.old_name)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', new_schema, item.old_name, item.new_name);
    END IF;
  END LOOP;

  FOR item IN SELECT * FROM (VALUES
    ('event', 'makerkit_usage_event_pkey', 'event_pkey'),
    ('event', 'makerkit_usage_event_quantity_check', 'event_quantity_check'),
    ('event', 'makerkit_usage_event_check', 'event_original_positive_check'),
    ('event', 'makerkit_usage_event_check1', 'event_not_self_adjustment_check'),
    ('event', 'makerkit_usage_event_tenant_id_meter_idempotency_key_occurr_key', 'event_original_key'),
    ('event', 'makerkit_usage_event_tenant_id_meter_adjustment_of_occurre_fkey', 'event_adjustment_of_fkey'),
    ('daily_usage', 'makerkit_usage_daily_pkey', 'daily_usage_pkey'),
    ('daily_usage', 'makerkit_usage_daily_shard_check', 'daily_usage_shard_check'),
    ('daily_usage', 'makerkit_usage_daily_events_check', 'daily_usage_events_check')
  ) AS t(table_name, old_name, new_name) LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
       WHERE conrelid = format('%I.%I', new_schema, item.table_name)::regclass
         AND conname = item.old_name
    ) THEN
      EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I',
        new_schema, item.table_name, item.old_name, item.new_name);
    END IF;
  END LOOP;

  EXECUTE format('ALTER INDEX IF EXISTS %I.makerkit_usage_window RENAME TO event_window', new_schema);
  -- The release baseline includes the rollup and append-only triggers.
  IF to_regprocedure(format('%I.accumulate_events()', new_schema)) IS NULL THEN
    EXECUTE replace($triggers$
-- Runs as the owner so the runtime role needs only SELECT and INSERT on the ledger. It refuses
-- to run for any table but the installed ledger, so nobody can attach it elsewhere.
CREATE FUNCTION __SCHEMA__.accumulate_events() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_RELID IS DISTINCT FROM '__SCHEMA__.event'::regclass THEN
    RAISE EXCEPTION 'Usage rollup trigger requires the installed event table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Shards spread concurrent writers of one tenant, meter and day over 32 rows.
  INSERT INTO __SCHEMA__.daily_usage AS daily
    (tenant_id, meter, day_start, shard, quantity, events)
  SELECT tenant_id, meter, date_trunc('day', occurred_at, 'UTC'),
         hashtext(idempotency_key) & 31, sum(quantity), count(*)
  FROM inserted_events
  GROUP BY tenant_id, meter, date_trunc('day', occurred_at, 'UTC'), hashtext(idempotency_key) & 31
  ORDER BY tenant_id, meter, date_trunc('day', occurred_at, 'UTC'), hashtext(idempotency_key) & 31
  ON CONFLICT (tenant_id, meter, day_start, shard) DO UPDATE
  SET quantity = daily.quantity + EXCLUDED.quantity,
      events = daily.events + EXCLUDED.events;
  RETURN NULL;
END
$$;

CREATE TRIGGER accumulate_events
AFTER INSERT ON __SCHEMA__.event
REFERENCING NEW TABLE AS inserted_events
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.accumulate_events();

REVOKE ALL ON FUNCTION __SCHEMA__.accumulate_events() FROM PUBLIC;

DO $grants$
DECLARE
  grantee text;
BEGIN
  -- Named default grants must not authorize other roles to attach the owner trigger.
  FOR grantee IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
    JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
    WHERE p.oid = '__SCHEMA__.accumulate_events()'::regprocedure
      AND a.grantee <> p.proowner
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION %s FROM %I CASCADE',
      '__SCHEMA__.accumulate_events()'::regprocedure, grantee
    );
  END LOOP;
END
$grants$;

CREATE FUNCTION __SCHEMA__.reject_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Usage events are append-only' USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER reject_event_mutation
BEFORE UPDATE OR DELETE OR TRUNCATE ON __SCHEMA__.event
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_event_mutation();
$triggers$, '__SCHEMA__', quote_ident(new_schema));
  END IF;

  -- The NOT NULL rename below checks that its target_schema is this schema.
  PERFORM set_config('stack.upgrade_schema', new_schema, true);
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
  target_schema text := 'usage_metering';
  target_tables text[] := ARRAY['event', 'daily_usage'];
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
