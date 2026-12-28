CREATE TABLE "files_to_delete" (
	"storage_ref" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- The web interface lists a file that an administrator deletes. Only the purge and the erasure read and
-- empty the list.
REVOKE ALL ON "files_to_delete" FROM "request_agent_app";--> statement-breakpoint
GRANT INSERT ON "files_to_delete" TO "request_agent_app";
