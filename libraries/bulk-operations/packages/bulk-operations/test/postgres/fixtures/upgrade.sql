CREATE SCHEMA IF NOT EXISTS bulk_operations;

DO $$
DECLARE
  field record;
  invalid boolean;
  old record;
BEGIN
  IF to_regclass('public.makerkit_bulk_run') IS NULL THEN
    -- Already upgraded: running the block again is a no-op.
    IF to_regclass('bulk_operations.run') IS NOT NULL THEN
      RETURN;
    END IF;
    -- Doing nothing here would let the baseline below record a schema that was never created.
    RAISE EXCEPTION 'Found neither public.makerkit_bulk_run nor bulk_operations.run'
      USING HINT = 'Replace public with the schema that holds the preview tables.';
  END IF;
  -- Stack IDs use UTF-16 lengths. Each supplementary character adds one code unit
  -- to PostgreSQL's character count. Reject C0, DEL and C1 controls as well.
  FOR field IN SELECT * FROM (VALUES
    ('makerkit_bulk_run', 'tenant_id'),
    ('makerkit_bulk_run', 'run_id'),
    ('makerkit_bulk_run', 'actor_id'),
    ('makerkit_bulk_run', 'action'),
    ('makerkit_bulk_run', 'action_version')
  ) AS ids(table_name, column_name) LOOP
    IF to_regclass(format('public.%I', field.table_name)) IS NOT NULL THEN
      EXECUTE format($check$
        SELECT EXISTS (
          SELECT FROM public.%1$I
          WHERE length(%2$I) + regexp_count(%2$I COLLATE "C", '[\U00010000-\U0010FFFF]') NOT BETWEEN 1 AND 255
             OR %2$I COLLATE "C" ~ '[\x01-\x1f\x7f-\x9f]'
        )
      $check$, field.table_name, field.column_name) INTO invalid;
      IF invalid THEN
        RAISE EXCEPTION 'Invalid preview identifier in %.%', field.table_name, field.column_name;
      END IF;
    END IF;
  END LOOP;

  ALTER TABLE public.makerkit_bulk_run SET SCHEMA bulk_operations;
  ALTER TABLE bulk_operations.makerkit_bulk_run RENAME TO run;
  ALTER TABLE public.makerkit_bulk_item SET SCHEMA bulk_operations;
  ALTER TABLE bulk_operations.makerkit_bulk_item RENAME TO item;
  ALTER INDEX bulk_operations.makerkit_bulk_pending RENAME TO item_pending_idx;

  -- PostgreSQL derived the constraint names from the old table names.
  FOR old IN
    SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
    WHERE connamespace = 'bulk_operations'::regnamespace AND conname LIKE 'makerkit\_bulk\_%'
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I',
      old.tbl, old.conname, substr(old.conname, length('makerkit_bulk_') + 1));
  END LOOP;

  -- run_check is the column check on done, which also references total.
  ALTER TABLE bulk_operations.run RENAME CONSTRAINT run_check1 TO run_outcomes_check;
  ALTER TABLE bulk_operations.run RENAME CONSTRAINT run_check2 TO run_completion_check;
  ALTER TABLE bulk_operations.run DROP CONSTRAINT run_check3, DROP CONSTRAINT run_status_check;
  UPDATE bulk_operations.run SET status = 'stopped' WHERE status = 'refused';
  ALTER TABLE bulk_operations.run
    ADD CONSTRAINT run_status_check CHECK (status IN ('preview', 'running', 'done', 'stopped')),
    ADD CONSTRAINT run_stop_code_check CHECK ((status = 'stopped') = (stop_code IS NOT NULL));
  ALTER TABLE bulk_operations.item RENAME CONSTRAINT item_check TO item_code_check;
END $$;
