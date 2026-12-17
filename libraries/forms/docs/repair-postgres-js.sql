-- Optional data repair for installations affected by double encoding.
-- Use the installed schema in place of forms. Run after upgrading all writers.
BEGIN;

CREATE FUNCTION pg_temp.forms_decode_object(value jsonb) RETURNS jsonb
LANGUAGE plpgsql STRICT AS $$
DECLARE
  decoded jsonb;
BEGIN
  IF jsonb_typeof(value) = 'object' THEN
    RETURN value;
  END IF;

  IF jsonb_typeof(value) = 'string' AND pg_input_is_valid(value #>> '{}', 'jsonb') THEN
    decoded := (value #>> '{}')::jsonb;
    IF jsonb_typeof(decoded) = 'object' THEN
      RETURN decoded;
    END IF;
  END IF;

  RAISE EXCEPTION 'Expected a Forms JSON object. Check the data before continuing.';
END;
$$;

UPDATE forms.form
SET definition = pg_temp.forms_decode_object(definition),
    policy = pg_temp.forms_decode_object(policy)
WHERE jsonb_typeof(definition) = 'string' OR jsonb_typeof(policy) = 'string';

UPDATE forms.revision
SET definition = pg_temp.forms_decode_object(definition),
    policy = pg_temp.forms_decode_object(policy)
WHERE jsonb_typeof(definition) = 'string' OR jsonb_typeof(policy) = 'string';

UPDATE forms.submission
SET answers = pg_temp.forms_decode_object(answers)
WHERE jsonb_typeof(answers) = 'string';

UPDATE forms.submission_score
SET scores = pg_temp.forms_decode_object(scores)
WHERE jsonb_typeof(scores) = 'string';

DROP FUNCTION pg_temp.forms_decode_object(jsonb);
COMMIT;
