ALTER TABLE "widget_keys" ALTER COLUMN "sealed_key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_settings" ADD COLUMN "has_keys" boolean GENERATED ALWAYS AS (sealed_keys is not null) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_settings" ADD COLUMN "answers_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "widget_keys" ADD COLUMN "has_key" boolean GENERATED ALWAYS AS (sealed_key is not null) STORED NOT NULL;--> statement-breakpoint
-- What the web interface has to know of the keys that it cannot read.
GRANT SELECT ("has_keys", "answers_since") ON "channel_settings" TO "request_agent_app";--> statement-breakpoint
GRANT SELECT ("has_key") ON "widget_keys" TO "request_agent_app";
