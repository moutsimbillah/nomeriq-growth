-- Pin identity-guard helper resolution and refresh linked duplicate labels when a canonical name changes.
-- Append-only and replay-safe: replace trigger/function definitions without changing prior migrations.

CREATE OR REPLACE FUNCTION public.growth_guard_prospect_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND
    ROW(NEW.name_key,NEW.domain_key,NEW.website_url,NEW.instagram_key,NEW.youtube_key,NEW.x_key,NEW.telegram_key)
    IS NOT DISTINCT FROM ROW(OLD.name_key,OLD.domain_key,OLD.website_url,OLD.instagram_key,OLD.youtube_key,OLD.x_key,OLD.telegram_key)
    THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM public.growth_find_identity_matches(
    ARRAY[NEW.domain_key, public.growth_identity_domain(NEW.website_url)], ARRAY[]::text[], ARRAY[NEW.name_key],
    ARRAY[NEW.instagram_key],ARRAY[NEW.youtube_key],ARRAY[NEW.x_key],ARRAY[NEW.telegram_key],
    CASE WHEN public.growth_identity_domain(NEW.website_url) IS NULL THEN ARRAY[lower(regexp_replace(regexp_replace(split_part(NEW.website_url,'?',1),'^https?://(www\\.)?','','i'),'/$',''))] ELSE ARRAY[]::text[] END,
    NEW.id
  ) m WHERE m.prospect_id<>NEW.id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded business identity already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.growth_guard_prospect_email() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.prospect_id,NEW.normalized_email) IS NOT DISTINCT FROM ROW(OLD.prospect_id,OLD.normalized_email) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM public.growth_find_identity_matches(
    ARRAY[]::text[],ARRAY[NEW.normalized_email],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],
    NEW.prospect_id
  ) m WHERE m.prospect_id<>NEW.prospect_id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded contact identity already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.growth_guard_prospect_alias() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.prospect_id,NEW.alias_key) IS NOT DISTINCT FROM ROW(OLD.prospect_id,OLD.alias_key) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM public.growth_find_identity_matches(
    ARRAY[]::text[],ARRAY[]::text[],ARRAY[NEW.alias_key],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],
    NEW.prospect_id
  ) m WHERE m.prospect_id<>NEW.prospect_id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded business alias already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.growth_guard_prospect_audience() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.prospect_id,NEW.platform,NEW.account_key) IS NOT DISTINCT FROM ROW(OLD.prospect_id,OLD.platform,OLD.account_key) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM public.growth_find_identity_matches(
    ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],
    CASE WHEN NEW.platform='instagram' THEN ARRAY[NEW.account_key] ELSE ARRAY[]::text[] END,
    CASE WHEN NEW.platform='youtube' THEN ARRAY[NEW.account_key] ELSE ARRAY[]::text[] END,
    ARRAY[]::text[],CASE WHEN NEW.platform='telegram' THEN ARRAY[NEW.account_key] ELSE ARRAY[]::text[] END,ARRAY[]::text[],
    NEW.prospect_id
  ) m WHERE m.prospect_id<>NEW.prospect_id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded social identity already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.growth_capture_prospect_identity_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE dependent_prospect_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.growth_record_identity_change(OLD.id, 'delete');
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
    PERFORM public.growth_record_identity_change(NEW.id, 'upsert');
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.business_name IS DISTINCT FROM OLD.business_name THEN
    FOR dependent_prospect_id IN
      SELECT DISTINCT l.prospect_id
      FROM public.prospect_duplicate_links AS l
      WHERE l.canonical_prospect_id = NEW.id AND l.restored_at IS NULL
    LOOP
      PERFORM public.growth_record_identity_change(dependent_prospect_id, 'upsert');
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
