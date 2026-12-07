-- 055: shared, privacy-preserving DCR rate-limit state.
-- Stores only a domain-separated HMAC of the verified proxy-provided client IP; expired windows are pruned by the limiter.
-- Additive and safe to re-run.
--
-- The attempt_count ceiling below must stay equal to OAUTH_REGISTRATIONS_PER_HOUR in
-- src/lib/auth/request.ts. The limiter's upsert stops incrementing at that constant, so the
-- CHECK only ever fires if the two drift apart; tests/oauth-registration-limits.test.ts pins
-- the pair together so that drift fails the suite instead of surfacing as a 500.

CREATE TABLE IF NOT EXISTS oauth_registration_rate_limits (
  address_key text PRIMARY KEY CHECK (length(address_key) = 64),
  window_started_at timestamptz NOT NULL,
  attempt_count integer NOT NULL CHECK (attempt_count BETWEEN 1 AND 10)
);

CREATE INDEX IF NOT EXISTS oauth_registration_rate_limits_window_idx
  ON oauth_registration_rate_limits (window_started_at);
