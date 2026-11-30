-- One scheduler invocation can execute campaigns in parallel sequence or one after another.
-- Keep the run as a single invocation while linking it to every campaign it touched.
CREATE TABLE IF NOT EXISTS campaign_execution_run_campaigns (
  run_id uuid NOT NULL REFERENCES campaign_execution_runs(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, campaign_id)
);
CREATE INDEX IF NOT EXISTS campaign_execution_run_campaigns_campaign_idx
  ON campaign_execution_run_campaigns(campaign_id, run_id);
