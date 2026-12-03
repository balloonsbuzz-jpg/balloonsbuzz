-- 023 Cost book: the studio's notebook pages (photo + handwritten costing per decoration),
-- read by the AI, and a rate card per item derived from them. The bot uses it to price a photo a
-- customer sends (estimate_from_photo). Costs are internal: they never reach the customer.

CREATE TABLE cost_records (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ref             text NOT NULL,                       -- e.g. D038 (document / notebook page)
  title           text,
  event_date      date,
  items           jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{name, kind, qty, store_total, customer_total}]
  store_total     numeric(12,2),                       -- what it cost the studio
  customer_total  numeric(12,2),                       -- what the customer was quoted
  final_min       numeric(12,2),                       -- what it finally sold for
  final_max       numeric(12,2),
  features        jsonb NOT NULL DEFAULT '{}'::jsonb,  -- what the AI sees in the photo: {counts:{kind:n}, theme, description}
  photo           bytea,
  photo_mime      text,
  sheet           bytea,
  sheet_mime      text,
  status          text NOT NULL DEFAULT 'ai_read',     -- ai_read | checked | excluded
  read_error      text,
  notes           text,
  checked_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  checked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_cost_records_ref UNIQUE (tenant_id, ref),
  CONSTRAINT cost_records_status_check CHECK (status = ANY (ARRAY['ai_read','checked','excluded'])),
  CONSTRAINT cost_records_items_check CHECK (jsonb_typeof(items) = 'array'),
  CONSTRAINT cost_records_amounts_check CHECK (
    (store_total IS NULL OR store_total >= 0) AND (customer_total IS NULL OR customer_total >= 0)
    AND (final_min IS NULL OR final_min >= 0) AND (final_max IS NULL OR final_max >= 0))
);
CREATE INDEX idx_cost_records_tenant ON cost_records (tenant_id, status);
CREATE INDEX idx_cost_records_checked_by ON cost_records (checked_by);
CREATE TRIGGER trg_cost_records_updated_at BEFORE UPDATE ON cost_records
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Per item: typical cost and customer price (per piece, or per job for transport/labour).
CREATE TABLE cost_rates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            text NOT NULL,
  store_unit      numeric(12,2),
  customer_unit   numeric(12,2),
  samples         integer NOT NULL DEFAULT 0,
  is_manual       boolean NOT NULL DEFAULT false,      -- set by hand: not overwritten by recalculation
  updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_cost_rates_kind UNIQUE (tenant_id, kind),
  CONSTRAINT cost_rates_kind_check CHECK (kind ~ '^[a-z_]{2,40}$'),
  CONSTRAINT cost_rates_amounts_check CHECK ((store_unit IS NULL OR store_unit >= 0) AND (customer_unit IS NULL OR customer_unit >= 0))
);
CREATE INDEX idx_cost_rates_updated_by ON cost_rates (updated_by);
CREATE TRIGGER trg_cost_rates_updated_at BEFORE UPDATE ON cost_rates
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Internal costs: closed to the Supabase Data API like every table (the API uses its own role).
ALTER TABLE cost_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_rates ENABLE ROW LEVEL SECURITY;

-- Photos uploaded in the test chat (real WhatsApp photos stay with Meta until opened).
ALTER TABLE media ADD COLUMN data bytea;

-- Quotes need a design category: photo estimates get their own (not shown as a design category).
INSERT INTO packages (tenant_id, key, name, kind, description, sort_order, is_active)
SELECT t.id, 'photo_estimate', 'Custom design (from customer photo)', 'package',
       'Priced from the cost book when a customer sends a reference photo.', 999, false
FROM tenants t
WHERE EXISTS (SELECT 1 FROM packages p WHERE p.tenant_id = t.id)
ON CONFLICT DO NOTHING;

INSERT INTO ai_tools (tenant_id, name, display_name, description, default_description, parameters, config, is_required, sort_order)
SELECT t.id, 'estimate_from_photo', 'Estimate from customer photo', x.descr, x.descr, '{"type":"object","properties":{}}'::jsonb, '{}'::jsonb, false, 25
FROM tenants t CROSS JOIN (VALUES (
  'Look at the latest photo the customer sent (a decoration they like) and estimate its price from our cost book. Use it when a customer sends a photo and asks how much it costs, or wants something like it. Returns an approximate price range and what was seen in the photo: say the range as "approx." and that the team confirms the final amount.'
)) AS x(descr)
WHERE EXISTS (SELECT 1 FROM ai_tools a WHERE a.tenant_id = t.id)
ON CONFLICT (tenant_id, name) DO NOTHING;

-- The lowest price for a photo estimate: cost + this margin (existing setting wins).
UPDATE ai_agent_config SET settings = '{"estimate_min_margin_pct": 25}'::jsonb || settings;
