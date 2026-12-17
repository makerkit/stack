-- Pause workers first. Set the installed schema and verificationLeaseMs below.
WITH settings AS (SELECT 300000::bigint AS lease_ms)
UPDATE files.file
SET revision = revision + 1,
    expires_at = verify_after + settings.lease_ms,
    record = record || jsonb_build_object(
      'revision', revision + 1,
      'expiresAt', verify_after + settings.lease_ms
    )
FROM settings
WHERE state = 'uploaded' AND verify_after >= expires_at
  AND verify_after + settings.lease_ms > extract(epoch FROM current_timestamp) * 1000;
