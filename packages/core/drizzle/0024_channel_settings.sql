CREATE TABLE "account_mailbox" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"options" jsonb NOT NULL,
	"sealed_keys" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_mailbox_single" CHECK ("account_mailbox"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "channel_settings" (
	"channel" "channel" PRIMARY KEY NOT NULL,
	"options" jsonb NOT NULL,
	"sealed_keys" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_settings_not_widget" CHECK ("channel_settings"."channel" <> 'WIDGET')
);
--> statement-breakpoint
CREATE TABLE "channel_states" (
	"channel" "channel" PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"source" text,
	"label" text,
	"problem" text,
	"settings_at" timestamp with time zone,
	"since" timestamp with time zone NOT NULL,
	"seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "widget_keys" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"sealed_key" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "widget_sites" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "widget_sites_project_id_origin_key" UNIQUE("project_id","origin")
);
--> statement-breakpoint
ALTER TABLE "widget_keys" ADD CONSTRAINT "widget_keys_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "widget_sites" ADD CONSTRAINT "widget_sites_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- The web interface gives the keys of the channels and cannot read them back: a flaw in it does not give
-- away the ones already there.
REVOKE SELECT ON "channel_settings", "widget_keys" FROM "request_agent_app";--> statement-breakpoint
GRANT SELECT ("channel", "options", "updated_at") ON "channel_settings" TO "request_agent_app";--> statement-breakpoint
GRANT SELECT ("project_id", "updated_at") ON "widget_keys" TO "request_agent_app";--> statement-breakpoint
-- A site taken away is a setting that ends, like the channel of a project.
GRANT DELETE ON "widget_sites" TO "request_agent_app";--> statement-breakpoint
-- The server uses these settings and changes none. It has no right on the mailbox of the accounts.
GRANT SELECT ON "channel_settings", "widget_sites", "widget_keys" TO "request_agent_server";--> statement-breakpoint
-- Only the server knows the state of the channels. The web interface reads what it told.
REVOKE INSERT, UPDATE ON "channel_states" FROM "request_agent_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "channel_states" TO "request_agent_server";
