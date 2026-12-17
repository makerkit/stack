DO $upgrade$
DECLARE
  preview_schema text := 'makerkit_imports';
  target_schema text := 'imports';
  -- The engine's own codes; any other rejection code came from the host.
  engine_codes text[] := ARRAY['COLUMN_COUNT', 'MISSING_EXTERNAL_KEY', 'EXTERNAL_KEY_TOO_LONG',
    'DUPLICATE_EXTERNAL_KEY', 'MISSING_LINK_KEY', 'UNRESOLVED_LINK', 'PARENT_REJECTED',
    'PARENT_CHANGED', 'TARGET_CHANGED', 'ACTION_CHANGED'];
BEGIN
  IF to_regnamespace(quote_ident(preview_schema)) IS NOT NULL THEN
    IF to_regnamespace(quote_ident(target_schema)) IS NOT NULL THEN
      RAISE EXCEPTION 'Both % and % exist: move the data by hand', preview_schema, target_schema;
    END IF;
    EXECUTE format('ALTER SCHEMA %I RENAME TO %I', preview_schema, target_schema);
  END IF;
  -- Neither the preview tables nor an earlier upgrade: refuse, or a baseline would record an
  -- empty schema as installed.
  IF to_regclass(format('%I.rows', target_schema)) IS NULL
    OR to_regclass(format('%I.runs', target_schema)) IS NULL THEN
    RAISE EXCEPTION 'No preview import tables in schema % and none in %', preview_schema, target_schema
      USING HINT = 'Set preview_schema to the schema that holds the preview runs and rows tables.';
  END IF;
  IF to_regclass(format('%I.imports_source_key', target_schema)) IS NOT NULL THEN
    EXECUTE format('ALTER INDEX %I.imports_source_key RENAME TO rows_source_key_idx', target_schema);
  END IF;

  -- 0.1.0 records a host's rejection as HOST_REJECTED with the host's code as `reason`.
  EXECUTE format($sql$
    UPDATE %I.rows
    SET plan = jsonb_set(plan, '{verdict,diagnostic}', jsonb_strip_nulls(jsonb_build_object(
      'code', 'HOST_REJECTED',
      'reason', plan #>> '{verdict,diagnostic,code}',
      'field', plan #> '{verdict,diagnostic,field}')))
    WHERE plan #>> '{verdict,action}' = 'rejected'
      AND (plan #>> '{verdict,diagnostic,code}' <> ALL ($1))
      AND (plan #>> '{verdict,diagnostic,code}' <> 'HOST_REJECTED'
           OR plan #> '{verdict,diagnostic,reason}' IS NULL)
  $sql$, target_schema) USING engine_codes;

  EXECUTE format($sql$
    UPDATE %I.rows
    SET result = jsonb_set(result, '{diagnostic}', jsonb_strip_nulls(jsonb_build_object(
      'code', 'HOST_REJECTED',
      'reason', result #>> '{diagnostic,code}',
      'field', result #> '{diagnostic,field}')))
    WHERE result ->> 'outcome' = 'rejected'
      AND (result #>> '{diagnostic,code}' <> ALL ($1))
      AND (result #>> '{diagnostic,code}' <> 'HOST_REJECTED'
           OR result #> '{diagnostic,reason}' IS NULL)
  $sql$, target_schema) USING engine_codes;
END
$upgrade$;
