-- The purge runs every day on its own: it gets only what it needs to find and delete what is too old, and
-- can read neither the messages, nor the people, nor the requests themselves.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'request_agent_purge') THEN
    CREATE ROLE "request_agent_purge" NOLOGIN;
  END IF;
END
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA "public" TO "request_agent_purge";--> statement-breakpoint
GRANT SELECT ("expires_at", "revoked_at"), DELETE ON "staff_sessions" TO "request_agent_purge";--> statement-breakpoint
-- How long ago a file and its request ended.
GRANT SELECT ("id", "message_id", "storage_ref", "created_at"), UPDATE ("storage_ref") ON "attachments" TO "request_agent_purge";--> statement-breakpoint
GRANT SELECT ("id", "request_id", "handled_at") ON "messages" TO "request_agent_purge";--> statement-breakpoint
GRANT SELECT ("id", "status", "needs_review") ON "requests" TO "request_agent_purge";--> statement-breakpoint
GRANT SELECT ("request_id", "type", "created_at") ON "events" TO "request_agent_purge";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "files_to_delete" TO "request_agent_purge";--> statement-breakpoint
-- Empties the original payload of the messages handled and answered before a date, and of the answers sent
-- before it. The payload holds the text of the message, and telling an emptied one takes the right to
-- read it: this function runs with the rights of its owner, so the purge only learns how many it emptied.
CREATE FUNCTION "empty_message_sources"("before" timestamp with time zone) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH emptied AS (
    UPDATE public.messages SET raw = '{}'
    WHERE (direction = 'OUTBOUND' OR handled_at IS NOT NULL)
      AND pending_reply IS NULL AND received_at < before AND raw <> '{}'
    RETURNING 1
  )
  SELECT count(*)::integer FROM emptied
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "empty_message_sources" FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "empty_message_sources" TO "request_agent_purge";
