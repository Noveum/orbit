ALTER TABLE "email_delivery" ADD COLUMN "lease_token" text;--> statement-breakpoint
ALTER TABLE "email_delivery" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "email_delivery" ADD COLUMN "first_attempt_at" timestamp with time zone;