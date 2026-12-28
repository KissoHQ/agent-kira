CREATE TYPE "public"."staff_link_purpose" AS ENUM('FIRST_ADMIN', 'INVITATION', 'NEW_PASSWORD');--> statement-breakpoint
CREATE TABLE "staff_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"purpose" "staff_link_purpose" NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"role" "staff_role",
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_links_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "staff_links_email_lowercase" CHECK ("staff_links"."email" = lower("staff_links"."email"))
);
--> statement-breakpoint
CREATE INDEX "staff_links_email_idx" ON "staff_links" USING btree ("email");--> statement-breakpoint
-- The daily purge deletes the links that ended, without reading whose they are.
GRANT SELECT ("expires_at", "closed_at"), DELETE ON "staff_links" TO "request_agent_purge";
