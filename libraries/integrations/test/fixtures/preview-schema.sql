-- integrationsSchema from the preview release (0.1.x), verbatim. The upgrade test applies it
-- to a scratch schema and runs the upgrade fixture against it.
CREATE TABLE makerkit_integration_receipt (
 tenant text NOT NULL, source text NOT NULL, delivery_id text NOT NULL, digest bytea NOT NULL,
 received timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,source,delivery_id)
);
CREATE INDEX makerkit_integration_receipt_retention
 ON makerkit_integration_receipt(received,tenant,source,delivery_id);
CREATE TABLE makerkit_integration_subscription (
 tenant text NOT NULL, id text NOT NULL, endpoint text NOT NULL, topics text[] NOT NULL,
 key_id text NOT NULL, enabled boolean NOT NULL DEFAULT true, PRIMARY KEY(tenant,id)
);
CREATE TABLE makerkit_integration_event (
 tenant text NOT NULL, id text NOT NULL, topic text NOT NULL, payload jsonb NOT NULL,
 created timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id)
);
CREATE TABLE makerkit_integration_delivery (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), subscription text NOT NULL,
 event text NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','delivered','failed')),
 body text NOT NULL CHECK (octet_length(body) <= 1048576),
 attempts int NOT NULL DEFAULT 0, total_attempts bigint NOT NULL DEFAULT 0, last_status int, last_failure text, available timestamptz NOT NULL DEFAULT clock_timestamp(),
 lease uuid, created timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((status='sending') = (lease IS NOT NULL)),
 CHECK (attempts BETWEEN 0 AND 5 AND total_attempts >= attempts),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,event,subscription),
 FOREIGN KEY(tenant,event) REFERENCES makerkit_integration_event(tenant,id),
 FOREIGN KEY(tenant,subscription) REFERENCES makerkit_integration_subscription(tenant,id)
);
CREATE INDEX makerkit_integration_ready ON makerkit_integration_delivery(tenant,available,id)
 WHERE status IN ('pending','sending');
CREATE INDEX makerkit_integration_history ON makerkit_integration_delivery(tenant,created DESC,id DESC);
CREATE INDEX makerkit_integration_history_status ON makerkit_integration_delivery(tenant,status,created DESC,id DESC);
CREATE INDEX makerkit_integration_subscription_ready
 ON makerkit_integration_delivery(tenant,subscription,available)
 WHERE status IN ('pending','sending') AND attempts < 5;
CREATE INDEX makerkit_integration_exhausted
 ON makerkit_integration_delivery(tenant,available,id) WHERE status='sending' AND attempts=5;
CREATE TABLE makerkit_integration_tenant_ready (
 tenant text PRIMARY KEY,
 available timestamptz
);
CREATE INDEX makerkit_integration_tenant_due
 ON makerkit_integration_tenant_ready(available,tenant) WHERE available IS NOT NULL;

CREATE FUNCTION makerkit_integration_refresh_ready(target_tenant text) RETURNS void
LANGUAGE plpgsql AS $function$
DECLARE
 next_available timestamptz;
BEGIN
 INSERT INTO makerkit_integration_tenant_ready(tenant) VALUES (target_tenant)
 ON CONFLICT DO NOTHING;
 -- Read the candidates after serializing with other writers for this tenant.
 PERFORM 1 FROM makerkit_integration_tenant_ready WHERE tenant=target_tenant FOR UPDATE;
 SELECT LEAST(
   (SELECT min(head.available)
    FROM makerkit_integration_subscription s
    CROSS JOIN LATERAL (
      SELECT d.available FROM makerkit_integration_delivery d
      WHERE (d.tenant,d.subscription)=(s.tenant,s.id)
        AND d.status IN ('pending','sending') AND d.attempts<5
      ORDER BY d.available LIMIT 1
    ) head WHERE s.tenant=target_tenant AND s.enabled),
   (SELECT available FROM makerkit_integration_delivery
    WHERE tenant=target_tenant AND status='sending' AND attempts=5
    ORDER BY available LIMIT 1)
 ) INTO next_available;
 -- Version the row even when the minimum stays put. A concurrent writer using
 -- a fixed transaction snapshot must retry rather than overwrite a newer head.
 UPDATE makerkit_integration_tenant_ready SET available=next_available
 WHERE tenant=target_tenant;
