-- API keys: other systems (website, CRM, scripts) send WhatsApp templates and messages through
-- /api/v1 with "Authorization: Bearer <key>". Only a SHA-256 hash of each key is stored; the key
-- itself is shown once when it is created.
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  key_prefix    text NOT NULL,                 -- start of the key, to tell keys apart in the list
  key_hash      text NOT NULL,                 -- sha256 hex of the whole key
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_keys_name_check CHECK (char_length(name) BETWEEN 1 AND 60),
  CONSTRAINT api_keys_hash_check CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT uq_api_keys_hash UNIQUE (key_hash)
);
CREATE INDEX idx_api_keys_tenant_id ON api_keys (tenant_id);
CREATE INDEX idx_api_keys_created_by ON api_keys (created_by);
CREATE INDEX idx_api_keys_revoked_by ON api_keys (revoked_by);
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;

-- Customers first messaged through the API
ALTER TABLE contacts DROP CONSTRAINT contacts_source_check;
ALTER TABLE contacts ADD CONSTRAINT contacts_source_check
  CHECK (source = ANY (ARRAY['whatsapp','manual','import','website','ad','sandbox','api']));
