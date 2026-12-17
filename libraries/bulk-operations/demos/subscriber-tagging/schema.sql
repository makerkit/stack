create table workspace_operator (
  workspace text not null,
  actor text not null,
  can_tag boolean not null,
  primary key (workspace, actor)
);
create table subscriber (
  workspace text not null,
  id text not null,
  signed_up date not null default '2025-04-01',
  status text not null default 'active',
  version integer not null default 1,
  tagged boolean not null default false,
  blocked boolean not null default false,
  withheld boolean not null default false,
  writes integer not null default 0,
  primary key (workspace, id)
);
create index subscriber_selection on subscriber (workspace, status, signed_up);
create table tag_delivery (
  workspace text not null,
  run_id text not null,
  checkpoint integer not null,
  primary key (workspace, run_id, checkpoint),
  foreign key (workspace, run_id) references run (tenant_id, run_id)
);
