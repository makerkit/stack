-- The 0.1 preview schema (`sharedInboxSchema`), kept verbatim to test the upgrade.
-- Apply it after the Conversations preview schema.
CREATE TABLE makerkit_inbox_ticket (
 tenant_id text NOT NULL, conversation_id text NOT NULL,
 state text NOT NULL DEFAULT 'waiting_for_team' CHECK (state IN ('waiting_for_team','waiting_for_customer','closed')),
 assignee_id text, revision bigint NOT NULL DEFAULT 0, last_activity_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 automation_paused boolean NOT NULL DEFAULT false, pending_review boolean NOT NULL DEFAULT false,
 PRIMARY KEY (tenant_id,conversation_id),
 FOREIGN KEY (tenant_id,conversation_id) REFERENCES makerkit_conversation(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX makerkit_inbox_activity ON makerkit_inbox_ticket(tenant_id,state,last_activity_at,conversation_id);
CREATE INDEX makerkit_inbox_assignee ON makerkit_inbox_ticket(tenant_id,state,assignee_id,last_activity_at,conversation_id);
CREATE INDEX makerkit_inbox_review_activity ON makerkit_inbox_ticket(tenant_id,state,last_activity_at,conversation_id) WHERE pending_review;
CREATE INDEX makerkit_inbox_review_assignee ON makerkit_inbox_ticket(tenant_id,state,assignee_id,last_activity_at,conversation_id) WHERE pending_review;
CREATE TABLE makerkit_inbox_command (
 tenant_id text NOT NULL, conversation_id text NOT NULL, request_key text NOT NULL,
 content text NOT NULL, message_id text,
 PRIMARY KEY (tenant_id,conversation_id,request_key),
 FOREIGN KEY (tenant_id,conversation_id) REFERENCES makerkit_inbox_ticket(tenant_id,conversation_id) ON DELETE CASCADE
);
CREATE TABLE makerkit_inbox_draft (
 tenant_id text NOT NULL, conversation_id text NOT NULL, id text NOT NULL,
 body text NOT NULL, author_id text NOT NULL, conversation_revision bigint NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
 decided_by text, approved_message_id text, PRIMARY KEY(tenant_id,conversation_id,id),
 CONSTRAINT makerkit_inbox_draft_approved_message_ref FOREIGN KEY (tenant_id,conversation_id,approved_message_id) REFERENCES makerkit_conversation_message(tenant_id,conversation_id,id) DEFERRABLE INITIALLY DEFERRED,
 CHECK ((status='pending')=(decided_by IS NULL)),
 CHECK ((status='approved')=(approved_message_id IS NOT NULL)),
 FOREIGN KEY (tenant_id,conversation_id) REFERENCES makerkit_inbox_ticket(tenant_id,conversation_id) ON DELETE CASCADE
);
CREATE TABLE makerkit_inbox_inbound (
 tenant_id text NOT NULL, mailbox text NOT NULL, event_id text NOT NULL, conversation_id text NOT NULL,
 first_received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant_id,mailbox,event_id)
);
CREATE INDEX makerkit_inbox_inbound_retention ON makerkit_inbox_inbound(tenant_id,first_received_at);
CREATE TABLE makerkit_inbox_delivery (
 tenant_id text NOT NULL, conversation_id text NOT NULL, message_id text NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','unknown')),
 provider_id text, revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
 CHECK ((status='queued')=(revision=0)), PRIMARY KEY (tenant_id,conversation_id,message_id),
 FOREIGN KEY (tenant_id,conversation_id,message_id) REFERENCES
   makerkit_conversation_message(tenant_id,conversation_id,id) ON DELETE CASCADE
);
CREATE INDEX makerkit_inbox_pending ON makerkit_inbox_draft(tenant_id,conversation_id,id) WHERE status='pending';
