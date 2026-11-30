-- Durable append-only execution telemetry. No message content or provider headers are stored.
CREATE TABLE IF NOT EXISTS campaign_execution_runs (
 id uuid PRIMARY KEY, campaign_id uuid REFERENCES campaigns(id) ON DELETE CASCADE,
 source text NOT NULL CHECK (source IN ('cron_route','founder_step')),
 status text NOT NULL CHECK (status IN ('running','succeeded','partial','failed','interrupted')),
 started_at timestamptz NOT NULL DEFAULT now(), last_heartbeat_at timestamptz,
 lease_expires_at timestamptz, finished_at timestamptz,
 item_count integer NOT NULL DEFAULT 0 CHECK(item_count>=0), accepted_count integer NOT NULL DEFAULT 0 CHECK(accepted_count>=0),
 failed_count integer NOT NULL DEFAULT 0 CHECK(failed_count>=0), skipped_count integer NOT NULL DEFAULT 0 CHECK(skipped_count>=0),
 summary jsonb NOT NULL DEFAULT '{}'::jsonb, error_code text, error_summary text,
 CHECK ((status='running' AND finished_at IS NULL) OR (status<>'running' AND finished_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS campaign_execution_runs_campaign_idx ON campaign_execution_runs(campaign_id,started_at DESC);
CREATE INDEX IF NOT EXISTS campaign_execution_runs_lease_idx ON campaign_execution_runs(status,lease_expires_at) WHERE status='running';
CREATE TABLE IF NOT EXISTS campaign_execution_state (
 campaign_id uuid PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'idle' CHECK(status IN ('idle','running','waiting','succeeded','partial','failed','interrupted','paused')),
 current_run_id uuid REFERENCES campaign_execution_runs(id) ON DELETE SET NULL,
 current_item_id uuid REFERENCES campaign_items(id) ON DELETE SET NULL,
 current_stage text, current_action text, waiting_reason_code text, waiting_reason text,
 next_action text, next_expected_at timestamptz, last_activity_at timestamptz,
 last_successful_at timestamptz, heartbeat_at timestamptz, lease_expires_at timestamptz,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS campaign_execution_events (
 id uuid PRIMARY KEY, campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
 run_id uuid REFERENCES campaign_execution_runs(id) ON DELETE SET NULL,
 item_id uuid REFERENCES campaign_items(id) ON DELETE SET NULL,
 draft_id uuid REFERENCES drafts(id) ON DELETE SET NULL,
 attempt_id uuid, event_type text NOT NULL CHECK(length(event_type)<=80), stage text, action text,
 reason_code text, reason text, next_action text, next_expected_at timestamptz,
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb, occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaign_execution_events_page_idx ON campaign_execution_events(campaign_id,occurred_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS campaign_execution_events_run_idx ON campaign_execution_events(run_id,occurred_at DESC);
CREATE TABLE IF NOT EXISTS campaign_send_attempts (
 id uuid PRIMARY KEY, campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
 run_id uuid REFERENCES campaign_execution_runs(id) ON DELETE SET NULL,
 item_id uuid NOT NULL REFERENCES campaign_items(id) ON DELETE CASCADE,
 draft_id uuid NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
 attempt_number integer NOT NULL CHECK(attempt_number>0), status text NOT NULL CHECK(status IN ('running','accepted','sandbox','uncertain','failed','blocked')),
 started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 sender_email text, sender_name text, recipient_email text NOT NULL, message_id text,
 smtp_response text, error_code text, error_summary text, retry_reason text,
 UNIQUE(item_id,attempt_number)
);
CREATE INDEX IF NOT EXISTS campaign_send_attempts_page_idx ON campaign_send_attempts(campaign_id,started_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS campaign_send_attempts_item_idx ON campaign_send_attempts(item_id,attempt_number DESC);
