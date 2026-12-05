-- Transactional, replay-safe identity change feed. The single clock row serializes sequence
-- assignment across writers; a sequence-only watermark would be unsafe because transactions can
-- allocate sequence values and commit out of order. No lock or transaction survives an MCP request.
CREATE TABLE IF NOT EXISTS identity_sync_clock (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
);
INSERT INTO identity_sync_clock(singleton, last_seq) VALUES (true, 0)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS prospect_identity_changes (
  change_seq bigint PRIMARY KEY,
  prospect_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('upsert', 'delete'))
);
CREATE INDEX IF NOT EXISTS prospect_identity_changes_prospect_seq_idx
  ON prospect_identity_changes(prospect_id, change_seq DESC);
ALTER TABLE identity_sync_clock ENABLE ROW LEVEL SECURITY;
ALTER TABLE prospect_identity_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON identity_sync_clock, prospect_identity_changes FROM PUBLIC;

CREATE OR REPLACE FUNCTION growth_record_identity_change(target_id uuid, event_operation text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE assigned_seq bigint;
BEGIN
  IF target_id IS NULL THEN RETURN; END IF;
  UPDATE identity_sync_clock SET last_seq = last_seq + 1 WHERE singleton = true
    RETURNING last_seq INTO assigned_seq;
  INSERT INTO prospect_identity_changes(change_seq, prospect_id, operation)
    VALUES (assigned_seq, target_id, event_operation);
END $$;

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
    NEW.youtube_key, NEW.youtube_url, NEW.telegram_key, NEW.telegram_url, NEW.x_key, NEW.x_url,
    NEW.linkedin_url, NEW.other_socials, NEW.updated_at
  ) IS DISTINCT FROM ROW(
    OLD.business_name, OLD.name_key, OLD.website_url, OLD.domain_key, OLD.categories,
    OLD.qualification_status, OLD.status, OLD.archived_at, OLD.instagram_key, OLD.instagram_url,
    OLD.youtube_key, OLD.youtube_url, OLD.telegram_key, OLD.telegram_url, OLD.x_key, OLD.x_url,
    OLD.linkedin_url, OLD.other_socials, OLD.updated_at
  ) THEN
    PERFORM growth_record_identity_change(NEW.id, 'upsert');
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION growth_capture_identity_child_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM growth_record_identity_change(NEW.prospect_id, 'upsert'); RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM growth_record_identity_change(OLD.prospect_id, 'upsert'); RETURN OLD;
  END IF;
  IF ROW(NEW.prospect_id, to_jsonb(NEW) - 'created_at') IS DISTINCT FROM
     ROW(OLD.prospect_id, to_jsonb(OLD) - 'created_at') THEN
    PERFORM growth_record_identity_change(OLD.prospect_id, 'upsert');
    IF NEW.prospect_id IS DISTINCT FROM OLD.prospect_id THEN
      PERFORM growth_record_identity_change(NEW.prospect_id, 'upsert');
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION growth_capture_duplicate_link_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.restored_at IS NULL THEN
      PERFORM growth_record_identity_change(NEW.prospect_id, 'upsert');
      PERFORM growth_record_identity_change(NEW.canonical_prospect_id, 'upsert');
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.restored_at IS NULL THEN
      PERFORM growth_record_identity_change(OLD.prospect_id, 'upsert');
      PERFORM growth_record_identity_change(OLD.canonical_prospect_id, 'upsert');
    END IF;
    RETURN OLD;
  END IF;
  IF ROW(NEW.prospect_id, NEW.canonical_prospect_id, NEW.restored_at) IS DISTINCT FROM
     ROW(OLD.prospect_id, OLD.canonical_prospect_id, OLD.restored_at) THEN
    PERFORM growth_record_identity_change(OLD.prospect_id, 'upsert');
    PERFORM growth_record_identity_change(OLD.canonical_prospect_id, 'upsert');
    PERFORM growth_record_identity_change(NEW.prospect_id, 'upsert');
    PERFORM growth_record_identity_change(NEW.canonical_prospect_id, 'upsert');
  END IF;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.prospects'::regclass AND tgname='growth_prospect_identity_change_log') THEN
    CREATE TRIGGER growth_prospect_identity_change_log AFTER INSERT OR UPDATE OR DELETE ON prospects
      FOR EACH ROW EXECUTE FUNCTION growth_capture_prospect_identity_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.prospect_aliases'::regclass AND tgname='growth_alias_identity_change_log') THEN
    CREATE TRIGGER growth_alias_identity_change_log AFTER INSERT OR UPDATE OR DELETE ON prospect_aliases
      FOR EACH ROW EXECUTE FUNCTION growth_capture_identity_child_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.prospect_emails'::regclass AND tgname='growth_email_identity_change_log') THEN
    CREATE TRIGGER growth_email_identity_change_log AFTER INSERT OR UPDATE OR DELETE ON prospect_emails
      FOR EACH ROW EXECUTE FUNCTION growth_capture_identity_child_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.prospect_duplicate_links'::regclass AND tgname='growth_duplicate_identity_change_log') THEN
    CREATE TRIGGER growth_duplicate_identity_change_log AFTER INSERT OR UPDATE OR DELETE ON prospect_duplicate_links
      FOR EACH ROW EXECUTE FUNCTION growth_capture_duplicate_link_change();
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.growth_record_identity_change(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.growth_capture_prospect_identity_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.growth_capture_identity_child_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.growth_capture_duplicate_link_change() FROM PUBLIC;
