-- Keep the incremental identity feed focused on active relationships and avoid duplicate rows.
-- For UPDATE, emit once per distinct prospect whose active duplicate-link membership changed:
-- old active members and new active members. Inactive-to-inactive edits affect no current identity.
CREATE OR REPLACE FUNCTION public.growth_capture_duplicate_link_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE affected_prospect_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.restored_at IS NULL THEN
      PERFORM public.growth_record_identity_change(NEW.prospect_id, 'upsert');
      PERFORM public.growth_record_identity_change(NEW.canonical_prospect_id, 'upsert');
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.restored_at IS NULL THEN
      PERFORM public.growth_record_identity_change(OLD.prospect_id, 'upsert');
      PERFORM public.growth_record_identity_change(OLD.canonical_prospect_id, 'upsert');
    END IF;
    RETURN OLD;
  END IF;

  IF ROW(NEW.prospect_id, NEW.canonical_prospect_id, NEW.restored_at) IS DISTINCT FROM
     ROW(OLD.prospect_id, OLD.canonical_prospect_id, OLD.restored_at) THEN
    FOR affected_prospect_id IN
      SELECT DISTINCT affected.prospect_id
      FROM (VALUES
        (CASE WHEN OLD.restored_at IS NULL THEN OLD.prospect_id END),
        (CASE WHEN OLD.restored_at IS NULL THEN OLD.canonical_prospect_id END),
        (CASE WHEN NEW.restored_at IS NULL THEN NEW.prospect_id END),
        (CASE WHEN NEW.restored_at IS NULL THEN NEW.canonical_prospect_id END)
      ) AS affected(prospect_id)
      WHERE affected.prospect_id IS NOT NULL
      ORDER BY affected.prospect_id
    LOOP
      PERFORM public.growth_record_identity_change(affected_prospect_id, 'upsert');
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.growth_capture_duplicate_link_change() FROM PUBLIC;
