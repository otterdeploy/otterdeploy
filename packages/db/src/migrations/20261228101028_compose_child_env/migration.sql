CREATE TABLE "compose_child_env" (
	"service_resource_id" text PRIMARY KEY,
	"file_env" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "compose_child_env" ADD CONSTRAINT "compose_child_env_anlMx0RryRgU_fkey" FOREIGN KEY ("service_resource_id") REFERENCES "service_resource"("resource_id") ON DELETE CASCADE;