UPDATE ai_agent_config SET settings = settings - 'estimate_min_margin_pct';
DELETE FROM ai_tools WHERE name = 'estimate_from_photo';
-- Photo-estimate quotes reference the package (ON DELETE RESTRICT): keep it if any exist.
DELETE FROM packages p WHERE p.key = 'photo_estimate' AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.package_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.package_id = p.id);
ALTER TABLE media DROP COLUMN data;
DROP TABLE cost_rates;
DROP TABLE cost_records;
