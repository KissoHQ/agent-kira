-- The role of the purge chooses the date: whatever it asks, the payload of a message of the last day
-- stays, so a stolen password cannot erase what just came.
CREATE OR REPLACE FUNCTION "empty_message_sources"("before" timestamp with time zone) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH emptied AS (
    UPDATE public.messages SET raw = '{}'
    WHERE (direction = 'OUTBOUND' OR handled_at IS NOT NULL)
      AND pending_reply IS NULL AND received_at < least(before, now() - interval '1 day') AND raw <> '{}'
    RETURNING 1
  )
  SELECT count(*)::integer FROM emptied
$$;
