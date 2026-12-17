// The schema string the preview release exported as `dataExportsSchema`, which hosts applied
// in `public`. Kept verbatim to test the upgrade SQL.
export const previewSchema = `
CREATE TABLE makerkit_export_run (
  tenant_id text NOT NULL,
  id text NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id text NOT NULL,
  snapshot text NOT NULL,
  columns jsonb NOT NULL,
  expires_at timestamptz(3) NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','ready','cancelled')),
  next_part integer NOT NULL DEFAULT 1 CHECK (next_part >= 1),
  cursor text,
  row_count bigint NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  PRIMARY KEY (tenant_id,id)
);
CREATE INDEX makerkit_export_expiry ON makerkit_export_run (tenant_id,expires_at,id);
CREATE TABLE makerkit_export_part (
  tenant_id text NOT NULL,
  id text NOT NULL,
  part integer NOT NULL CHECK (part >= 0),
  body text NOT NULL CHECK (octet_length(body) <= 1048576),
  PRIMARY KEY (tenant_id,id,part),
  FOREIGN KEY (tenant_id,id) REFERENCES makerkit_export_run (tenant_id,id) ON DELETE CASCADE
);
`;
