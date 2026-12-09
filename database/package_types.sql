-- =====================================================================================================
-- Package types, partner business types and Prime levels  (PostgreSQL, shopping DB, schema dbo)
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
