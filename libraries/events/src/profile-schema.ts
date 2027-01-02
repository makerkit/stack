import { defineMigrations } from "@makerkit/stack-kit/sql";

/** Optional identity overlay. Events can be installed and used without these tables. */
export const profileMigrations = defineMigrations({
  namespace: "event_profiles",
  defaultSchema: "event_profiles",
  migrations: [
    {
      version: 1,
      name: "0001_profiles",
      sql: `
CREATE TABLE __SCHEMA__.profile (
  tenant_id text COLLATE "C" NOT NULL,
  brand_id text COLLATE "C" NOT NULL,
  subject_id text COLLATE "C" NOT NULL,
  kind text NOT NULL CHECK (kind IN ('anonymous','identified','merged','erased')),
  revision integer NOT NULL CHECK(revision>0),
  traits_version integer,
  traits jsonb,
  merged_into text COLLATE "C",
  updated_at timestamptz NOT NULL,
  PRIMARY KEY(tenant_id,brand_id,subject_id),
  FOREIGN KEY(tenant_id,brand_id,merged_into) REFERENCES __SCHEMA__.profile(tenant_id,brand_id,subject_id),
  CHECK ((kind='merged') = (merged_into IS NOT NULL) AND merged_into <> subject_id),
  CHECK ((kind IN ('anonymous','identified') AND traits_version IS NOT NULL AND traits_version>0
      AND traits IS NOT NULL AND jsonb_typeof(traits)='object') OR
    (kind IN ('merged','erased') AND traits_version IS NULL AND traits IS NULL))
);
CREATE INDEX aliases ON __SCHEMA__.profile(tenant_id,brand_id,merged_into) WHERE merged_into IS NOT NULL;
CREATE INDEX dormant ON __SCHEMA__.profile(tenant_id,brand_id,updated_at,subject_id) WHERE kind='anonymous';

CREATE TABLE __SCHEMA__.identifier (
  tenant_id text COLLATE "C" NOT NULL,
  brand_id text COLLATE "C" NOT NULL,
  namespace text COLLATE "C" NOT NULL CHECK (octet_length(namespace) BETWEEN 1 AND 64),
  value text COLLATE "C" NOT NULL,
  subject_id text COLLATE "C" NOT NULL,
  PRIMARY KEY(tenant_id,brand_id,namespace,value),
  FOREIGN KEY(tenant_id,brand_id,subject_id) REFERENCES __SCHEMA__.profile(tenant_id,brand_id,subject_id)
);
CREATE INDEX by_profile ON __SCHEMA__.identifier(tenant_id,brand_id,subject_id);

CREATE TABLE __SCHEMA__.trait_revision (
  tenant_id text COLLATE "C" NOT NULL,
  brand_id text COLLATE "C" NOT NULL,
  subject_id text COLLATE "C" NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  version integer NOT NULL CHECK (version > 0),
  traits jsonb NOT NULL CHECK (jsonb_typeof(traits)='object'),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY(tenant_id,brand_id,subject_id,revision),
  FOREIGN KEY(tenant_id,brand_id,subject_id) REFERENCES __SCHEMA__.profile(tenant_id,brand_id,subject_id)
);
CREATE INDEX expire_traits ON __SCHEMA__.trait_revision(tenant_id,brand_id,recorded_at);
`,
    },
  ],
});
