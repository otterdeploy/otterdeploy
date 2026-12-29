CREATE TABLE "netbird_binding" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"environment_id" text,
	"owner_id" text NOT NULL,
	"child" text DEFAULT '' NOT NULL,
	"resource_id" text,
	"management_url" text NOT NULL,
	"account_id" text NOT NULL,
	"cluster_id" text NOT NULL,
	"suffix" text NOT NULL,
	"network" text NOT NULL,
	"group_ids" jsonb NOT NULL,
	"domain" text NOT NULL,
	"imported" boolean DEFAULT false NOT NULL,
	"requested_port" integer,
	"host" text,
	"port" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"remote_id" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"observed_revision" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_check" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "netbird_project" (
	"project_id" text PRIMARY KEY,
	"management_url" text NOT NULL,
	"account_id" text NOT NULL,
	"cluster_id" text NOT NULL,
	"suffix" text NOT NULL,
	"network" text NOT NULL,
	"group_ids" jsonb NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "netbird_endpoint" ON "netbird_binding" ("owner_id","child");--> statement-breakpoint
CREATE UNIQUE INDEX "netbird_resource" ON "netbird_binding" ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "netbird_domain" ON "netbird_binding" ("domain");--> statement-breakpoint
CREATE INDEX "netbird_due" ON "netbird_binding" ("next_check");--> statement-breakpoint
CREATE INDEX "netbird_project_bindings" ON "netbird_binding" ("project_id");--> statement-breakpoint
ALTER TABLE "netbird_binding" ADD CONSTRAINT "netbird_binding_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "netbird_project" ADD CONSTRAINT "netbird_project_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
--> statement-breakpoint
-- Serialize the two kinds of publication on the service row. This also covers
-- generated hosts, preview jobs and old writers that know nothing about NetBird.
CREATE FUNCTION od_guard_public_route() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE svc service_resource%ROWTYPE;
BEGIN
  IF NEW.exposure_scope = 'private' THEN RETURN NEW; END IF;
  -- Generic project routes can name an upstream without a resource ID.
  IF NEW.resource_id IS NOT NULL THEN
    SELECT * INTO svc FROM service_resource WHERE resource_id = NEW.resource_id FOR UPDATE;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(lower(NEW.upstream_host), 8407));
  IF EXISTS (SELECT FROM netbird_binding WHERE host = lower(NEW.upstream_host) OR domain = lower(NEW.domain))
    THEN RAISE EXCEPTION 'Cannot route a private NetBird endpoint through the public edge'; END IF;
  IF NEW.resource_id IS NULL THEN RETURN NEW; END IF;
  IF svc.resource_id IS NOT NULL AND EXISTS (
    SELECT FROM netbird_binding b WHERE b.resource_id = svc.resource_id
      OR (b.owner_id = svc.stack_id AND b.child = svc.compose_service)
  ) THEN RAISE EXCEPTION 'Withdraw NetBird HTTPS before adding public routes'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER od_guard_public_route BEFORE INSERT OR UPDATE OF resource_id, upstream_host, domain, exposure_scope, enabled
  ON proxy_route FOR EACH ROW EXECUTE FUNCTION od_guard_public_route();
--> statement-breakpoint
CREATE FUNCTION od_guard_public_service() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.public_enabled OR NEW.previews_enabled OR NEW.public_domain IS NOT NULL) AND EXISTS (
    SELECT FROM netbird_binding b WHERE b.resource_id = NEW.resource_id
      OR (b.owner_id = NEW.stack_id AND b.child = NEW.compose_service)
  ) THEN RAISE EXCEPTION 'Withdraw NetBird HTTPS before enabling public access'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER od_guard_public_service BEFORE INSERT OR UPDATE OF public_enabled, previews_enabled, public_domain
  ON service_resource FOR EACH ROW EXECUTE FUNCTION od_guard_public_service();
--> statement-breakpoint
-- Keep the remote ID even when a cascade removes every app row.
CREATE FUNCTION od_withdraw_netbird() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE netbird_binding SET enabled = false, status = 'removing', next_check = now(),
    attempts = 0, revision = revision + 1
    WHERE (resource_id = OLD.id OR owner_id = OLD.id) AND enabled;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER od_withdraw_netbird BEFORE DELETE ON resource
  FOR EACH ROW EXECUTE FUNCTION od_withdraw_netbird();
--> statement-breakpoint
-- Swarm publishes raw TCP and UDP declarations on the host. A later
-- redeploy must never make this change behind the private switch.
CREATE FUNCTION od_guard_private_port() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE svc service_resource%ROWTYPE;
BEGIN
  IF NEW.protocol = 'tcp' AND NEW.app_protocol = 'http' THEN RETURN NEW; END IF;
  SELECT * INTO svc FROM service_resource WHERE resource_id = NEW.service_resource_id FOR UPDATE;
  IF FOUND AND EXISTS (
    SELECT FROM netbird_binding b WHERE b.resource_id = svc.resource_id
      OR (b.owner_id = svc.stack_id AND b.child = svc.compose_service)
  ) THEN RAISE EXCEPTION 'Cannot publish host ports on a private service'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER od_guard_private_port BEFORE INSERT OR UPDATE ON service_port
  FOR EACH ROW EXECUTE FUNCTION od_guard_private_port();
--> statement-breakpoint
-- Build workers and the API both finish deployments. Wake the controller in
-- the same transaction, including a git stack's first materialized child.
CREATE FUNCTION od_recheck_netbird() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE netbird_binding b SET next_check = now(), attempts = 0, status = 'pending',
    last_error = NULL, revision = revision + 1
  FROM service_resource svc
  WHERE svc.resource_id = NEW.resource_id AND b.enabled AND
    (b.resource_id = svc.resource_id OR (b.owner_id = svc.stack_id AND b.child = svc.compose_service));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER od_recheck_netbird AFTER INSERT OR UPDATE OF status ON deployment
  FOR EACH ROW WHEN (NEW.status = 'running' AND NEW.preview_id IS NULL)
  EXECUTE FUNCTION od_recheck_netbird();
