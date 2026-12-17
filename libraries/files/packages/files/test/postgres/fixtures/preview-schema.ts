/**
 * The schema of the preview release (0.1): `filesMigration` from `@makerkit/files/postgres`,
 * verbatim. It runs with `search_path` set to the schema standing in for `public`.
 */
export const previewSchema = `
CREATE TABLE makerkit_file (
  tenant_id text NOT NULL,
  id text NOT NULL,
  actor_id text NOT NULL,
  request_key text NOT NULL,
  revision integer NOT NULL CHECK (revision >= 0),
  state text NOT NULL CHECK (state IN ('starting','uploading','completing','ready','claimed','deleting','deleted')),
  expires_at bigint NOT NULL,
  record jsonb NOT NULL CHECK (record @> jsonb_build_object(
    'id', id, 'scope', jsonb_build_object('tenantId', tenant_id, 'actorId', actor_id),
    'requestKey', request_key, 'revision', revision, 'state', state, 'expiresAt', expires_at
  )),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, actor_id, request_key)
);
CREATE INDEX makerkit_file_expiry ON makerkit_file (expires_at, tenant_id, id)
  WHERE state NOT IN ('claimed', 'deleted');
CREATE INDEX makerkit_file_tombstones ON makerkit_file (expires_at, tenant_id, id)
  WHERE state = 'deleted';
`;
