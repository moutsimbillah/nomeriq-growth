-- 052: explicit OAuth grants and revocation state.
-- Additive and safe to re-run. Existing token pairs become legacy grants before
-- the token rows are made grant-bound; no raw token material is stored here.

ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS grant_id text;
ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS grant_id text;

CREATE TABLE IF NOT EXISTS oauth_grants (
  id text PRIMARY KEY,
  client_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

WITH token_sources AS (
  SELECT client_id, user_id, scopes, created_at FROM oauth_tokens
  UNION ALL
  SELECT client_id, user_id, scopes, created_at FROM oauth_refresh_tokens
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

-- 052 deliberately leaves grant_id NULLABLE. The revision that is still serving between
-- `npm run db:migrate` and the restart that follows it writes oauth_tokens and
-- oauth_refresh_tokens WITHOUT grant_id, so enforcing NOT NULL here would break every token
-- exchange and refresh for the length of that window. Migration 056 repairs any row the old
-- revision created in the window and only then adds the NOT NULL constraints.

CREATE INDEX IF NOT EXISTS oauth_grants_client_idx ON oauth_grants (client_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_grants_one_active_idx
  ON oauth_grants (client_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS oauth_tokens_grant_idx ON oauth_tokens (grant_id, revoked_at);
CREATE INDEX IF NOT EXISTS oauth_refresh_tokens_grant_idx
  ON oauth_refresh_tokens (grant_id, revoked_at);
