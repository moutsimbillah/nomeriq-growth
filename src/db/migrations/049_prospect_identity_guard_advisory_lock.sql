-- Preserve global prospect-identity validation without upgrading a DML table lock.
-- UPDATE/INSERT already holds RowExclusiveLock on its target relation before row triggers run;
-- upgrading that lock to SHARE ROW EXCLUSIVE in concurrent transactions can deadlock. This
-- dedicated transaction advisory lock serializes all four identity surfaces while retaining
-- the existing cross-table conflict checks.

CREATE OR REPLACE FUNCTION growth_guard_prospect_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND
    ROW(NEW.name_key,NEW.domain_key,NEW.website_url,NEW.instagram_key,NEW.youtube_key,NEW.x_key,NEW.telegram_key)
    IS NOT DISTINCT FROM ROW(OLD.name_key,OLD.domain_key,OLD.website_url,OLD.instagram_key,OLD.youtube_key,OLD.x_key,OLD.telegram_key)
    THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM growth_find_identity_matches(
    ARRAY[NEW.domain_key, growth_identity_domain(NEW.website_url)], ARRAY[]::text[], ARRAY[NEW.name_key],
    ARRAY[NEW.instagram_key],ARRAY[NEW.youtube_key],ARRAY[NEW.x_key],ARRAY[NEW.telegram_key],
    CASE WHEN growth_identity_domain(NEW.website_url) IS NULL THEN ARRAY[lower(regexp_replace(regexp_replace(split_part(NEW.website_url,'?',1),'^https?://(www\.)?','','i'),'/$',''))] ELSE ARRAY[]::text[] END,
    NEW.id
  ) m WHERE m.prospect_id<>NEW.id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded business identity already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION growth_guard_prospect_email() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.prospect_id,NEW.normalized_email) IS NOT DISTINCT FROM ROW(OLD.prospect_id,OLD.normalized_email) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM growth_find_identity_matches(
    ARRAY[]::text[],ARRAY[NEW.normalized_email],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],
    NEW.prospect_id
  ) m WHERE m.prospect_id<>NEW.prospect_id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded contact identity already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION growth_guard_prospect_alias() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.prospect_id,NEW.alias_key) IS NOT DISTINCT FROM ROW(OLD.prospect_id,OLD.alias_key) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM growth_find_identity_matches(
    ARRAY[]::text[],ARRAY[]::text[],ARRAY[NEW.alias_key],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],
    NEW.prospect_id
  ) m WHERE m.prospect_id<>NEW.prospect_id LIMIT 1;
  IF conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'A recorded business alias already exists; review the existing lead.' USING ERRCODE='23505', CONSTRAINT='growth_identity_conflict';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION growth_guard_prospect_audience() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE conflict_id uuid;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.prospect_id,NEW.platform,NEW.account_key) IS NOT DISTINCT FROM ROW(OLD.prospect_id,OLD.platform,OLD.account_key) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1970241711, 49049);
  SELECT m.prospect_id INTO conflict_id FROM growth_find_identity_matches(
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