END;
$function$;

CREATE FUNCTION makerkit_integration_delivery_changed() RETURNS trigger
LANGUAGE plpgsql AS $function$
DECLARE
 scope record;
BEGIN
 IF TG_OP='INSERT' THEN
   FOR scope IN SELECT DISTINCT tenant FROM new_deliveries ORDER BY tenant LOOP
     PERFORM makerkit_integration_refresh_ready(scope.tenant);
   END LOOP;
 ELSIF TG_OP='DELETE' THEN
   FOR scope IN SELECT DISTINCT tenant FROM old_deliveries ORDER BY tenant LOOP
     PERFORM makerkit_integration_refresh_ready(scope.tenant);
   END LOOP;
 ELSE
   FOR scope IN SELECT tenant FROM new_deliveries
                UNION SELECT tenant FROM old_deliveries ORDER BY tenant LOOP
     PERFORM makerkit_integration_refresh_ready(scope.tenant);
   END LOOP;
 END IF;
 RETURN NULL;
END;
$function$;

CREATE TRIGGER makerkit_integration_delivery_inserted AFTER INSERT ON makerkit_integration_delivery
 REFERENCING NEW TABLE AS new_deliveries FOR EACH STATEMENT EXECUTE FUNCTION makerkit_integration_delivery_changed();
CREATE TRIGGER makerkit_integration_delivery_updated AFTER UPDATE ON makerkit_integration_delivery
 REFERENCING NEW TABLE AS new_deliveries OLD TABLE AS old_deliveries
 FOR EACH STATEMENT EXECUTE FUNCTION makerkit_integration_delivery_changed();
CREATE TRIGGER makerkit_integration_delivery_deleted AFTER DELETE ON makerkit_integration_delivery
 REFERENCING OLD TABLE AS old_deliveries FOR EACH STATEMENT EXECUTE FUNCTION makerkit_integration_delivery_changed();

CREATE FUNCTION makerkit_integration_subscription_changed() RETURNS trigger
LANGUAGE plpgsql AS $function$
DECLARE
 scope record;
BEGIN
 FOR scope IN
   SELECT DISTINCT n.tenant FROM new_subscriptions n JOIN old_subscriptions o USING (tenant,id)
   WHERE n.enabled IS DISTINCT FROM o.enabled ORDER BY n.tenant
 LOOP
   PERFORM makerkit_integration_refresh_ready(scope.tenant);
 END LOOP;
 RETURN NULL;
END;
$function$;

CREATE TRIGGER makerkit_integration_subscription_updated AFTER UPDATE ON makerkit_integration_subscription
 REFERENCING NEW TABLE AS new_subscriptions OLD TABLE AS old_subscriptions
 FOR EACH STATEMENT EXECUTE FUNCTION makerkit_integration_subscription_changed();

DO $install$
DECLARE
 target_schema name := current_schema();
BEGIN
 EXECUTE format('ALTER FUNCTION %I.makerkit_integration_refresh_ready(text) SET search_path TO pg_catalog, %I, pg_temp',
                target_schema, target_schema);
 EXECUTE format('ALTER FUNCTION %I.makerkit_integration_delivery_changed() SET search_path TO pg_catalog, %I, pg_temp',
                target_schema, target_schema);
 EXECUTE format('ALTER FUNCTION %I.makerkit_integration_subscription_changed() SET search_path TO pg_catalog, %I, pg_temp',
                target_schema, target_schema);
END;
$install$;
