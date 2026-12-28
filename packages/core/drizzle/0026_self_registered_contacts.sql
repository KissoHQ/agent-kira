ALTER TABLE "contacts" ADD COLUMN "self_registered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- The agent adds the people whose channel proved who they are, with nothing but this proof.
GRANT INSERT ("email", "slack_user_id", "self_registered") ON "contacts" TO "request_agent_server";
