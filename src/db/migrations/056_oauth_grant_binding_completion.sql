-- 056: complete the OAuth grant binding introduced by 052.
--
-- Why this is a separate migration: 052 creates the oauth_grants table and backfills the tokens
-- that existed at that moment, but it deliberately does NOT enforce NOT NULL. The revision that
-- keeps serving between `npm run db:migrate` and the restart that follows it writes
-- oauth_tokens/oauth_refresh_tokens without grant_id. Enforcing NOT NULL in 052 would therefore
-- break every token exchange and refresh for the length of that window.
--
-- This migration runs after the new revision is on disk, so it must:
--   1. admit a grant for any NULL-grant_id row (including rows the old revision wrote while it
--      was still serving), and
--   2. only then require every token row to belong to a grant.
--
-- Additive and safe to re-run. It creates grants only for rows that have no grant; it never
-- rewrites an existing grant, scope list or timestamps.
--
-- A legacy grant's scope list is the UNION of the scopes of the unbound tokens that shared a
-- (client, user) pair, because the pre-grant schema recorded no per-connection approval. Individual
-- tokens keep their own scope list and refresh can never exceed it, so this is a label on the grant
-- rather than a widened permission; it does mean a legacy grant row can name a superset of what one
-- approval granted, so treat legacy grant scopes as historical rather than as consent evidence.

-- 1. A legacy grant for any (client, user) pair that still has a token without one. Users that no
--    longer exist are skipped rather than allowed to break the foreign key.
WITH token_sources AS (
  SELECT client_id, user_id, scopes, created_at FROM oauth_tokens WHERE grant_id IS NULL
  UNION ALL
  SELECT client_id, user_id, scopes, created_at FROM oauth_refresh_tokens WHERE grant_id IS NULL
), grouped AS (
  SELECT source.client_id,
         source.user_id,
         COALESCE(
           jsonb_agg(DISTINCT scope_item.value ORDER BY scope_item.value)
             FILTER (WHERE scope_item.value IS NOT NULL),
           '[]'::jsonb
         ) AS scopes,
         min(source.created_at) AS created_at
    FROM token_sources AS source
    JOIN users AS owner ON owner.id = source.user_id
    LEFT JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(source.scopes) = 'array' THEN source.scopes ELSE '[]'::jsonb END
    ) AS scope_item(value) ON true
   GROUP BY source.client_id, source.user_id
)
INSERT INTO oauth_grants (id, client_id, user_id, scopes, created_at)
SELECT 'legacy:' || grouped.client_id || ':' || grouped.user_id::text,
       grouped.client_id, grouped.user_id, grouped.scopes, grouped.created_at
  FROM grouped
 WHERE NOT EXISTS (
   SELECT 1 FROM oauth_grants AS existing
    WHERE existing.client_id = grouped.client_id AND existing.user_id = grouped.user_id
 )
ON CONFLICT (id) DO NOTHING;

-- 2. Bind every remaining NULL row to its grant. The explicit EXISTS keeps this a no-op when the
--    row's owner has since been deleted, so the constraint below can only fail for a genuine
--    data anomaly rather than an ordinary deletion.
UPDATE oauth_tokens AS token
   SET grant_id = 'legacy:' || token.client_id || ':' || token.user_id::text
 WHERE token.grant_id IS NULL
   AND EXISTS (
     SELECT 1 FROM oauth_grants AS grant_row
      WHERE grant_row.id = 'legacy:' || token.client_id || ':' || token.user_id::text
   );

UPDATE oauth_refresh_tokens AS token
   SET grant_id = 'legacy:' || token.client_id || ':' || token.user_id::text
 WHERE token.grant_id IS NULL
   AND EXISTS (
     SELECT 1 FROM oauth_grants AS grant_row
      WHERE grant_row.id = 'legacy:' || token.client_id || ':' || token.user_id::text
   );

-- 3. Now that every row that can be bound is bound, require it. A failure here means real token
--    rows reference a client/user pair whose owner no longer exists; investigate before forcing.
ALTER TABLE oauth_tokens ALTER COLUMN grant_id SET NOT NULL;
ALTER TABLE oauth_refresh_tokens ALTER COLUMN grant_id SET NOT NULL;
