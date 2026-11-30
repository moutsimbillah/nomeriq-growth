-- Durable per-campaign runner leases serialize invocations across processes.
CREATE TABLE IF NOT EXISTS campaign_execution_claims (
  campaign_id uuid PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES campaign_execution_runs(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS campaign_execution_claims_lease_idx
  ON campaign_execution_claims(lease_expires_at);
