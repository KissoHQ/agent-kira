CREATE TABLE "slack_cursors" (
	"workspace" text PRIMARY KEY NOT NULL,
	"received_until" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Only the server reads Slack. The web interface has no use for it.
REVOKE ALL ON "slack_cursors" FROM "request_agent_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "slack_cursors" TO "request_agent_server";
