-- Bind issued researcher keys to the identity authorized by the Paperclip host.
CREATE TABLE IF NOT EXISTS nom9_research_enrollments (
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  api_key_id uuid UNIQUE REFERENCES api_keys(id),
  encrypted_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, agent_id),
  CHECK (encrypted_key IS NULL OR api_key_id IS NOT NULL)
);
