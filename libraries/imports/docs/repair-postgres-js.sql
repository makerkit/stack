-- Optional repair after upgrading all workers. Use your installed schema in place of imports.
-- Decode one layer only. A failed check rolls back both updates.
DO $repair$
BEGIN
  UPDATE imports.rows SET plan = (plan #>> '{}')::jsonb
    WHERE jsonb_typeof(plan) = 'string';
  UPDATE imports.rows SET result = (result #>> '{}')::jsonb
    WHERE jsonb_typeof(result) = 'string';

  IF EXISTS (
    SELECT 1 FROM imports.rows
    WHERE (plan IS NOT NULL AND coalesce(plan #>> '{verdict,action}', '')
      NOT IN ('create', 'update', 'unchanged', 'rejected'))
      OR (result IS NOT NULL AND coalesce(result ->> 'outcome', '')
      NOT IN ('created', 'updated', 'unchanged', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'Unexpected Imports plan or result. Inspect the data before retrying.';
  END IF;
EXCEPTION WHEN invalid_text_representation THEN
  RAISE EXCEPTION 'Invalid Imports JSON. Inspect the data before retrying.';
END
$repair$;
