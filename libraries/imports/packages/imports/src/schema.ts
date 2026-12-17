import { defineMigrations } from "@makerkit/stack-kit/sql";
import type { MigrationSet } from "@makerkit/stack-kit/sql";

// Version 1 is the 0.2 preview schema with its library prefixes dropped. Never edit an applied
// migration: add a new version instead.
const init = `
create table __SCHEMA__.runs (
  tenant_id text not null,
  run_id text not null,
  definition text not null,
  status text not null check (status in ('staged', 'ready', 'running', 'failed', 'complete')),
  source_count integer not null default 0 check (source_count >= 0),
  checkpoint integer not null default 0 check (checkpoint between 0 and source_count),
  attempts integer not null default 0 check (attempts >= 0),
  failed_ordinal integer check (
    failed_ordinal is null or
    (status = 'failed' and failed_ordinal > checkpoint and failed_ordinal <= source_count)
  ),
  created integer not null default 0 check (created >= 0),
  updated integer not null default 0 check (updated >= 0),
  unchanged integer not null default 0 check (unchanged >= 0),
  rejected integer not null default 0 check (rejected >= 0),
  check (created + updated + unchanged + rejected = checkpoint),
  check (status <> 'complete' or checkpoint = source_count),
  primary key (tenant_id, run_id)
);

create table __SCHEMA__.rows (
  tenant_id text not null,
  run_id text not null,
  ordinal integer not null check (ordinal > 0),
  entity text not null,
  external_key text not null,
  source_file text not null,
  source_row integer not null check (source_row > 0),
  input jsonb,
  plan jsonb,
  result jsonb,
  primary key (tenant_id, run_id, ordinal),
  unique (tenant_id, run_id, source_file, source_row),
  foreign key (tenant_id, run_id)
    references __SCHEMA__.runs (tenant_id, run_id) on delete cascade
);

create index rows_source_key_idx on __SCHEMA__.rows (tenant_id, run_id, entity, external_key);
`;

/**
 * The import tables. Apply them with `migrate({ executor, migrations, schema })` from
 * `@makerkit/stack-kit/sql`, or render them with `renderSql` for another migration tool.
 * The schema defaults to `"imports"`.
 */
export const migrations: MigrationSet = defineMigrations({
  namespace: "imports",
  defaultSchema: "imports",
  migrations: [{ version: 1, name: "0001_init", sql: init }],
});
