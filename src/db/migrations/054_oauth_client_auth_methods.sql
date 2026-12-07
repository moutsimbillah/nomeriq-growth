-- 054: persist the OAuth client authentication method.
-- Existing DCR clients were registered as client_secret_post; new public clients use none.
-- Additive and safe to re-run.

ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS token_endpoint_auth_method text NOT NULL DEFAULT 'client_secret_post';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'oauth_clients_auth_method_check'
       AND conrelid = 'oauth_clients'::regclass
  ) THEN
    ALTER TABLE oauth_clients
      ADD CONSTRAINT oauth_clients_auth_method_check
      CHECK (token_endpoint_auth_method IN ('client_secret_post', 'none'));
  END IF;
END $$;
