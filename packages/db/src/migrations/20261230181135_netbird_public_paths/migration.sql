ALTER TABLE "netbird_binding" ADD COLUMN "domain_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "netbird_binding" ADD COLUMN "public_routes" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
-- A named service may compete with a different service or the dashboard for
-- the same hostname. Serialize all three writers, including older clients.
CREATE FUNCTION od_guard_netbird_name() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE hostname text;
BEGIN
  IF TG_TABLE_NAME = 'platform_settings' THEN
    hostname := lower(NEW.control_plane_fqdn);
  ELSE
    hostname := lower(NEW.domain);
  END IF;
  IF hostname IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(hostname, 8408));
  IF TG_TABLE_NAME = 'netbird_binding' THEN
    IF EXISTS (SELECT FROM proxy_route WHERE lower(domain) = hostname)
      OR EXISTS (SELECT FROM platform_settings WHERE lower(control_plane_fqdn) = hostname)
    THEN RAISE EXCEPTION 'This hostname is already reserved'; END IF;
  ELSIF EXISTS (SELECT FROM netbird_binding WHERE domain = hostname) THEN
    RAISE EXCEPTION 'This hostname is reserved by NetBird';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER od_guard_netbird_name BEFORE INSERT OR UPDATE OF domain ON netbird_binding
  FOR EACH ROW EXECUTE FUNCTION od_guard_netbird_name();
--> statement-breakpoint
CREATE TRIGGER od_guard_route_name BEFORE INSERT OR UPDATE OF domain ON proxy_route
  FOR EACH ROW EXECUTE FUNCTION od_guard_netbird_name();
--> statement-breakpoint
CREATE TRIGGER od_guard_control_name BEFORE INSERT OR UPDATE OF control_plane_fqdn ON platform_settings
  FOR EACH ROW EXECUTE FUNCTION od_guard_netbird_name();
