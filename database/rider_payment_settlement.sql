-- ZZOON Rider Payment & Settlement Management (PostgreSQL Schema)
-- Run as table/schema owner (e.g., postgres) on both local and live `shopping` databases.
-- Money is stored in integer paise (BIGINT), distances in integer metres, time in integer seconds, timestamps in UTC.

CREATE SCHEMA IF NOT EXISTS dbo;

-- 1. Effective-dated Rate Configuration
CREATE TABLE IF NOT EXISTS dbo.rider_payment_config (
  id BIGSERIAL PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  scope_type VARCHAR(30) NOT NULL DEFAULT 'global', -- global | town | franchise | rider_category
  scope_id VARCHAR(80) NOT NULL DEFAULT 'default',
  payer_type VARCHAR(30) NOT NULL DEFAULT 'zzoon', -- zzoon | town_franchise | seller | ondemand_franchise | third_party
  payer_id BIGINT NOT NULL DEFAULT 0,
  delivery_type VARCHAR(30) NOT NULL DEFAULT 'normal', -- quick | normal | on_demand
  rider_category VARCHAR(40) NOT NULL DEFAULT 'company_managed', -- company_managed | town_franchise | seller_managed | ondemand_franchise | third_party
  currency VARCHAR(8) NOT NULL DEFAULT 'INR',

  base_pay_paise BIGINT NOT NULL DEFAULT 2500,          -- ₹25
  base_distance_m INTEGER NOT NULL DEFAULT 2000,        -- 2 km
  extra_km_rate_paise BIGINT NOT NULL DEFAULT 700,      -- ₹7/km
  pickup_free_distance_m INTEGER NOT NULL DEFAULT 2000, -- 2 km free
  pickup_km_rate_paise BIGINT NOT NULL DEFAULT 500,     -- ₹5/km beyond 2 km
  max_pickup_distance_m INTEGER NOT NULL DEFAULT 15000, -- configurable cap

  free_waiting_sec INTEGER NOT NULL DEFAULT 600,        -- 10 min
  waiting_rate_per_min_paise BIGINT NOT NULL DEFAULT 100, -- ₹1/min
  max_waiting_pay_paise BIGINT NOT NULL DEFAULT 3000,   -- ₹30 cap

  extra_stop_rate_paise BIGINT NOT NULL DEFAULT 1500,   -- ₹15 per additional stop
  return_km_rate_paise BIGINT NOT NULL DEFAULT 500,     -- ₹5/km
  cancellation_arrived_paise BIGINT NOT NULL DEFAULT 1500, -- ₹15 + eligible waiting

  min_withdrawal_paise BIGINT NOT NULL DEFAULT 10000,   -- ₹100
  max_open_cod_paise BIGINT NOT NULL DEFAULT 500000,    -- ₹5,000 COD threshold
  settlement_frequency VARCHAR(20) NOT NULL DEFAULT 'daily', -- daily | weekly

  effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  effective_to TIMESTAMPTZ,
  approval_status VARCHAR(24) NOT NULL DEFAULT 'Draft', -- Draft | Approved | Active | Retired
  created_by VARCHAR(80) NOT NULL DEFAULT 'system',
  approved_by VARCHAR(80) NOT NULL DEFAULT '',
  approved_at TIMESTAMPTZ,
  reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rider_payment_config_lookup
  ON dbo.rider_payment_config (delivery_type, approval_status, effective_from DESC);

-- 2. Incentive Schemes
CREATE TABLE IF NOT EXISTS dbo.rider_incentive_schemes (
  id BIGSERIAL PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  name VARCHAR(120) NOT NULL,
  scheme_type VARCHAR(30) NOT NULL, -- daily_slab | weekly_target | peak | rain | night | long_distance | festival
  scope_type VARCHAR(30) NOT NULL DEFAULT 'global',
  scope_id VARCHAR(80) NOT NULL DEFAULT 'default',
  delivery_type VARCHAR(30) NOT NULL DEFAULT 'all',
  rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  max_cap_paise BIGINT NOT NULL DEFAULT 0,
  stackable BOOLEAN NOT NULL DEFAULT TRUE,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  effective_to TIMESTAMPTZ,
  approval_status VARCHAR(24) NOT NULL DEFAULT 'Draft',
  created_by VARCHAR(80) NOT NULL DEFAULT 'system',
  approved_by VARCHAR(80) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Incentive Achievements (Unique award key prevents double awards)
CREATE TABLE IF NOT EXISTS dbo.rider_incentive_achievements (
  id BIGSERIAL PRIMARY KEY,
  rider_id INTEGER NOT NULL,
  scheme_id BIGINT NOT NULL REFERENCES dbo.rider_incentive_schemes(id),
  scheme_version INTEGER NOT NULL DEFAULT 1,
  period_key VARCHAR(40) NOT NULL,
  eligible_count INTEGER NOT NULL DEFAULT 0,
  awarded_paise BIGINT NOT NULL DEFAULT 0,
  unique_award_key VARCHAR(120) NOT NULL UNIQUE,
  status VARCHAR(24) NOT NULL DEFAULT 'AVAILABLE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Per-Assignment Earnings Snapshot & Breakdown
CREATE TABLE IF NOT EXISTS dbo.rider_order_earnings (
  id BIGSERIAL PRIMARY KEY,
  assignment_id BIGINT NOT NULL,
  order_id BIGINT NOT NULL DEFAULT 0,
  order_number VARCHAR(80) NOT NULL DEFAULT '',
  rider_id INTEGER NOT NULL,
  payer_type VARCHAR(30) NOT NULL DEFAULT 'zzoon',
  payer_id BIGINT NOT NULL DEFAULT 0,
  delivery_type VARCHAR(30) NOT NULL DEFAULT 'normal',
  config_id BIGINT REFERENCES dbo.rider_payment_config(id),
  config_version INTEGER NOT NULL DEFAULT 1,
  quote_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,

  pickup_distance_m INTEGER NOT NULL DEFAULT 0,
  delivery_distance_m INTEGER NOT NULL DEFAULT 0,
  return_distance_m INTEGER NOT NULL DEFAULT 0,
  waiting_seconds INTEGER NOT NULL DEFAULT 0,
  stops_count INTEGER NOT NULL DEFAULT 1,

  base_paise BIGINT NOT NULL DEFAULT 0,
  extra_delivery_paise BIGINT NOT NULL DEFAULT 0,
  pickup_travel_paise BIGINT NOT NULL DEFAULT 0,
  waiting_paise BIGINT NOT NULL DEFAULT 0,
  extra_stops_paise BIGINT NOT NULL DEFAULT 0,
  incentive_paise BIGINT NOT NULL DEFAULT 0,
  return_paise BIGINT NOT NULL DEFAULT 0,
  tip_paise BIGINT NOT NULL DEFAULT 0,
  adjustment_paise BIGINT NOT NULL DEFAULT 0,
  final_paise BIGINT NOT NULL DEFAULT 0,

  assignment_state VARCHAR(32) NOT NULL DEFAULT 'OFFERED',
  earnings_status VARCHAR(24) NOT NULL DEFAULT 'ESTIMATED', -- ESTIMATED | CALCULATED | VERIFIED | AVAILABLE | HELD
  calculation_id VARCHAR(80) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (assignment_id)
);

CREATE INDEX IF NOT EXISTS idx_rider_order_earnings_rider
  ON dbo.rider_order_earnings (rider_id, created_at DESC);

-- 5. Immutable Append-Only Rider Earnings Ledger
CREATE TABLE IF NOT EXISTS dbo.rider_earnings_ledger (
  id BIGSERIAL PRIMARY KEY,
  rider_id INTEGER NOT NULL,
  payer_type VARCHAR(30) NOT NULL DEFAULT 'zzoon',
  payer_id BIGINT NOT NULL DEFAULT 0,
  currency VARCHAR(8) NOT NULL DEFAULT 'INR',
  source_event_id VARCHAR(120) NOT NULL UNIQUE,
  entry_type VARCHAR(32) NOT NULL, -- DELIVERY | WAITING | CANCELLATION | RETURN | INCENTIVE | TIP | ADJUSTMENT | PAYOUT_RESERVE | PAYOUT_RELEASE | PAYOUT_DEBIT | WITHHOLDING | COD_OFFSET
  signed_paise BIGINT NOT NULL, -- positive for credit, negative for debit/reservation
  reference_id VARCHAR(120) NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rider_earnings_ledger_rider
  ON dbo.rider_earnings_ledger (rider_id, created_at DESC);

-- 6. Separate COD Custody Ledger (Never mixed into Rider Income)
CREATE TABLE IF NOT EXISTS dbo.rider_cod_ledger (
  id BIGSERIAL PRIMARY KEY,
  rider_id INTEGER NOT NULL,
  collecting_entity_id BIGINT NOT NULL DEFAULT 0,
  order_id BIGINT NOT NULL DEFAULT 0,
  order_number VARCHAR(80) NOT NULL DEFAULT '',
  event_type VARCHAR(32) NOT NULL, -- COLLECTED | REMITTED | PARTIAL_REMIT | OFFSET_APPROVED | ADJUSTMENT
  signed_paise BIGINT NOT NULL, -- positive when rider collects COD, negative when remitted/offset
  receipt_ref VARCHAR(120) NOT NULL DEFAULT '',
  verified_by VARCHAR(80) NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL DEFAULT 'Verified', -- Pending | Verified | Rejected
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rider_cod_ledger_rider
  ON dbo.rider_cod_ledger (rider_id, created_at DESC);

-- 7. Rider Bank Accounts (Masked display + encrypted/reference beneficiary)
CREATE TABLE IF NOT EXISTS dbo.rider_bank_accounts (
  id BIGSERIAL PRIMARY KEY,
  rider_id INTEGER NOT NULL,
  account_holder VARCHAR(150) NOT NULL DEFAULT '',
  masked_account VARCHAR(40) NOT NULL DEFAULT '',
  ifsc_code VARCHAR(20) NOT NULL DEFAULT '',
  upi_id VARCHAR(120) NOT NULL DEFAULT '',
  provider_beneficiary_ref VARCHAR(120) NOT NULL DEFAULT '',
  verification_status VARCHAR(24) NOT NULL DEFAULT 'Verified', -- Pending | Verified | Rejected
  is_primary BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Rider Settlements (Payout Requests & Approvals)
CREATE TABLE IF NOT EXISTS dbo.rider_settlements (
  id BIGSERIAL PRIMARY KEY,
  rider_id INTEGER NOT NULL,
  payer_type VARCHAR(30) NOT NULL DEFAULT 'zzoon',
  payer_id BIGINT NOT NULL DEFAULT 0,
  gross_paise BIGINT NOT NULL,
  withholding_paise BIGINT NOT NULL DEFAULT 0,
  cod_offset_paise BIGINT NOT NULL DEFAULT 0,
  net_paise BIGINT NOT NULL,
  state VARCHAR(24) NOT NULL DEFAULT 'REQUESTED', -- REQUESTED | RESERVED | APPROVED | PROCESSING | SUCCEEDED | FAILED | UNKNOWN | REJECTED
  beneficiary_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_key VARCHAR(120) NOT NULL UNIQUE,
  approved_by VARCHAR(80) NOT NULL DEFAULT '',
  approved_at TIMESTAMPTZ,
  utr_number VARCHAR(120) NOT NULL DEFAULT '',
  failure_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Settlement Detail Lines
CREATE TABLE IF NOT EXISTS dbo.rider_settlement_details (
  id BIGSERIAL PRIMARY KEY,
  settlement_id BIGINT NOT NULL REFERENCES dbo.rider_settlements(id) ON DELETE CASCADE,
  ledger_entry_id BIGINT REFERENCES dbo.rider_earnings_ledger(id),
  paise BIGINT NOT NULL,
  reservation_state VARCHAR(24) NOT NULL DEFAULT 'RESERVED', -- RESERVED | SETTLED | RELEASED
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Payout Provider Attempts / Reconciliation
CREATE TABLE IF NOT EXISTS dbo.rider_payout_transactions (
  id BIGSERIAL PRIMARY KEY,
  settlement_id BIGINT NOT NULL REFERENCES dbo.rider_settlements(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  provider_id VARCHAR(40) NOT NULL DEFAULT 'manual_bank',
  provider_ref VARCHAR(120) NOT NULL DEFAULT '',
  request_key VARCHAR(120) NOT NULL UNIQUE,
  status VARCHAR(24) NOT NULL DEFAULT 'INITIATED', -- INITIATED | PROCESSING | SUCCEEDED | FAILED | UNKNOWN
  utr VARCHAR(120) NOT NULL DEFAULT '',
  raw_response JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Maker-Checker Payment Adjustments
CREATE TABLE IF NOT EXISTS dbo.rider_payment_adjustments (
  id BIGSERIAL PRIMARY KEY,
  original_event_id VARCHAR(120) NOT NULL DEFAULT '',
  rider_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  signed_paise BIGINT NOT NULL,
  evidence_url TEXT NOT NULL DEFAULT '',
  maker_id VARCHAR(80) NOT NULL,
  approver_id VARCHAR(80) NOT NULL DEFAULT '',
  state VARCHAR(24) NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ
);

-- 12. Immutable Audit Logs
CREATE TABLE IF NOT EXISTS dbo.rider_payment_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_id VARCHAR(80) NOT NULL,
  actor_role VARCHAR(40) NOT NULL DEFAULT '',
  action VARCHAR(80) NOT NULL,
  entity_type VARCHAR(60) NOT NULL,
  entity_id VARCHAR(80) NOT NULL,
  before_json JSONB,
  after_json JSONB,
  reason TEXT NOT NULL DEFAULT '',
  correlation_id VARCHAR(100) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed default active configs for quick, normal, and on_demand if table is empty
INSERT INTO dbo.rider_payment_config
  (version, scope_type, scope_id, payer_type, delivery_type, rider_category, approval_status, approved_by, approved_at, reason)
SELECT 1, 'global', 'default', 'zzoon', dt, 'company_managed', 'Active', 'system', NOW(), 'Initial ZZOON proposed tariff'
FROM (VALUES ('quick'), ('normal'), ('on_demand')) AS t(dt)
WHERE NOT EXISTS (SELECT 1 FROM dbo.rider_payment_config);
