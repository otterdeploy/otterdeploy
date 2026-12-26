CREATE TABLE "onboarding" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"page" text NOT NULL,
	"state" jsonb DEFAULT '{}' NOT NULL,
	"project_id" text,
	"launched_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_organization_unique" ON "onboarding" ("organization_id");--> statement-breakpoint
ALTER TABLE "onboarding" ADD CONSTRAINT "onboarding_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "onboarding" ADD CONSTRAINT "onboarding_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE SET NULL;