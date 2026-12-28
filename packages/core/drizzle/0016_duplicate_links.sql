ALTER TYPE "public"."event_type" ADD VALUE 'DUPLICATE_REJECTED';--> statement-breakpoint
ALTER TYPE "public"."event_type" ADD VALUE 'MESSAGE_MOVED';--> statement-breakpoint
CREATE TABLE "request_embeddings" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"embedding_model" text NOT NULL,
	"text_hash" text NOT NULL,
	"embedding" vector(1024) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "duplicate_confirmed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "request_embeddings" ADD CONSTRAINT "request_embeddings_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_confirmed_duplicate_has_original" CHECK (not "requests"."duplicate_confirmed" or "requests"."duplicate_of_request_id" is not null);--> statement-breakpoint
-- Until now, a person who confirmed a duplicate closed it, in one action. The same event without a
-- closing at the same time only says that a possible duplicate was linked to another request.
UPDATE "requests" SET "duplicate_confirmed" = true
WHERE "status" = 'CLOSED' AND "duplicate_of_request_id" IS NOT NULL AND EXISTS (
  SELECT FROM "events" AS "marked"
  JOIN "events" AS "closed" ON "closed"."request_id" = "marked"."request_id"
    AND "closed"."created_at" = "marked"."created_at"
  WHERE "marked"."request_id" = "requests"."id" AND "marked"."type" = 'MARKED_DUPLICATE'
    AND "closed"."type" = 'STATUS_CHANGED' AND "closed"."data" ->> 'to' = 'CLOSED'
);--> statement-breakpoint
-- A confirmed duplicate now follows its original: its sender is no longer told that it is closed
-- while the team still works on the problem.
WITH "followed" AS (
  UPDATE "requests" SET "status" = CASE "original"."status" WHEN 'WAITING_FOR_INFO' THEN 'NEW' ELSE "original"."status" END
  FROM "requests" AS "original"
  WHERE "original"."id" = "requests"."duplicate_of_request_id" AND "requests"."duplicate_confirmed"
    AND "original"."status" <> 'CLOSED'
  RETURNING "requests"."id", "requests"."status"
)
INSERT INTO "events" ("request_id", "type", "actor_type", "data")
SELECT "id", 'STATUS_CHANGED', 'SYSTEM', jsonb_build_object('from', 'CLOSED', 'to', "status") FROM "followed";--> statement-breakpoint
-- Only the server compares the requests. The web interface has no use of these vectors.
REVOKE ALL ON "request_embeddings" FROM "request_agent_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "request_embeddings" TO "request_agent_server";
