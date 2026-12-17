-- The 0.1 preview schema (`conversationsSchema`), kept verbatim to test the upgrade.
CREATE TABLE makerkit_conversation (
 tenant_id text NOT NULL, id text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL,
 revision bigint NOT NULL DEFAULT 0, PRIMARY KEY(tenant_id,id)
);
CREATE INDEX makerkit_conversation_resource ON makerkit_conversation(tenant_id,resource_type,resource_id);
CREATE TABLE makerkit_conversation_message (
 tenant_id text NOT NULL, conversation_id text NOT NULL, id text NOT NULL, ordinal bigint NOT NULL,
 request_key text NOT NULL, author_id text NOT NULL, body text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 visibility text NOT NULL CHECK (visibility IN ('shared','staff')), reply_to text,
 PRIMARY KEY(tenant_id,conversation_id,id),
 UNIQUE(tenant_id,conversation_id,ordinal),
 UNIQUE(tenant_id,conversation_id,request_key),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES makerkit_conversation(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,conversation_id,reply_to) REFERENCES makerkit_conversation_message(tenant_id,conversation_id,id)
);
CREATE INDEX makerkit_conversation_shared ON makerkit_conversation_message(tenant_id,conversation_id,ordinal)
 WHERE visibility='shared';
CREATE INDEX makerkit_conversation_reply ON makerkit_conversation_message(tenant_id,conversation_id,reply_to)
 WHERE reply_to IS NOT NULL;
