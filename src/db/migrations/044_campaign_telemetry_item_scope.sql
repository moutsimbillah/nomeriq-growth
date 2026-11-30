-- Prevent a telemetry row from attributing one campaign's item to another campaign.
-- The composite key is needed because campaign_items.id alone does not prove campaign ownership.
CREATE UNIQUE INDEX IF NOT EXISTS campaign_items_campaign_id_id_uq
  ON campaign_items(campaign_id, id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'campaign_execution_events_campaign_item_fk'
       AND conrelid = 'campaign_execution_events'::regclass
  ) THEN
    ALTER TABLE campaign_execution_events
      ADD CONSTRAINT campaign_execution_events_campaign_item_fk
      FOREIGN KEY (campaign_id, item_id)
      REFERENCES campaign_items(campaign_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'campaign_send_attempts_campaign_item_fk'
       AND conrelid = 'campaign_send_attempts'::regclass
  ) THEN
    ALTER TABLE campaign_send_attempts
      ADD CONSTRAINT campaign_send_attempts_campaign_item_fk
      FOREIGN KEY (campaign_id, item_id)
      REFERENCES campaign_items(campaign_id, id);
  END IF;
END $$;
