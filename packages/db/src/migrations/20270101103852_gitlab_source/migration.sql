ALTER TYPE "git_provider_kind" ADD VALUE 'gitlab';--> statement-breakpoint
ALTER TABLE "git_installation" ADD COLUMN "access_token_ciphertext" text;--> statement-breakpoint
ALTER TABLE "git_installation" ADD COLUMN "access_token_expires_on" text;--> statement-breakpoint
ALTER TABLE "git_provider" ADD COLUMN "allow_private_address" boolean DEFAULT false NOT NULL;