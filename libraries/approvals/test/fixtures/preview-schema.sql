-- The 0.1 preview schema (`approvalsSchema`), kept verbatim to test the upgrade.
CREATE TABLE makerkit_approval_request (
 tenant_id text NOT NULL, type text NOT NULL, subject_id text NOT NULL, id text NOT NULL,
 subject_version text NOT NULL, request_key text NOT NULL, requested_by text NOT NULL,
 initial_assignee_id text, assignee_id text, decision text, decided_by text,
 revision bigint NOT NULL DEFAULT 0,
 CHECK ((decision IS NULL)=(decided_by IS NULL)),
 PRIMARY KEY (tenant_id,type,subject_id,id),
 UNIQUE (tenant_id,type,subject_id,request_key)
);
CREATE TABLE makerkit_approval_event (
 tenant_id text NOT NULL, type text NOT NULL, subject_id text NOT NULL, approval_id text NOT NULL,
 key text NOT NULL, action text NOT NULL CHECK (action IN ('request','assign','decide')),
 actor_id text NOT NULL, value text, revision bigint NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant_id,type,subject_id,approval_id,key),
 UNIQUE (tenant_id,type,subject_id,approval_id,revision),
 FOREIGN KEY (tenant_id,type,subject_id,approval_id) REFERENCES
   makerkit_approval_request(tenant_id,type,subject_id,id) ON DELETE CASCADE
);
