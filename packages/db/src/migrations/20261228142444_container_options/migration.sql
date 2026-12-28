ALTER TABLE "compose_resource" ADD COLUMN "granted_capabilities" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "compose_resource" ADD COLUMN "capabilities_granted_by" text;--> statement-breakpoint
ALTER TABLE "service_resource" ADD COLUMN "container_options" jsonb;