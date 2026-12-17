// The schema.sql the preview release shipped, which hosts applied in `public`. Kept verbatim to
// test the upgrade SQL.
export const previewSchema = `
create table makerkit_bulk_run (
  tenant_id text not null,
  run_id text not null,
  actor_id text not null,
  action text not null,
  action_version text not null,
  selection_mode text not null check (selection_mode in ('queue', 'preview')),
  status text not null check (status in ('preview', 'running', 'done', 'refused')),
  total integer not null check (total >= 0),
  done integer not null default 0 check (done between 0 and total),
  changed integer not null default 0 check (changed >= 0),
  unchanged integer not null default 0 check (unchanged >= 0),
  refused integer not null default 0 check (refused >= 0),
  stale integer not null default 0 check (stale >= 0),
  stop_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, run_id),
  check (changed + unchanged + refused + stale = done),
  check (status <> 'done' or done = total),
  check ((status = 'refused') = (stop_code is not null))
);

create table makerkit_bulk_item (
  tenant_id text not null,
  run_id text not null,
  record_id text not null,
  expected_version text,
  outcome text check (outcome in ('changed', 'unchanged', 'refused', 'stale')),
  code text,
  primary key (tenant_id, run_id, record_id),
  foreign key (tenant_id, run_id) references makerkit_bulk_run,
  check (code is null or outcome is not distinct from 'refused')
);

create index makerkit_bulk_pending on makerkit_bulk_item (tenant_id, run_id, record_id)
  where outcome is null;
`;
