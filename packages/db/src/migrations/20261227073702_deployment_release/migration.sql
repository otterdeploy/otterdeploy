CREATE TABLE "deployment_release" (
	"deployment_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"state" text NOT NULL,
	"failed_phase" text,
	"steps" jsonb DEFAULT '[]' NOT NULL,
	"error_message" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" text,
	"recovery_note" text
);
--> statement-breakpoint
CREATE INDEX "deployment_release_project_idx" ON "deployment_release" ("project_id");--> statement-breakpoint
ALTER TABLE "deployment_release" ADD CONSTRAINT "deployment_release_deployment_id_deployment_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployment"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployment_release" ADD CONSTRAINT "deployment_release_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;