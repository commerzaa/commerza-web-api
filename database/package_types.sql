-- =====================================================================================================
-- Package types, partner business types, Prime levels and package referral commission  (PostgreSQL, shopping DB, schema dbo)
-- Safe to run more than once: every statement is IF NOT EXISTS / ON CONFLICT.
-- The API creates the same objects on start-up:
--   1, 2  commerza-web-api/src/lib/commerzaSchema.js  (ensureCommerzaSchema)
--   3     commerza-web-api/src/lib/primeMeetings.js   (ensurePrimeMeetingSchema)
-- No existing table or column is changed.
-- =====================================================================================================

CREATE SCHEMA IF NOT EXISTS dbo;

-- -----------------------------------------------------------------------------------------------------
-- 1. Package types
--    The tabs on the backoffice Package Plans page and the business type options on partner signup.
--    is_active  : Y/N. Only active types are shown (signup also leaves out Town Franchise, which has its own portal).
--    area       : which table holds the type's packages
--                   partner        -> commerza_packages, where package_type = name
--                   prime_seller   -> commerza_prime_packages
--                   town_franchise -> commerza_franchise_packages
--                 Types added by admins are always 'partner'.
--    is_system  : built-in rows. The API refers to them by name, so they can be switched on/off but not renamed
--                 or deleted.
-- -----------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dbo.commerza_package_types (
  id          SERIAL PRIMARY KEY,
  name        VARCHAR(60) NOT NULL,
  area        VARCHAR(30) NOT NULL DEFAULT 'partner',
  is_active   BOOLEAN     NOT NULL DEFAULT TRUE,
  is_system   BOOLEAN     NOT NULL DEFAULT FALSE,
  sort_order  INTEGER     NOT NULL DEFAULT 0,
  created_at  TIMESTAMP   NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMP   NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_package_types_name ON dbo.commerza_package_types (lower(name));

INSERT INTO dbo.commerza_package_types (name, area, is_system, sort_order) VALUES
  ('Professional',   'partner',        true, 1),
  ('Seller',         'partner',        true, 2),
  ('Service',        'partner',        true, 3),
  ('Prime Seller',   'prime_seller',   true, 4),
  ('Town Franchise', 'town_franchise', true, 5)
ON CONFLICT DO NOTHING;

-- -----------------------------------------------------------------------------------------------------
-- 2. Business type each partner signed up as
--    Decides which packages the partner sees and can buy:
--      partner type (Seller, Professional, Service, admin-added) -> commerza_packages of that package_type
--      Prime Seller                                              -> commerza_prime_packages only
--      no row (older accounts)                                   -> every partner package, as before
--    Kept apart from portal_master.companydesc, which signup also writes but the partner can overwrite
--    with a store description on the Profile page.
-- -----------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dbo.commerza_partner_business_type (
  pmid           BIGINT      PRIMARY KEY,
  business_type  VARCHAR(60) NOT NULL,
  updated_at     TIMESTAMP   NOT NULL DEFAULT NOW()
);

-- Existing partners: take the type from companydesc where it still exactly matches a type name.
INSERT INTO dbo.commerza_partner_business_type (pmid, business_type)
SELECT pm.pmid, t.name
FROM portal_master pm
JOIN dbo.commerza_package_types t ON lower(trim(pm.companydesc)) = lower(t.name)
ON CONFLICT (pmid) DO NOTHING;

-- -----------------------------------------------------------------------------------------------------
-- 3. Prime levels offered at partner signup
--    The code decides meeting scope in src/modules/prime-meetings.js
--      PRIME      -> trade tables in the partner's own state
--      PRIME_PLUS -> trade tables across India
--    so rows are switched on/off or relabelled, not re-coded. The API only offers these two codes.
-- -----------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dbo.commerza_prime_levels (
  code        VARCHAR(20)  PRIMARY KEY,
  label       VARCHAR(80)  NOT NULL,
  hint        VARCHAR(160) NOT NULL DEFAULT '',
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  sort_order  INTEGER      NOT NULL DEFAULT 0
);

INSERT INTO dbo.commerza_prime_levels (code, label, hint, sort_order) VALUES
  ('PRIME',      'Prime Seller',      'Trade tables in your state',  1),
  ('PRIME_PLUS', 'Prime Plus Seller', 'Trade tables across India',   2)
ON CONFLICT (code) DO NOTHING;

-- -----------------------------------------------------------------------------------------------------
-- 4. Referral commission on packages  (the old Manage Kits "Direct Income", as % or amount)
--    Required when a package is created and locked afterwards (src/lib/referralCommission.js).
--    referral_commission_type  : 'percent' (of regular list price) | 'amount' (fixed rupees)
--    The calculated commission is capped at the amount actually collected, including offer purchases.
--    NULL on packages created before this existed: they pay no commission until the admin sets it (once).
--    Not the same as commerza_franchise_packages.commission_rate (the franchise's share of freight on orders).
-- -----------------------------------------------------------------------------------------------------
ALTER TABLE dbo.commerza_packages           ADD COLUMN IF NOT EXISTS referral_commission_type  VARCHAR(10);
ALTER TABLE dbo.commerza_packages           ADD COLUMN IF NOT EXISTS referral_commission_value NUMERIC(12,2);
ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS referral_commission_type  VARCHAR(10);
ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS referral_commission_value NUMERIC(12,2);
ALTER TABLE dbo.commerza_prime_packages     ADD COLUMN IF NOT EXISTS referral_commission_type  VARCHAR(10);
ALTER TABLE dbo.commerza_prime_packages     ADD COLUMN IF NOT EXISTS referral_commission_value NUMERIC(12,2);

-- -----------------------------------------------------------------------------------------------------
-- 5. Referral commission paid per purchase (one row per purchase; UNIQUE stops a double payment)
--    Paid to: the shop that referred a partner (portal_login.intro_plid) -> commerza_partner_wallet_tx 'referral_bonus'
--             otherwise the buyer's sponsor (affiliate member_master.introregno, else sponserid)
--               -> member_performance.availablecommissionwallet + directincomes row (opid 'CMZ-PT|TF|PS-<purchase_id>')
--    status : credited | pending | failed (see note) | no_referrer | zero
-- -----------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dbo.commerza_referral_commissions (
  id                 SERIAL PRIMARY KEY,
  source             VARCHAR(20)   NOT NULL,          -- partner | town_franchise | prime_seller
  purchase_id        BIGINT        NOT NULL,          -- subscription / franchise purchase / prime payment id
  buyer_pmid         BIGINT,
  buyer_regno        BIGINT,
  package_id         INTEGER,
  package_name       VARCHAR(160)  NOT NULL DEFAULT '',
  amount_paid        NUMERIC(12,2) NOT NULL DEFAULT 0,
  commission_base_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  commission_type    VARCHAR(10),
  commission_value   NUMERIC(12,2),
  commission_amount  NUMERIC(12,2) NOT NULL DEFAULT 0,
  referrer_kind      VARCHAR(10),                     -- partner | member
  referrer_pmid      BIGINT,
  referrer_regno     BIGINT,
  status             VARCHAR(20)   NOT NULL,
  note               VARCHAR(300)  NOT NULL DEFAULT '',
  created_at         TIMESTAMP     NOT NULL DEFAULT NOW(),
  credited_at        TIMESTAMP,
  CONSTRAINT uq_referral_commission_purchase UNIQUE (source, purchase_id)
);
ALTER TABLE dbo.commerza_referral_commissions
  ADD COLUMN IF NOT EXISTS commission_base_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
