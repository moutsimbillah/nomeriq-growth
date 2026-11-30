-- 042_campaign_runner_tick.sql
-- Persist only the latest application request to GET /api/cron/sends. This is not a process
-- heartbeat or proof that a scheduler/timer is installed or meeting any cadence. The single row is
-- conditionally finalized by run_id so an older overlapping request cannot overwrite a newer one.
-- Campaign-level decisions remain in campaign_run_journal; recipient delivery remains in its
-- existing campaign_items/outbound_sends/messages records. Additive and safe to re-run.

CREATE TABLE IF NOT EXISTS campaign_runner_tick (
  worker_key text PRIMARY KEY CHECK (worker_key = 'cron_sends'),
  run_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('running', 'succeeded', 'partial', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  queue_due integer NOT NULL DEFAULT 0 CHECK (queue_due >= 0),
  queue_sent integer NOT NULL DEFAULT 0 CHECK (queue_sent >= 0),
  queue_blocked integer NOT NULL DEFAULT 0 CHECK (queue_blocked >= 0),
  queue_deferred integer NOT NULL DEFAULT 0 CHECK (queue_deferred >= 0),
  campaigns_ran integer NOT NULL DEFAULT 0 CHECK (campaigns_ran >= 0),
  campaigns_failed integer NOT NULL DEFAULT 0 CHECK (campaigns_failed >= 0),
  campaigns_auto_started integer NOT NULL DEFAULT 0 CHECK (campaigns_auto_started >= 0),
  campaigns_held_overdue integer NOT NULL DEFAULT 0 CHECK (campaigns_held_overdue >= 0),
  campaign_items_sent integer NOT NULL DEFAULT 0 CHECK (campaign_items_sent >= 0),
  campaign_items_failed integer NOT NULL DEFAULT 0 CHECK (campaign_items_failed >= 0),
  campaign_items_skipped integer NOT NULL DEFAULT 0 CHECK (campaign_items_skipped >= 0),
  error_summary text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (outcome = 'running' AND finished_at IS NULL) OR
    (outcome <> 'running' AND finished_at IS NOT NULL)
  )
);
