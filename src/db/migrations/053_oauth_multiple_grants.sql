-- 053: preserve simultaneous connections for the same client and user.
-- Each completed consent is its own revocable grant; older grants are not
-- invalidated implicitly when the user authorizes another connection.
-- Like 052, this leaves grant_id nullable; migration 056 enforces NOT NULL once the
-- revision that writes grant_id is actually serving.

DROP INDEX IF EXISTS oauth_grants_one_active_idx;
