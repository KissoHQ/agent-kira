CREATE TABLE "model_ends" (
	"use" text PRIMARY KEY NOT NULL,
	"model" text NOT NULL,
	"ends_on" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Only the server asks the service of the model. The web interface reads what it answered.
REVOKE INSERT, UPDATE ON "model_ends" FROM "request_agent_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "model_ends" TO "request_agent_server";
