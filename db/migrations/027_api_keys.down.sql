UPDATE contacts SET source = 'manual' WHERE source = 'api';
ALTER TABLE contacts DROP CONSTRAINT contacts_source_check;
ALTER TABLE contacts ADD CONSTRAINT contacts_source_check
  CHECK (source = ANY (ARRAY['whatsapp','manual','import','website','ad','sandbox']));

DROP TABLE IF EXISTS api_keys;
