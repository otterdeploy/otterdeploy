CREATE TYPE "health_check_protocol" AS ENUM('http', 'tcp', 'dns', 'tls');--> statement-breakpoint
CREATE TYPE "health_check_status" AS ENUM('up', 'degraded', 'down', 'unknown');--> statement-breakpoint
CREATE TYPE "incident_status" AS ENUM('investigating', 'identified', 'monitoring', 'resolved');--> statement-breakpoint
CREATE TYPE "status_page_visibility" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TABLE "health_check" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"protocol" "health_check_protocol" NOT NULL,
	"target" text NOT NULL,
	"interval_seconds" integer NOT NULL,
	"timeout_ms" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "health_check_state" (
	"check_id" text PRIMARY KEY,
	"next_run_at" timestamp with time zone NOT NULL,
	"state" "health_check_status" DEFAULT 'unknown'::"health_check_status" NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_at" timestamp with time zone,
	"latency_ms" integer,
	"message" text,
	"notified_state" "health_check_status" DEFAULT 'up'::"health_check_status" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"title" text NOT NULL,
	"status" "incident_status" NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"postmortem" text DEFAULT '' NOT NULL,
	"opened_by_observation_id" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_component" (
	"incident_id" text,
	"component_id" text,
	CONSTRAINT "incident_component_pkey" PRIMARY KEY("incident_id","component_id")
);
--> statement-breakpoint
CREATE TABLE "incident_update" (
	"id" text PRIMARY KEY,
	"incident_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"status" "incident_status" NOT NULL,
	"message" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "maintenance_component" (
	"maintenance_window_id" text,
	"component_id" text,
	CONSTRAINT "maintenance_component_pkey" PRIMARY KEY("maintenance_window_id","component_id")
);
--> statement-breakpoint
CREATE TABLE "maintenance_window" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"title" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"accent" text NOT NULL,
	"visibility" "status_page_visibility" DEFAULT 'private'::"status_page_visibility" NOT NULL,
	"published_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_component" (
	"id" text PRIMARY KEY,
	"status_page_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"check_id" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_domain" (
	"id" text PRIMARY KEY,
	"status_page_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"hostname" text NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_subscriber" (
	"id" text PRIMARY KEY,
	"status_page_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"confirmed_at" timestamp with time zone,
	"unsubscribed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "health_check_org_idx" ON "health_check" ("organization_id");--> statement-breakpoint
CREATE INDEX "health_check_state_due_idx" ON "health_check_state" ("next_run_at");--> statement-breakpoint
CREATE INDEX "incident_org_started_idx" ON "incident" ("organization_id","started_at");--> statement-breakpoint
CREATE INDEX "incident_component_component_idx" ON "incident_component" ("component_id");--> statement-breakpoint
CREATE INDEX "incident_update_incident_created_idx" ON "incident_update" ("incident_id","created_at");--> statement-breakpoint
CREATE INDEX "maintenance_component_component_idx" ON "maintenance_component" ("component_id");--> statement-breakpoint
CREATE INDEX "maintenance_window_org_starts_idx" ON "maintenance_window" ("organization_id","starts_at");--> statement-breakpoint
CREATE INDEX "status_page_org_idx" ON "status_page" ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_org_slug_uq" ON "status_page" ("organization_id","slug");--> statement-breakpoint
CREATE INDEX "status_page_component_page_idx" ON "status_page_component" ("status_page_id");--> statement-breakpoint
CREATE INDEX "status_page_component_org_idx" ON "status_page_component" ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_domain_hostname_uq" ON "status_page_domain" ("hostname");--> statement-breakpoint
CREATE INDEX "status_page_domain_page_idx" ON "status_page_domain" ("status_page_id");--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_subscriber_page_email_uq" ON "status_page_subscriber" ("status_page_id","email");--> statement-breakpoint
CREATE INDEX "status_page_subscriber_org_idx" ON "status_page_subscriber" ("organization_id");--> statement-breakpoint
ALTER TABLE "health_check" ADD CONSTRAINT "health_check_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "health_check_state" ADD CONSTRAINT "health_check_state_check_id_health_check_id_fkey" FOREIGN KEY ("check_id") REFERENCES "health_check"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "incident" ADD CONSTRAINT "incident_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "incident_component" ADD CONSTRAINT "incident_component_incident_id_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incident"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "incident_component" ADD CONSTRAINT "incident_component_component_id_status_page_component_id_fkey" FOREIGN KEY ("component_id") REFERENCES "status_page_component"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "incident_update" ADD CONSTRAINT "incident_update_incident_id_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incident"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "incident_update" ADD CONSTRAINT "incident_update_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "maintenance_component" ADD CONSTRAINT "maintenance_component_3Qc6hdXOsFXr_fkey" FOREIGN KEY ("maintenance_window_id") REFERENCES "maintenance_window"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "maintenance_component" ADD CONSTRAINT "maintenance_component_CzohQWhWFuYW_fkey" FOREIGN KEY ("component_id") REFERENCES "status_page_component"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "maintenance_window" ADD CONSTRAINT "maintenance_window_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page" ADD CONSTRAINT "status_page_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page_component" ADD CONSTRAINT "status_page_component_status_page_id_status_page_id_fkey" FOREIGN KEY ("status_page_id") REFERENCES "status_page"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page_component" ADD CONSTRAINT "status_page_component_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page_component" ADD CONSTRAINT "status_page_component_check_id_health_check_id_fkey" FOREIGN KEY ("check_id") REFERENCES "health_check"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "status_page_domain" ADD CONSTRAINT "status_page_domain_status_page_id_status_page_id_fkey" FOREIGN KEY ("status_page_id") REFERENCES "status_page"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page_domain" ADD CONSTRAINT "status_page_domain_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page_subscriber" ADD CONSTRAINT "status_page_subscriber_status_page_id_status_page_id_fkey" FOREIGN KEY ("status_page_id") REFERENCES "status_page"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "status_page_subscriber" ADD CONSTRAINT "status_page_subscriber_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;