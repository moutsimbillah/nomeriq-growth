-- created_at is part of the identity export, so changes to it must enter the incremental feed.
-- This append-only correction extends the 047 trigger comparison without rewriting history.
CREATE OR REPLACE FUNCTION growth_capture_prospect_identity_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM growth_record_identity_change(OLD.id, 'delete');
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' OR ROW(
    NEW.business_name, NEW.name_key, NEW.website_url, NEW.domain_key, NEW.categories,
    NEW.qualification_status, NEW.status, NEW.archived_at, NEW.instagram_key, NEW.instagram_url,
    NEW.youtube_key, NEW.youtube_url, NEW.x_key, NEW.x_url, NEW.telegram_key, NEW.telegram_url,
    NEW.linkedin_url, NEW.other_socials, NEW.created_at, NEW.updated_at
  ) IS DISTINCT FROM ROW(
    OLD.business_name, OLD.name_key, OLD.website_url, OLD.domain_key, OLD.categories,
    OLD.qualification_status, OLD.status, OLD.archived_at, OLD.instagram_key, OLD.instagram_url,
    OLD.youtube_key, OLD.youtube_url, OLD.x_key, OLD.x_url, OLD.telegram_key, OLD.telegram_url,
    OLD.linkedin_url, OLD.other_socials, OLD.created_at, OLD.updated_at
  ) THEN
    PERFORM growth_record_identity_change(NEW.id, 'upsert');
  END IF;
  RETURN NEW;
END $$;
