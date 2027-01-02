import { defineMigrations } from "@makerkit/stack-kit/sql";

export const consentMigrations = defineMigrations({
  namespace: "consent",
  defaultSchema: "consent",
  migrations: [
    {
      version: 1,
      name: "0001_preferences",
      sql: `
CREATE TABLE __SCHEMA__.subject (
  tenant_id text NOT NULL,
  subject_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  erased boolean NOT NULL,
  PRIMARY KEY (tenant_id, subject_id)
);
CREATE TABLE __SCHEMA__.preference (
  tenant_id text NOT NULL,
  subject_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  event_id text NOT NULL,
  evidence_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL,
  recorded_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  boundary jsonb NOT NULL CHECK (jsonb_typeof(boundary) = 'object'),
  action text NOT NULL CHECK (action IN ('subscribe','unsubscribe','resubscribe','suppress','release')),
  suppression boolean GENERATED ALWAYS AS (action IN ('suppress','release')) STORED,
  effective boolean NOT NULL,
  active boolean NOT NULL CHECK (NOT active OR effective),
  PRIMARY KEY (tenant_id, subject_id, revision),
  UNIQUE (tenant_id, subject_id, event_id),
  FOREIGN KEY (tenant_id, subject_id) REFERENCES __SCHEMA__.subject ON DELETE CASCADE
);
CREATE INDEX preference_active ON __SCHEMA__.preference(tenant_id, subject_id, suppression)
  WHERE active;
`,
    },
  ],
});
