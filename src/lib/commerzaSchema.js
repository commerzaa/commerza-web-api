'use strict';
const db = require('../db');
const { hashStaffPassword } = require('./staffPassword');

let initialized = false;
let initPromise = null;

/**
 * Ensures extension tables for ZzOON delivery settings, shipments,
 * unified marketplace orders, and disputes exist in `dbo` (shopping DB).
 * Does not modify any legacy table definitions.
 */
async function ensureCommerzaSchema() {
  if (initialized) return;
  if (initPromise) return initPromise;
  initPromise = _runEnsureCommerzaSchema().catch((err) => {
    initPromise = null;
    throw err;
  });
  return initPromise;
}

async function _runEnsureCommerzaSchema() {
  const sql = `
    CREATE SCHEMA IF NOT EXISTS dbo;

    CREATE TABLE IF NOT EXISTS dbo.commerza_shop_delivery_settings (
      pmid BIGINT PRIMARY KEY,
      local_delivery_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      local_pincodes TEXT NOT NULL DEFAULT '',
      local_radius_km NUMERIC(8,2) NOT NULL DEFAULT 10,
      local_fee NUMERIC(10,2) NOT NULL DEFAULT 20,
      per_km_fee NUMERIC(10,2) NOT NULL DEFAULT 30,
      included_distance_km NUMERIC(8,2) NOT NULL DEFAULT 2,
      local_eta_text VARCHAR(100) NOT NULL DEFAULT '45-60 mins',
      local_rider_type VARCHAR(30) NOT NULL DEFAULT 'self',
      shiprocket_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      shiprocket_pickup_location VARCHAR(120) NOT NULL DEFAULT '',
      default_weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0.5,
      default_length_cm NUMERIC(8,2) NOT NULL DEFAULT 15,
      default_breadth_cm NUMERIC(8,2) NOT NULL DEFAULT 15,
      default_height_cm NUMERIC(8,2) NOT NULL DEFAULT 10,
      delivery_verified BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_orders (
      id SERIAL PRIMARY KEY,
      order_number VARCHAR(60) UNIQUE NOT NULL,
      pmid BIGINT NOT NULL,
      customer_name VARCHAR(150) NOT NULL DEFAULT '',
      customer_phone VARCHAR(40) NOT NULL DEFAULT '',
      customer_email VARCHAR(150) NOT NULL DEFAULT '',
      delivery_address TEXT NOT NULL DEFAULT '',
      delivery_pincode VARCHAR(20) NOT NULL DEFAULT '',
      customer_latitude DOUBLE PRECISION,
      customer_longitude DOUBLE PRECISION,
      delivery_method VARCHAR(30) NOT NULL DEFAULT 'local',
      delivery_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
      subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
      total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      referral_member_regno BIGINT,
      cashback_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      payment_status VARCHAR(30) NOT NULL DEFAULT 'pending',
      fulfillment_status VARCHAR(40) NOT NULL DEFAULT 'pending',
      items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_warehouses (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL,
      warehouse_code VARCHAR(40) NOT NULL,
      name VARCHAR(150) NOT NULL,
      is_primary BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      contact_name VARCHAR(150) NOT NULL DEFAULT '',
      contact_phone VARCHAR(40) NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      landmark VARCHAR(200) NOT NULL DEFAULT '',
      city VARCHAR(100) NOT NULL DEFAULT '',
      state VARCHAR(100) NOT NULL DEFAULT '',
      pincode VARCHAR(10) NOT NULL DEFAULT '',
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      location_verified BOOLEAN NOT NULL DEFAULT FALSE,
      location_verified_at TIMESTAMP,
      pickup_instructions TEXT NOT NULL DEFAULT '',
      local_rider_pickup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      customer_pickup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      shiprocket_pickup_location_id VARCHAR(100) NOT NULL DEFAULT '',
      shiprocket_pickup_location_name VARCHAR(120) NOT NULL DEFAULT '',
      shiprocket_verified BOOLEAN NOT NULL DEFAULT FALSE,
      default_weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0.5,
      default_length_cm NUMERIC(8,2) NOT NULL DEFAULT 15,
      default_breadth_cm NUMERIC(8,2) NOT NULL DEFAULT 15,
      default_height_cm NUMERIC(8,2) NOT NULL DEFAULT 10,
      return_address TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE (pmid, warehouse_code)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_warehouses_primary
      ON dbo.commerza_warehouses (pmid) WHERE is_primary = TRUE AND is_active = TRUE;
    CREATE INDEX IF NOT EXISTS ix_commerza_warehouses_shop_active
      ON dbo.commerza_warehouses (pmid, is_active, is_primary);
    ALTER TABLE dbo.commerza_warehouses
      ADD COLUMN IF NOT EXISTS location_verified BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS location_verified_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS warehouse_code VARCHAR(40) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS contact_name VARCHAR(150) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS local_rider_pickup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS shiprocket_pickup_location_id VARCHAR(100) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS shiprocket_pickup_location_name VARCHAR(120) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS shiprocket_verified BOOLEAN NOT NULL DEFAULT FALSE;

    -- Older installations used shorter warehouse column names. Preserve their data while
    -- exposing the canonical columns used by delivery pricing and franchise routing.
    UPDATE dbo.commerza_warehouses
       SET warehouse_code = 'WH-' || pmid || '-' || id
     WHERE warehouse_code = '';
    DO $warehouse_migration$
    BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo' AND table_name = 'commerza_warehouses' AND column_name = 'code') THEN
        EXECUTE 'ALTER TABLE dbo.commerza_warehouses DROP CONSTRAINT IF EXISTS commerza_warehouses_pmid_code_key';
        EXECUTE 'DROP INDEX IF EXISTS dbo.commerza_warehouses_pmid_code_key';
        EXECUTE 'UPDATE dbo.commerza_warehouses SET warehouse_code = code WHERE COALESCE(code, '''') <> '''' AND (warehouse_code = '''' OR warehouse_code LIKE ''WH-%'')';
        EXECUTE 'UPDATE dbo.commerza_warehouses SET code = warehouse_code WHERE COALESCE(code, '''') = '''' AND COALESCE(warehouse_code, '''') <> ''''';
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo' AND table_name = 'commerza_warehouses' AND column_name = 'contact_person') THEN
        EXECUTE 'UPDATE dbo.commerza_warehouses SET contact_name = contact_person WHERE COALESCE(contact_name, '''') = ''''';
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo' AND table_name = 'commerza_warehouses' AND column_name = 'local_pickup_enabled') THEN
        EXECUTE 'UPDATE dbo.commerza_warehouses SET local_rider_pickup_enabled = COALESCE(local_pickup_enabled, TRUE)';
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo' AND table_name = 'commerza_warehouses' AND column_name = 'shiprocket_pickup_code') THEN
        EXECUTE 'UPDATE dbo.commerza_warehouses SET shiprocket_pickup_location_id = shiprocket_pickup_code WHERE COALESCE(shiprocket_pickup_location_id, '''') = ''''';
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo' AND table_name = 'commerza_warehouses' AND column_name = 'shiprocket_sync_status') THEN
        EXECUTE 'UPDATE dbo.commerza_warehouses SET shiprocket_verified = TRUE WHERE lower(COALESCE(shiprocket_sync_status, '''')) IN (''verified'', ''synced'', ''active'')';
      END IF;
    END $warehouse_migration$;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_warehouses_shop_code
      ON dbo.commerza_warehouses (pmid, warehouse_code);

    CREATE TABLE IF NOT EXISTS dbo.commerza_order_routing (
      order_id INTEGER PRIMARY KEY REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
      routing_mode VARCHAR(30) NOT NULL,
      franchise_id BIGINT,
      warehouse_id INTEGER,
      routing_status VARCHAR(40) NOT NULL,
      routed_at TIMESTAMP NOT NULL DEFAULT NOW(),
      reviewed_by BIGINT,
      reviewed_at TIMESTAMP,
      review_note TEXT NOT NULL DEFAULT '',
      sent_to_shop_at TIMESTAMP,
      shop_responded_at TIMESTAMP,
      sla_due_at TIMESTAMP,
      escalated_at TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_order_routing
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER;
    CREATE INDEX IF NOT EXISTS ix_commerza_order_routing_franchise_status
      ON dbo.commerza_order_routing (franchise_id, routing_status, sla_due_at);
    CREATE INDEX IF NOT EXISTS ix_commerza_order_routing_status
      ON dbo.commerza_order_routing (routing_status, sla_due_at);

    CREATE TABLE IF NOT EXISTS dbo.commerza_order_routing_events (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
      actor_type VARCHAR(30) NOT NULL,
      actor_id BIGINT,
      action VARCHAR(50) NOT NULL,
      from_status VARCHAR(40),
      to_status VARCHAR(40) NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_order_routing_events
      ADD COLUMN IF NOT EXISTS action VARCHAR(50) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
    DO $routing_events_migration$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'dbo' AND table_name = 'commerza_order_routing_events' AND column_name = 'event_type'
      ) THEN
        EXECUTE 'ALTER TABLE dbo.commerza_order_routing_events ALTER COLUMN event_type SET DEFAULT ''''';
      END IF;
    END $routing_events_migration$;
    CREATE INDEX IF NOT EXISTS ix_commerza_order_routing_events_order
      ON dbo.commerza_order_routing_events (order_id, created_at, id);

    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS warehouse_id INTEGER,
      ADD COLUMN IF NOT EXISTS warehouse_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS original_delivery_method VARCHAR(30) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS distance_source VARCHAR(40) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS local_radius_km NUMERIC(8,2),
      ADD COLUMN IF NOT EXISTS included_distance_km NUMERIC(8,2),
      ADD COLUMN IF NOT EXISTS local_base_fee NUMERIC(10,2),
      ADD COLUMN IF NOT EXISTS local_per_km_fee NUMERIC(10,2),
      ADD COLUMN IF NOT EXISTS chargeable_extra_km INTEGER,
      ADD COLUMN IF NOT EXISTS shiprocket_quote_id VARCHAR(100),
      ADD COLUMN IF NOT EXISTS shiprocket_courier_id VARCHAR(100),
      ADD COLUMN IF NOT EXISTS shiprocket_courier_name VARCHAR(120) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS shiprocket_quote_amount NUMERIC(10,2),
      ADD COLUMN IF NOT EXISTS shiprocket_quote_expires_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS delivery_method_changed_by VARCHAR(80) NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS delivery_method_changed_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS delivery_method_change_reason TEXT NOT NULL DEFAULT '';

    CREATE TABLE IF NOT EXISTS dbo.commerza_shipments (
      id SERIAL PRIMARY KEY,
      order_id INTEGER REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
      pmid BIGINT NOT NULL,
      provider VARCHAR(30) NOT NULL DEFAULT 'local',
      shiprocket_order_id VARCHAR(80),
      shiprocket_shipment_id VARCHAR(80),
      awb_code VARCHAR(80),
      courier_name VARCHAR(120),
      tracking_url TEXT,
      status VARCHAR(60) NOT NULL DEFAULT 'pending',
      raw_payload JSONB,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_product_meta (
      sprid BIGINT PRIMARY KEY,
      pmid BIGINT NOT NULL,
      weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0.5,
      length_cm NUMERIC(8,2) NOT NULL DEFAULT 15,
      breadth_cm NUMERIC(8,2) NOT NULL DEFAULT 15,
      height_cm NUMERIC(8,2) NOT NULL DEFAULT 10,
      hsn_code VARCHAR(40) NOT NULL DEFAULT '',
      discount_type VARCHAR(20) NOT NULL DEFAULT 'percentage',
      discount_value NUMERIC(10,2) NOT NULL DEFAULT 0,
      reject_remark TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS discount_type VARCHAR(20) NOT NULL DEFAULT 'percentage';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS discount_value NUMERIC(10,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS manufacture_date VARCHAR(30) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS expiry_date VARCHAR(30) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS batch_no VARCHAR(80) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS shelf_life VARCHAR(80) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS country_of_origin VARCHAR(80) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS warranty_period VARCHAR(80) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS model_name VARCHAR(120) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS model_number VARCHAR(120) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS whats_in_box TEXT NOT NULL DEFAULT '';
    -- The variant's own name (optional), shown on the website with the product title.
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS variant_name VARCHAR(120) NOT NULL DEFAULT '';
    -- Cashback points (CP) per unit: earned by the customer whose share link brought the buyer.
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS cashback_points NUMERIC(12,2) NOT NULL DEFAULT 0;
    -- GST % worked out from the HSN code when the product is saved (src/lib/gstRates.js); NULL for products saved
    -- before HSN became mandatory. Sellers cannot type it.
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2);
    -- Online & Offline shops choose per product: false = sold only at the shop, not on the website (src/lib/storeType.js).
    ALTER TABLE dbo.commerza_product_meta
      ADD COLUMN IF NOT EXISTS sell_online BOOLEAN NOT NULL DEFAULT TRUE;

    -- One row per (order, variant) bought through the seller's share link (partner Product List). Pending until the
    -- order is delivered and paid, then credited; the seller's balance is the sum of credited rows.
    CREATE TABLE IF NOT EXISTS dbo.commerza_share_points (
      id SERIAL PRIMARY KEY,
      sharer_pmid BIGINT,
      buyer_clid BIGINT,
      order_id INTEGER NOT NULL REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
      sprid BIGINT NOT NULL,
      product_title VARCHAR(300) NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 1,
      points_per_unit NUMERIC(12,2) NOT NULL DEFAULT 0,
      points NUMERIC(12,2) NOT NULL CHECK (points >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','credited','reversed')),
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      credited_at TIMESTAMP,
      UNIQUE (order_id, sprid)
    );
    -- An earlier version of the table (customer sharers) had sharer_clid NOT NULL and no sharer_pmid.
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS sharer_pmid BIGINT;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS sharer_regno BIGINT;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS seller_offered_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS admin_share_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS generation_pool_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS generation_paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS generation_admin_remainder NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS abpid BIGINT;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS sharer_percent NUMERIC(5,2) NOT NULL DEFAULT 50;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS gen_percent NUMERIC(5,2) NOT NULL DEFAULT 40;
    ALTER TABLE dbo.commerza_share_points ADD COLUMN IF NOT EXISTS admin_percent NUMERIC(5,2) NOT NULL DEFAULT 10;
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS member_share_percent NUMERIC(5,2) NOT NULL DEFAULT 50;
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS generation_share_percent NUMERIC(5,2) NOT NULL DEFAULT 40;
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS starts_on TIMESTAMP;
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS expires_on TIMESTAMP;
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS submitted_by_name VARCHAR(150) NOT NULL DEFAULT '';
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS submitted_by_login VARCHAR(80) NOT NULL DEFAULT '';
    ALTER TABLE dbo.affiliate_bonus_on_product ADD COLUMN IF NOT EXISTS submitted_by_role VARCHAR(40) NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS dbo.affiliate_bonus_history (
      id SERIAL PRIMARY KEY,
      abpid BIGINT NOT NULL,
      sprid BIGINT NOT NULL,
      merchant_id BIGINT,
      action VARCHAR(30) NOT NULL,
      bonus_type VARCHAR(10) NOT NULL DEFAULT 'F',
      bonus_value NUMERIC(12,2) NOT NULL DEFAULT 0,
      redeem_after_days INTEGER NOT NULL DEFAULT 15,
      member_share_percent NUMERIC(5,2) NOT NULL DEFAULT 50,
      generation_share_percent NUMERIC(5,2) NOT NULL DEFAULT 40,
      admin_share_percent NUMERIC(5,2) NOT NULL DEFAULT 10,
      starts_on TIMESTAMP,
      expires_on TIMESTAMP,
      actor_name VARCHAR(150) NOT NULL DEFAULT '',
      actor_login VARCHAR(80) NOT NULL DEFAULT '',
      actor_role VARCHAR(40) NOT NULL DEFAULT '',
      remark VARCHAR(250) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ix_affiliate_bonus_history_abpid ON dbo.affiliate_bonus_history (abpid, id DESC);
    CREATE INDEX IF NOT EXISTS ix_affiliate_bonus_history_merchant ON dbo.affiliate_bonus_history (merchant_id, id DESC);
    ALTER TABLE dbo.affiliate_bonus_history ADD COLUMN IF NOT EXISTS starts_on TIMESTAMP;
    CREATE TABLE IF NOT EXISTS dbo.commerza_share_clicks (
      id SERIAL PRIMARY KEY,
      sprid BIGINT NOT NULL,
      sharer_regno BIGINT,
      sharer_pmid BIGINT,
      visitor_clid BIGINT,
      visitor_name VARCHAR(150) NOT NULL DEFAULT '',
      visitor_key VARCHAR(80) NOT NULL DEFAULT '',
      ip_address VARCHAR(64) NOT NULL DEFAULT '',
      sref VARCHAR(120) NOT NULL DEFAULT '',
      clicked_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_share_clicks ADD COLUMN IF NOT EXISTS visitor_key VARCHAR(80) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_share_clicks ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64) NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS ix_commerza_share_clicks_sharer ON dbo.commerza_share_clicks (sharer_regno, clicked_at DESC);
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo'
                   AND table_name = 'commerza_share_points' AND column_name = 'sharer_clid' AND is_nullable = 'NO') THEN
        ALTER TABLE dbo.commerza_share_points ALTER COLUMN sharer_clid DROP NOT NULL;
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS ix_commerza_share_points_partner ON dbo.commerza_share_points (sharer_pmid, status);
    CREATE INDEX IF NOT EXISTS ix_commerza_share_points_member ON dbo.commerza_share_points (sharer_regno, status);
    CREATE TABLE IF NOT EXISTS dbo.commerza_share_generation_payouts (
      id SERIAL PRIMARY KEY,
      share_point_id INTEGER NOT NULL REFERENCES dbo.commerza_share_points(id) ON DELETE CASCADE,
      order_id INTEGER NOT NULL REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
      level INT NOT NULL,
      sharer_regno BIGINT NOT NULL,
      recipient_regno BIGINT,
      kind VARCHAR(30) NOT NULL DEFAULT 'generation',
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'credited',
      note VARCHAR(250) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE (share_point_id, level)
    );
    -- Share CP converted to money (1 CP = Rs 1) into the seller's linked member wallet. Available CP = credited CP
    -- minus every conversion that is not 'failed'.
    CREATE TABLE IF NOT EXISTS dbo.commerza_share_point_conversions (
      id SERIAL PRIMARY KEY,
      sharer_pmid BIGINT NOT NULL,
      member_regno BIGINT NOT NULL,
      points NUMERIC(12,2) NOT NULL CHECK (points > 0),
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      destination VARCHAR(20) NOT NULL CHECK (destination IN ('ewallet','commission')),
      status VARCHAR(20) NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','completed','failed')),
      error TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS ix_commerza_share_point_conversions_partner ON dbo.commerza_share_point_conversions (sharer_pmid, status);
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS customer_latitude DOUBLE PRECISION;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS customer_longitude DOUBLE PRECISION;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS assigned_delivery_user_id INTEGER;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS assigned_delivery_name VARCHAR(150) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS assigned_delivery_phone VARCHAR(40) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMP;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS refund_reference VARCHAR(120);
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS priority VARCHAR(20) NOT NULL DEFAULT 'normal';
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS delivery_distance_km NUMERIC(8,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS delivery_breakdown_json JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS customer_clid BIGINT;
    -- GST tax invoice (src/lib/orderInvoice.js): the state the order is delivered to (place of supply, decides
    -- CGST+SGST vs IGST), and the invoice number given the first time the invoice is opened.
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS delivery_state VARCHAR(100) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(30);
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS invoice_date TIMESTAMP;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_orders_invoice_number
      ON dbo.commerza_orders (pmid, invoice_number) WHERE invoice_number IS NOT NULL;
    -- Numbers are printed <shop>/<26-27>/<0002>; numbers given before that read 14/2627/0002 and are rewritten once.
    UPDATE dbo.commerza_orders
      SET invoice_number = regexp_replace(invoice_number, '^(\\d+)/(\\d{2})(\\d{2})/(\\d+)$', '\\1/\\2-\\3/\\4')
      WHERE invoice_number ~ '^\\d+/\\d{4}/\\d+$';
    -- Invoice numbers run in order per shop and financial year (GST rule 46: unique, consecutive within a year).
    CREATE TABLE IF NOT EXISTS dbo.commerza_invoice_counters (
      pmid BIGINT NOT NULL,
      fin_year VARCHAR(4) NOT NULL,
      last_no INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pmid, fin_year)
    );
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS referral_member_regno BIGINT;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS cashback_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(120);
    ALTER TABLE dbo.tbl_customerlogin
      ADD COLUMN IF NOT EXISTS referred_member_regno BIGINT;
    ALTER TABLE dbo.tbl_customerlogin
      ADD COLUMN IF NOT EXISTS member_regno BIGINT;
    CREATE INDEX IF NOT EXISTS idx_tbl_customerlogin_member_regno ON dbo.tbl_customerlogin (member_regno);
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS last_emailed_status VARCHAR(40) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS delivery_otp_emailed_at TIMESTAMP;
    ALTER TABLE dbo.commerza_orders
      ADD COLUMN IF NOT EXISTS delivered_emailed_at TIMESTAMP;
    ALTER TABLE dbo.commerza_shop_delivery_settings
      ADD COLUMN IF NOT EXISTS per_km_fee NUMERIC(10,2) NOT NULL DEFAULT 10;
    ALTER TABLE dbo.commerza_shop_delivery_settings
      ADD COLUMN IF NOT EXISTS included_distance_km NUMERIC(8,2) NOT NULL DEFAULT 2;
    ALTER TABLE dbo.commerza_shop_delivery_settings
      ALTER COLUMN local_fee SET DEFAULT 20,
      ALTER COLUMN per_km_fee SET DEFAULT 30;
    ALTER TABLE dbo.product_category
      ADD COLUMN IF NOT EXISTS image_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE dbo.product_subcategory
      ADD COLUMN IF NOT EXISTS image_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE dbo.portal_login
      ADD COLUMN IF NOT EXISTS parent_plid BIGINT;
    ALTER TABLE dbo.ims_subproduct
      ADD COLUMN IF NOT EXISTS color_hex VARCHAR(20) NOT NULL DEFAULT '';
    ALTER TABLE dbo.ims_subproduct
      ADD COLUMN IF NOT EXISTS offer_start_at TIMESTAMPTZ;
    ALTER TABLE dbo.ims_subproduct
      ADD COLUMN IF NOT EXISTS offer_end_at TIMESTAMPTZ;
    -- Product offer (src/lib/productOffers.js): % or ₹ off, and an optional daily time window (NULL = all day).
    ALTER TABLE dbo.ims_subproduct ADD COLUMN IF NOT EXISTS offer_type VARCHAR(10);
    ALTER TABLE dbo.ims_subproduct ADD COLUMN IF NOT EXISTS offer_value NUMERIC(12,2);
    ALTER TABLE dbo.ims_subproduct ADD COLUMN IF NOT EXISTS offer_daily_start TIME;
    ALTER TABLE dbo.ims_subproduct ADD COLUMN IF NOT EXISTS offer_daily_end TIME;
    -- isactive = false takes a product off the website; seller_off tells the seller's own On / Off switch (Product List)
    -- from an admin block, which the seller cannot undo.
    ALTER TABLE dbo.ims_subproduct ADD COLUMN IF NOT EXISTS seller_off BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS show_in_nav BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS nav_order INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS card_style VARCHAR(20) NOT NULL DEFAULT 'normal';
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS web_icon TEXT;
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS web_image TEXT;
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS app_icon TEXT;
    ALTER TABLE dbo.tbl_categorygroupmaster
      ADD COLUMN IF NOT EXISTS app_image TEXT;
    ALTER TABLE dbo.product_category
      ADD COLUMN IF NOT EXISTS card_style VARCHAR(20) NOT NULL DEFAULT 'normal';
    ALTER TABLE dbo.product_category
      ADD COLUMN IF NOT EXISTS web_icon TEXT;
    ALTER TABLE dbo.product_category
      ADD COLUMN IF NOT EXISTS web_image TEXT;
    ALTER TABLE dbo.product_category
      ADD COLUMN IF NOT EXISTS app_icon TEXT;
    ALTER TABLE dbo.product_category
      ADD COLUMN IF NOT EXISTS app_image TEXT;
    ALTER TABLE dbo.product_subcategory
      ADD COLUMN IF NOT EXISTS card_style VARCHAR(20) NOT NULL DEFAULT 'normal';
    ALTER TABLE dbo.product_subcategory
      ADD COLUMN IF NOT EXISTS web_icon TEXT;
    ALTER TABLE dbo.product_subcategory
      ADD COLUMN IF NOT EXISTS web_image TEXT;
    ALTER TABLE dbo.product_subcategory
      ADD COLUMN IF NOT EXISTS app_icon TEXT;
    ALTER TABLE dbo.product_subcategory
      ADD COLUMN IF NOT EXISTS app_image TEXT;
    ALTER TABLE dbo.tbl_sub_category
      ADD COLUMN IF NOT EXISTS card_style VARCHAR(20) NOT NULL DEFAULT 'normal';
    ALTER TABLE dbo.tbl_sub_category
      ADD COLUMN IF NOT EXISTS web_icon TEXT;
    ALTER TABLE dbo.tbl_sub_category
      ADD COLUMN IF NOT EXISTS web_image TEXT;
    ALTER TABLE dbo.tbl_sub_category
      ADD COLUMN IF NOT EXISTS app_icon TEXT;
    ALTER TABLE dbo.tbl_sub_category
      ADD COLUMN IF NOT EXISTS app_image TEXT;

    UPDATE dbo.tbl_categorygroupmaster gm
    SET nav_order = ranked.rn
    FROM (
      SELECT g.gmid,
             ROW_NUMBER() OVER (
               ORDER BY COALESCE(cnt.item_cnt, 0) DESC, g.gmid ASC
             ) AS rn
      FROM dbo.tbl_categorygroupmaster g
      LEFT JOIN (
        SELECT pc.gmid, COUNT(sp.sprid)::int AS item_cnt
        FROM dbo.product_category pc
        JOIN dbo.ims_masterproduct mp ON mp.catid = pc.catid
        JOIN dbo.ims_subproduct sp ON sp.mprid = mp.mprid
        WHERE COALESCE(sp.isactive, true) = true AND COALESCE(sp.isverified, 0) = 1
        GROUP BY pc.gmid
      ) cnt ON cnt.gmid = g.gmid
    ) ranked
    WHERE gm.gmid = ranked.gmid
      AND NOT EXISTS (SELECT 1 FROM dbo.tbl_categorygroupmaster WHERE COALESCE(nav_order, 0) > 0);

    CREATE TABLE IF NOT EXISTS dbo.commerza_coupons (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL DEFAULT 0,
      mprid BIGINT,
      code VARCHAR(50) NOT NULL,
      title VARCHAR(150) NOT NULL DEFAULT '',
      discount_type VARCHAR(20) NOT NULL DEFAULT 'percentage',
      discount_value NUMERIC(10,2) NOT NULL DEFAULT 0,
      min_order_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      max_discount NUMERIC(10,2) NOT NULL DEFAULT 0,
      usage_limit INTEGER NOT NULL DEFAULT 100,
      used_count INTEGER NOT NULL DEFAULT 0,
      valid_from TIMESTAMP NOT NULL DEFAULT NOW(),
      valid_until TIMESTAMP,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE (pmid, code)
    );
    ALTER TABLE dbo.commerza_coupons ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

    -- Partner team: shop staff + local delivery boys, owned by a partner (pmid).
    -- Replaces the old generic dbo.commerza_portal_users table (rows are copied once below).
    CREATE TABLE IF NOT EXISTS dbo.commerza_partner_staff (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL,                                   -- partner (portal_master.pmid) this member belongs to
      user_type VARCHAR(20) NOT NULL DEFAULT 'staff',         -- 'staff' | 'delivery_boy'
      role VARCHAR(40) NOT NULL DEFAULT 'catalog_manager',    -- owner | catalog_manager | order_manager | viewer | delivery_boy
      full_name VARCHAR(150) NOT NULL,
      email VARCHAR(150) NOT NULL,
      phone VARCHAR(20) NOT NULL,
      password VARCHAR(255) NOT NULL,                         -- scrypt hash ("scrypt$salt$hash"), never returned by the API
      vehicle_type VARCHAR(40) NOT NULL DEFAULT '',
      vehicle_number VARCHAR(40) NOT NULL DEFAULT '',
      license_number VARCHAR(60) NOT NULL DEFAULT '',
      is_available BOOLEAN NOT NULL DEFAULT TRUE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      current_latitude DOUBLE PRECISION,
      current_longitude DOUBLE PRECISION,
      location_updated_at TIMESTAMP,
      last_login_at TIMESTAMP,
      password_changed_at TIMESTAMP NOT NULL DEFAULT NOW(),
      created_by_plid BIGINT,                                 -- partner login (portal_login.plid) that added the member
      created_by_name VARCHAR(150) NOT NULL DEFAULT '',
      updated_by_plid BIGINT,                                 -- partner login that last edited the member
      updated_by_name VARCHAR(150) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_commerza_partner_staff_type CHECK (user_type IN ('staff', 'delivery_boy'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_partner_staff_email ON dbo.commerza_partner_staff (lower(email));
    CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_partner_staff_phone ON dbo.commerza_partner_staff (phone);
    CREATE INDEX IF NOT EXISTS ix_commerza_partner_staff_pmid ON dbo.commerza_partner_staff (pmid, user_type);

    DO $$
    BEGIN
      IF to_regclass('dbo.commerza_portal_users') IS NOT NULL THEN
        INSERT INTO dbo.commerza_partner_staff (
          id, pmid, user_type, role, full_name, email, phone, password,
          vehicle_type, vehicle_number, license_number, is_available, is_active, created_at, updated_at
        )
        SELECT u.id, u.pmid,
               CASE WHEN u.user_type = 'delivery_boy' OR u.role = 'delivery_boy' THEN 'delivery_boy' ELSE 'staff' END,
               u.role, u.full_name, u.email, COALESCE(NULLIF(u.phone, ''), 'legacy-' || u.id), u.password,
               u.vehicle_type, u.vehicle_number, u.license_number, u.is_available, u.is_active, u.created_at, u.created_at
        FROM dbo.commerza_portal_users u
        ON CONFLICT DO NOTHING;
        PERFORM setval(pg_get_serial_sequence('dbo.commerza_partner_staff', 'id'),
                       GREATEST((SELECT COALESCE(MAX(id), 0) FROM dbo.commerza_partner_staff), 1));
      END IF;
    END $$;

    CREATE TABLE IF NOT EXISTS dbo.commerza_admin_users (
      id SERIAL PRIMARY KEY,
      full_name VARCHAR(150) NOT NULL,
      email VARCHAR(150) UNIQUE NOT NULL,
      phone VARCHAR(40) NOT NULL DEFAULT '',
      password VARCHAR(255) NOT NULL,
      role VARCHAR(40) NOT NULL DEFAULT 'moderator',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_disputes (
      id SERIAL PRIMARY KEY,
      order_id INTEGER REFERENCES dbo.commerza_orders(id) ON DELETE SET NULL,
      pmid BIGINT,
      raised_by VARCHAR(30) NOT NULL DEFAULT 'customer',
      subject VARCHAR(200) NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'open',
      resolution_note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_customer_cashback (
      id SERIAL PRIMARY KEY,
      clid BIGINT NOT NULL,
      order_id INTEGER NOT NULL REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
      member_regno BIGINT NOT NULL,
      amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','credited','reversed')),
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      credited_at TIMESTAMP,
      UNIQUE (order_id)
    );
    CREATE INDEX IF NOT EXISTS ix_commerza_customer_cashback_clid ON dbo.commerza_customer_cashback (clid, status);

    CREATE TABLE IF NOT EXISTS dbo.commerza_member_referral_settings (
      member_regno BIGINT PRIMARY KEY,
      commission_type VARCHAR(10) NOT NULL DEFAULT 'percent' CHECK (commission_type IN ('percent','fixed')),
      commission_percent NUMERIC(5,2) NOT NULL DEFAULT 5 CHECK (commission_percent >= 0 AND commission_percent <= 50),
      commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_member_referral_settings ADD COLUMN IF NOT EXISTS commission_type VARCHAR(10) NOT NULL DEFAULT 'percent';
    ALTER TABLE dbo.commerza_member_referral_settings ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS dbo.commerza_member_bill_requests (
      id SERIAL PRIMARY KEY,
      clid BIGINT NOT NULL,
      member_regno BIGINT NOT NULL,
      bill_date DATE NOT NULL,
      bill_amount NUMERIC(12,2) NOT NULL CHECK (bill_amount > 0),
      commission_type VARCHAR(10) NOT NULL DEFAULT 'percent' CHECK (commission_type IN ('percent','fixed')),
      commission_percent NUMERIC(5,2) NOT NULL CHECK (commission_percent >= 0 AND commission_percent <= 50),
      commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
      cashback_amount NUMERIC(12,2) NOT NULL CHECK (cashback_amount >= 0),
      document_name VARCHAR(255) NOT NULL,
      document_mime VARCHAR(100) NOT NULL,
      document_data BYTEA NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      decision_note VARCHAR(500) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMP,
      wallet_credited_at TIMESTAMP
    );
    ALTER TABLE dbo.commerza_member_bill_requests ADD COLUMN IF NOT EXISTS commission_type VARCHAR(10) NOT NULL DEFAULT 'percent';
    ALTER TABLE dbo.commerza_member_bill_requests ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS ix_commerza_member_bill_requests_member ON dbo.commerza_member_bill_requests (member_regno, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_commerza_member_bill_requests_customer ON dbo.commerza_member_bill_requests (clid, created_at DESC);

    CREATE TABLE IF NOT EXISTS dbo.commerza_packages (
      id SERIAL PRIMARY KEY,
      code VARCHAR(40) UNIQUE NOT NULL,
      name VARCHAR(120) NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      min_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      max_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      price NUMERIC(10,2) NOT NULL DEFAULT 0,
      package_type VARCHAR(40) NOT NULL DEFAULT 'Seller',
      duration_days INTEGER NOT NULL DEFAULT 365,
      bonus_days INTEGER NOT NULL DEFAULT 0,
      offer_price NUMERIC(12,2),
      offer_starts_at TIMESTAMP,
      offer_ends_at TIMESTAMP,
      max_products INTEGER NOT NULL DEFAULT 25,
      local_delivery_allowed BOOLEAN NOT NULL DEFAULT TRUE,
      shiprocket_allowed BOOLEAN NOT NULL DEFAULT TRUE,
      features_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS min_amount NUMERIC(10,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS max_amount NUMERIC(10,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS package_type VARCHAR(40) NOT NULL DEFAULT 'Seller';
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS bonus_days INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS offer_price NUMERIC(12,2);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS offer_starts_at TIMESTAMP;
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS offer_ends_at TIMESTAMP;
    -- Referral commission (src/lib/referralCommission.js): set when the package is created, then locked.
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS referral_commission_type VARCHAR(10);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS referral_commission_value NUMERIC(12,2);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS generation_commission_type VARCHAR(10);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS generation_commission_value NUMERIC(12,2);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS buyer_cashback_type VARCHAR(10);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS buyer_cashback_value NUMERIC(12,2);
    -- HSN / SAC code (mandatory on Package Plans, NULL until admin sets it) and GST rate (src/lib/packageTax.js); prices include GST.
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(8);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18;
    -- Area the package is for (src/lib/packageArea.js): area_level is state | zone | district | taluk | pincode, NULL = all areas.
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_level VARCHAR(10);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_state VARCHAR(100);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_zone VARCHAR(100);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_district VARCHAR(100);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_taluk VARCHAR(100);
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_pincodes TEXT; -- comma separated, level pincode only
    -- true = only area_level is set: the member picks the state / zone / ... when buying (stored on the request)
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS area_choose BOOLEAN NOT NULL DEFAULT false;

    -- One row per package purchase: the referral commission paid for it (src/lib/referralCommission.js).
    CREATE TABLE IF NOT EXISTS dbo.commerza_referral_commissions (
      id SERIAL PRIMARY KEY,
      source VARCHAR(20) NOT NULL,              -- partner | town_franchise | prime_seller
      purchase_id BIGINT NOT NULL,              -- subscription / franchise purchase / prime payment id
      buyer_pmid BIGINT,
      buyer_regno BIGINT,
      package_id INTEGER,
      package_name VARCHAR(160) NOT NULL DEFAULT '',
      amount_paid NUMERIC(12,2) NOT NULL DEFAULT 0,
      commission_base_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      commission_type VARCHAR(10),
      commission_value NUMERIC(12,2),
      commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      referrer_kind VARCHAR(10),                -- partner (shop referral code) | member (sponsor)
      referrer_pmid BIGINT,
      referrer_regno BIGINT,
      status VARCHAR(20) NOT NULL,              -- credited | pending | failed | no_referrer | zero
      note VARCHAR(300) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      credited_at TIMESTAMP,
      CONSTRAINT uq_referral_commission_purchase UNIQUE (source, purchase_id)
    );
    ALTER TABLE dbo.commerza_referral_commissions
      ADD COLUMN IF NOT EXISTS commission_base_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_referral_commissions
      ADD COLUMN IF NOT EXISTS level INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_referral_commissions
      ALTER COLUMN referrer_kind TYPE VARCHAR(30);
    ALTER TABLE dbo.commerza_referral_commissions
      DROP CONSTRAINT IF EXISTS uq_referral_commission_purchase;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_referral_commission_purchase_level
      ON dbo.commerza_referral_commissions (source, purchase_id, level);

    CREATE TABLE IF NOT EXISTS dbo.commerza_binary_tree_nodes (
      regno BIGINT PRIMARY KEY,
      loginid VARCHAR(60) NOT NULL DEFAULT '',
      member_name VARCHAR(120) NOT NULL DEFAULT '',
      parent_regno BIGINT NOT NULL DEFAULT 0,
      side VARCHAR(1),
      package_id INTEGER,
      package_name VARCHAR(120) NOT NULL DEFAULT '',
      activated_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      is_pair_eligible BOOLEAN NOT NULL DEFAULT FALSE,
      activated_at TIMESTAMP,
      left_total INTEGER NOT NULL DEFAULT 0,
      right_total INTEGER NOT NULL DEFAULT 0,
      pending_left INTEGER NOT NULL DEFAULT 0,
      pending_right INTEGER NOT NULL DEFAULT 0,
      pending_members_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      left_carry INTEGER NOT NULL DEFAULT 0,
      right_carry INTEGER NOT NULL DEFAULT 0,
      pair_counted BOOLEAN NOT NULL DEFAULT FALSE,
      total_pairs_matched INTEGER NOT NULL DEFAULT 0,
      flushed_pairs INTEGER NOT NULL DEFAULT 0,
      total_pair_income NUMERIC(12,2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_binary_tree_nodes ADD COLUMN IF NOT EXISTS pending_left INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_binary_tree_nodes ADD COLUMN IF NOT EXISTS pending_right INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_binary_tree_nodes ADD COLUMN IF NOT EXISTS pending_members_json JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE dbo.commerza_binary_tree_nodes ADD COLUMN IF NOT EXISTS pair_counted BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE dbo.commerza_binary_tree_nodes ADD COLUMN IF NOT EXISTS flushed_pairs INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS idx_binary_tree_nodes_parent ON dbo.commerza_binary_tree_nodes (parent_regno);

    CREATE TABLE IF NOT EXISTS dbo.commerza_binary_pair_history (
      id BIGSERIAL PRIMARY KEY,
      regno BIGINT NOT NULL,
      loginid VARCHAR(60) NOT NULL DEFAULT '',
      pair_date DATE NOT NULL DEFAULT CURRENT_DATE,
      trigger_source VARCHAR(30) NOT NULL,
      trigger_purchase_id BIGINT NOT NULL,
      trigger_member_regno BIGINT NOT NULL,
      trigger_member_loginid VARCHAR(60) NOT NULL DEFAULT '',
      trigger_side VARCHAR(1) NOT NULL,
      opening_left INTEGER NOT NULL DEFAULT 0,
      opening_right INTEGER NOT NULL DEFAULT 0,
      added_left INTEGER NOT NULL DEFAULT 0,
      added_right INTEGER NOT NULL DEFAULT 0,
      total_left INTEGER NOT NULL DEFAULT 0,
      total_right INTEGER NOT NULL DEFAULT 0,
      pairs_matched INTEGER NOT NULL DEFAULT 0,
      flushed_pairs INTEGER NOT NULL DEFAULT 0,
      pair_rate NUMERIC(12,2) NOT NULL DEFAULT 200,
      pair_income NUMERIC(12,2) NOT NULL DEFAULT 0,
      closing_left_carry INTEGER NOT NULL DEFAULT 0,
      closing_right_carry INTEGER NOT NULL DEFAULT 0,
      paired_members_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      status VARCHAR(20) NOT NULL DEFAULT 'no_pair',
      note VARCHAR(300) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_binary_pair_history ADD COLUMN IF NOT EXISTS flushed_pairs INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_binary_pair_history ADD COLUMN IF NOT EXISTS paired_members_json JSONB NOT NULL DEFAULT '[]'::jsonb;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_binary_pair_history_trigger
      ON dbo.commerza_binary_pair_history (trigger_source, trigger_purchase_id, regno);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_binary_pair_history_daily
      ON dbo.commerza_binary_pair_history (regno, pair_date)
      WHERE trigger_source = 'daily_settlement';
    CREATE INDEX IF NOT EXISTS idx_binary_pair_history_regno_date
      ON dbo.commerza_binary_pair_history (regno, pair_date DESC, id DESC);

    CREATE TABLE IF NOT EXISTS dbo.commerza_binary_pair_settlements (
      id BIGSERIAL PRIMARY KEY,
      settlement_date DATE NOT NULL DEFAULT CURRENT_DATE,
      member_regno BIGINT NOT NULL,
      member_loginid VARCHAR(60) NOT NULL DEFAULT '',
      member_name VARCHAR(150) NOT NULL DEFAULT '',
      parent_regno BIGINT NOT NULL DEFAULT 0,
      parent_loginid VARCHAR(60) NOT NULL DEFAULT '',
      parent_name VARCHAR(150) NOT NULL DEFAULT '',
      matched_members_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      pairs_matched INTEGER NOT NULL DEFAULT 0,
      flushed_pairs INTEGER NOT NULL DEFAULT 0,
      total_pairs_after INTEGER NOT NULL DEFAULT 0,
      pair_rate NUMERIC(12,2) NOT NULL DEFAULT 200,
      pair_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      payout_target VARCHAR(30) NOT NULL DEFAULT 'member_wallet',
      recipient_regno BIGINT NOT NULL DEFAULT 0,
      recipient_loginid VARCHAR(60) NOT NULL DEFAULT '',
      recipient_name VARCHAR(150) NOT NULL DEFAULT '',
      remark VARCHAR(350) NOT NULL DEFAULT '',
      settled_by VARCHAR(120) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_binary_pair_settlements_member_date
      ON dbo.commerza_binary_pair_settlements (member_regno, settlement_date);
    CREATE INDEX IF NOT EXISTS idx_binary_pair_settlements_date_id
      ON dbo.commerza_binary_pair_settlements (settlement_date DESC, id DESC);

    -- Package / business types: the Package Plans tabs (backoffice) and the signup pills (partners website).
    -- area says which package table holds a type's plans; types added by admins are always 'partner'
    -- (commerza_packages.package_type = name). System rows are referenced by name in code, so they cannot be renamed.
    CREATE TABLE IF NOT EXISTS dbo.commerza_package_types (
      id SERIAL PRIMARY KEY,
      name VARCHAR(60) NOT NULL,
      area VARCHAR(30) NOT NULL DEFAULT 'partner',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      is_system BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_package_types_name ON dbo.commerza_package_types (lower(name));
    -- Partner panel menus for shops of this type (src/lib/partnerMenus.js). NULL = the type's defaults.
    ALTER TABLE dbo.commerza_package_types ADD COLUMN IF NOT EXISTS menu_keys JSONB;
    ALTER TABLE dbo.commerza_packages ADD COLUMN IF NOT EXISTS can_add_products BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS can_add_products BOOLEAN NOT NULL DEFAULT TRUE;
    INSERT INTO dbo.commerza_package_types (name, area, is_system, sort_order) VALUES
      ('Professional', 'partner', true, 1),
      ('Seller', 'partner', true, 2),
      ('Service', 'partner', true, 3),
      ('Prime Seller', 'prime_seller', true, 4),
      ('Town Franchise', 'town_franchise', true, 5)
    ON CONFLICT DO NOTHING;

    -- Business type each partner signed up as. Kept apart from portal_master.companydesc, which the partner can
    -- overwrite with a store description on the Profile page. Decides which packages the partner can see and buy.
    CREATE TABLE IF NOT EXISTS dbo.commerza_partner_business_type (
      pmid BIGINT PRIMARY KEY,
      business_type VARCHAR(60) NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    INSERT INTO dbo.commerza_partner_business_type (pmid, business_type)
    SELECT pm.pmid, t.name
    FROM portal_master pm
    JOIN dbo.commerza_package_types t ON lower(trim(pm.companydesc)) = lower(t.name)
    ON CONFLICT (pmid) DO NOTHING;

    CREATE TABLE IF NOT EXISTS dbo.commerza_master_settings (
      setting_key VARCHAR(80) PRIMARY KEY,
      value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_units (
      id SERIAL PRIMARY KEY,
      code VARCHAR(30) UNIQUE NOT NULL,
      name VARCHAR(80) NOT NULL,
      symbol VARCHAR(20) NOT NULL,
      unit_group VARCHAR(40) NOT NULL DEFAULT 'count',
      base_unit_code VARCHAR(30) NOT NULL DEFAULT '',
      conversion_factor NUMERIC(12,4) NOT NULL DEFAULT 1,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_category_units (
      id SERIAL PRIMARY KEY,
      catid BIGINT NOT NULL,
      unit_id INTEGER NOT NULL REFERENCES dbo.commerza_units(id) ON DELETE CASCADE,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE (catid, unit_id)
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_sizes (
      id SERIAL PRIMARY KEY,
      code VARCHAR(40) UNIQUE NOT NULL,
      name VARCHAR(80) NOT NULL,
      size_group VARCHAR(40) NOT NULL DEFAULT 'general',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_category_sizes (
      id SERIAL PRIMARY KEY,
      catid BIGINT NOT NULL,
      size_id INTEGER NOT NULL REFERENCES dbo.commerza_sizes(id) ON DELETE CASCADE,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE (catid, size_id)
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_category_attributes (
      id SERIAL PRIMARY KEY,
      catid BIGINT NOT NULL DEFAULT 0,
      attr_name VARCHAR(120) NOT NULL,
      input_type VARCHAR(30) NOT NULL DEFAULT 'text',
      options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_required BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_partner_wallet_tx (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL,
      wallet_type VARCHAR(20) NOT NULL DEFAULT 'income',
      tx_type VARCHAR(20) NOT NULL DEFAULT 'credit',
      category VARCHAR(40) NOT NULL DEFAULT 'referral_bonus',
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      source_pmid BIGINT,
      ref_id VARCHAR(120),
      description TEXT NOT NULL DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'completed',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE dbo.commerza_partner_wallet_tx
      ADD COLUMN IF NOT EXISTS wallet_type VARCHAR(20) NOT NULL DEFAULT 'income',
      ADD COLUMN IF NOT EXISTS ref_id VARCHAR(120);

    CREATE TABLE IF NOT EXISTS dbo.commerza_partner_topup_requests (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      payment_method VARCHAR(40) NOT NULL DEFAULT 'upi',
      transaction_ref VARCHAR(120) NOT NULL DEFAULT '',
      payment_proof_url TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      admin_remark TEXT NOT NULL DEFAULT '',
      verified_by VARCHAR(120) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_partner_withdrawals (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      payout_method VARCHAR(30) NOT NULL DEFAULT 'upi',
      account_details TEXT NOT NULL DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      admin_remark TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_partner_subscriptions (
      id SERIAL PRIMARY KEY,
      pmid BIGINT NOT NULL,
      package_id INTEGER REFERENCES dbo.commerza_packages(id) ON DELETE SET NULL,
      package_name VARCHAR(120) NOT NULL,
      duration_days INTEGER,
      bonus_days INTEGER,
      effective_days INTEGER,
      max_products INTEGER,
      local_delivery_allowed BOOLEAN,
      shiprocket_allowed BOOLEAN,
      features_json JSONB,
      list_price NUMERIC(12,2),
      offer_price NUMERIC(12,2),
      offer_started_at TIMESTAMP,
      offer_ends_at TIMESTAMP,
      amount_expected NUMERIC(10,2) NOT NULL DEFAULT 0,
      amount_paid NUMERIC(10,2) NOT NULL DEFAULT 0,
      payment_method VARCHAR(40) NOT NULL DEFAULT 'upi',
      transaction_ref VARCHAR(120) NOT NULL DEFAULT '',
      payment_proof_url TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      admin_remark TEXT NOT NULL DEFAULT '',
      verified_by VARCHAR(120) NOT NULL DEFAULT '',
      starts_at TIMESTAMP,
      expires_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS duration_days INTEGER;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS bonus_days INTEGER;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS effective_days INTEGER;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS max_products INTEGER;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS local_delivery_allowed BOOLEAN;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS shiprocket_allowed BOOLEAN;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS features_json JSONB;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS list_price NUMERIC(12,2);
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS offer_price NUMERIC(12,2);
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS offer_started_at TIMESTAMP;
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS offer_ends_at TIMESTAMP;
    -- Referral commission basis fixed at purchase (list price, or the list-price difference for an upgrade);
    -- used when the admin approves. NULL on older rows: the approval falls back to list_price.
    ALTER TABLE dbo.commerza_partner_subscriptions ADD COLUMN IF NOT EXISTS commission_base_amount NUMERIC(12,2);
    UPDATE dbo.commerza_partner_subscriptions s
    SET duration_days = COALESCE(s.duration_days, p.duration_days),
        bonus_days = COALESCE(s.bonus_days, p.bonus_days, 0),
        effective_days = COALESCE(s.effective_days, COALESCE(s.duration_days, p.duration_days) + COALESCE(s.bonus_days, p.bonus_days, 0)),
        max_products = COALESCE(s.max_products, p.max_products),
        local_delivery_allowed = COALESCE(s.local_delivery_allowed, p.local_delivery_allowed),
        shiprocket_allowed = COALESCE(s.shiprocket_allowed, p.shiprocket_allowed),
        features_json = COALESCE(s.features_json, p.features_json, '[]'::jsonb)
    FROM dbo.commerza_packages p
    WHERE s.package_id = p.id AND s.features_json IS NULL;
    UPDATE dbo.commerza_partner_subscriptions s
    SET starts_at = COALESCE(s.starts_at, s.created_at),
        expires_at = COALESCE(
          s.expires_at,
          COALESCE(s.starts_at, s.created_at) +
            (COALESCE(s.effective_days, s.duration_days, 365) || ' days')::interval
        )
    WHERE s.status = 'approved' AND s.expires_at IS NULL;

    CREATE TABLE IF NOT EXISTS dbo.commerza_shop_details (
      pmid BIGINT PRIMARY KEY,
      shop_category VARCHAR(120) NOT NULL DEFAULT '',
      gst_number VARCHAR(40) NOT NULL DEFAULT '',
      pan_number VARCHAR(30) NOT NULL DEFAULT '',
      fssai_or_license VARCHAR(80) NOT NULL DEFAULT '',
      bank_account_name VARCHAR(150) NOT NULL DEFAULT '',
      bank_account_number VARCHAR(60) NOT NULL DEFAULT '',
      bank_ifsc VARCHAR(30) NOT NULL DEFAULT '',
      upi_id VARCHAR(100) NOT NULL DEFAULT '',
      opening_time VARCHAR(20) NOT NULL DEFAULT '09:00',
      closing_time VARCHAR(20) NOT NULL DEFAULT '21:00',
      working_days VARCHAR(100) NOT NULL DEFAULT 'Mon - Sun',
      city VARCHAR(100) NOT NULL DEFAULT '',
      state VARCHAR(100) NOT NULL DEFAULT '',
      landmark VARCHAR(200) NOT NULL DEFAULT '',
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      map_address TEXT NOT NULL DEFAULT '',
      shop_logo_url TEXT NOT NULL DEFAULT '',
      shop_banner_url TEXT NOT NULL DEFAULT '',
      is_profile_completed BOOLEAN NOT NULL DEFAULT FALSE,
      block_remark TEXT NOT NULL DEFAULT '',
      kyc_mode VARCHAR(30) NOT NULL DEFAULT 'ONLINE',
      kyc_photo_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      kyc_id_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      kyc_tax_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      kyc_bank_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      kyc_profile_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      kyc_all_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      kyc_approved_at TIMESTAMP,
      kyc_remark TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS block_remark TEXT NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_mode VARCHAR(30) NOT NULL DEFAULT 'ONLINE';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_photo_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_id_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_tax_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_bank_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_profile_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_all_status VARCHAR(20) NOT NULL DEFAULT 'PENDING';
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_approved_at TIMESTAMP;
    ALTER TABLE dbo.commerza_shop_details ADD COLUMN IF NOT EXISTS kyc_remark TEXT NOT NULL DEFAULT '';

    -- ---- Franchise Courier Hub & Territory Operations ----
    CREATE TABLE IF NOT EXISTS dbo.commerza_franchises (
      id SERIAL PRIMARY KEY,
      code VARCHAR(30) UNIQUE NOT NULL,
      name VARCHAR(150) NOT NULL,
      tier VARCHAR(40) NOT NULL DEFAULT 'Town',
      status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
      owner_name VARCHAR(150) NOT NULL DEFAULT '',
      phone VARCHAR(30) NOT NULL DEFAULT '',
      email VARCHAR(150) NOT NULL DEFAULT '',
      counter_address TEXT NOT NULL DEFAULT '',
      place VARCHAR(200) NOT NULL DEFAULT '',
      pincode VARCHAR(20) NOT NULL DEFAULT '',
      facility_name VARCHAR(180) NOT NULL DEFAULT '',
      quick_delivery_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      commission_rate NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS parent_franchise_id INTEGER REFERENCES dbo.commerza_franchises(id) ON DELETE SET NULL;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS state_name VARCHAR(100) NOT NULL DEFAULT 'Kerala';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS zone_name VARCHAR(100) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS district_name VARCHAR(100) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS member_regno BIGINT;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS requested_pincode VARCHAR(20) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS package_name VARCHAR(120) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS package_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS bonus_days INTEGER;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS effective_days INTEGER;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS features_json JSONB;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) NOT NULL DEFAULT 'admin_issued';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS approval_status VARCHAR(30) NOT NULL DEFAULT 'approved';
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP;
    CREATE TABLE IF NOT EXISTS dbo.commerza_brands (
      id SERIAL PRIMARY KEY,
      catid INTEGER NOT NULL DEFAULT 0,
      name VARCHAR(120) NOT NULL,
      slug VARCHAR(140) NOT NULL DEFAULT '',
      logo_url TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_packages (
      id SERIAL PRIMARY KEY,
      code VARCHAR(40) UNIQUE NOT NULL,
      name VARCHAR(120) NOT NULL,
      price NUMERIC(12,2) NOT NULL DEFAULT 15000,
      duration_days INTEGER NOT NULL DEFAULT 365,
      bonus_days INTEGER NOT NULL DEFAULT 0,
      offer_price NUMERIC(12,2),
      offer_starts_at TIMESTAMP,
      offer_ends_at TIMESTAMP,
      commission_rate NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      quick_delivery_included BOOLEAN NOT NULL DEFAULT FALSE,
      features_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      description TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS duration_days INTEGER NOT NULL DEFAULT 365;
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS bonus_days INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS offer_price NUMERIC(12,2);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS offer_starts_at TIMESTAMP;
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS offer_ends_at TIMESTAMP;
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS features_json JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS referral_commission_type VARCHAR(10);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS referral_commission_value NUMERIC(12,2);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS generation_commission_type VARCHAR(10);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS generation_commission_value NUMERIC(12,2);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS buyer_cashback_type VARCHAR(10);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS buyer_cashback_value NUMERIC(12,2);
    -- HSN / SAC code (mandatory on Package Plans, NULL until admin sets it) and GST rate (src/lib/packageTax.js); prices include GST.
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(8);
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18;
    -- Products the Town Franchise's shop may list (mandatory on Package Plans); product N+1 asks for an upgrade.
    ALTER TABLE dbo.commerza_franchise_packages ADD COLUMN IF NOT EXISTS max_products INTEGER NOT NULL DEFAULT 25;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS package_id INTEGER REFERENCES dbo.commerza_franchise_packages(id) ON DELETE SET NULL;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS starts_at TIMESTAMP;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
    UPDATE dbo.commerza_franchises f
    SET bonus_days = COALESCE(f.bonus_days, (
          SELECT p.bonus_days FROM dbo.commerza_franchise_packages p WHERE p.id = f.package_id
        ), 0),
        effective_days = COALESCE(f.effective_days, (
          SELECT p.duration_days + p.bonus_days FROM dbo.commerza_franchise_packages p WHERE p.id = f.package_id
        ), 365),
        features_json = COALESCE(f.features_json, (
          SELECT p.features_json FROM dbo.commerza_franchise_packages p WHERE p.id = f.package_id
        ), '[]'::jsonb),
        starts_at = COALESCE(f.starts_at, f.approved_at, f.created_at),
        expires_at = COALESCE(
          f.expires_at,
          COALESCE(f.approved_at, f.created_at) +
            (COALESCE(f.effective_days, (
              SELECT p.duration_days + p.bonus_days FROM dbo.commerza_franchise_packages p WHERE p.id = f.package_id
            ), 365) || ' days')::interval
        )
    WHERE f.approval_status = 'approved' AND f.member_regno IS NOT NULL
      AND (f.expires_at IS NULL OR f.features_json IS NULL);

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_purchases (
      id SERIAL PRIMARY KEY,
      member_regno BIGINT NOT NULL,
      package_id INTEGER NOT NULL REFERENCES dbo.commerza_franchise_packages(id),
      package_code VARCHAR(40) NOT NULL,
      package_name VARCHAR(120) NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      list_price NUMERIC(12,2),
      offer_price NUMERIC(12,2),
      offer_started_at TIMESTAMP,
      offer_ends_at TIMESTAMP,
      duration_days INTEGER,
      bonus_days INTEGER,
      effective_days INTEGER,
      features_json JSONB,
      commission_rate NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      quick_delivery_included BOOLEAN NOT NULL DEFAULT FALSE,
      payment_status VARCHAR(30) NOT NULL DEFAULT 'paid_wallet',
      status VARCHAR(30) NOT NULL DEFAULT 'purchased',
      franchise_id INTEGER REFERENCES dbo.commerza_franchises(id) ON DELETE SET NULL,
      purchased_at TIMESTAMP NOT NULL DEFAULT NOW(),
      applied_at TIMESTAMP
    );
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS duration_days INTEGER;
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS bonus_days INTEGER;
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS effective_days INTEGER;
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS features_json JSONB;
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS list_price NUMERIC(12,2);
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS offer_price NUMERIC(12,2);
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS offer_started_at TIMESTAMP;
    ALTER TABLE dbo.commerza_franchise_purchases ADD COLUMN IF NOT EXISTS offer_ends_at TIMESTAMP;
    UPDATE dbo.commerza_franchise_purchases purchase
    SET duration_days = COALESCE(purchase.duration_days, pkg.duration_days),
        bonus_days = COALESCE(purchase.bonus_days, pkg.bonus_days, 0),
        effective_days = COALESCE(purchase.effective_days, COALESCE(purchase.duration_days, pkg.duration_days) + COALESCE(purchase.bonus_days, pkg.bonus_days, 0)),
        features_json = COALESCE(purchase.features_json, pkg.features_json, '[]'::jsonb)
    FROM dbo.commerza_franchise_packages pkg
    WHERE purchase.package_id = pkg.id AND purchase.features_json IS NULL;

    CREATE TABLE IF NOT EXISTS dbo.commerza_package_renewal_audit (
      id SERIAL PRIMARY KEY,
      package_type VARCHAR(30) NOT NULL,
      record_id BIGINT NOT NULL,
      old_expires_at TIMESTAMP,
      new_expires_at TIMESTAMP NOT NULL,
      extension_days INTEGER NOT NULL,
      reason VARCHAR(300) NOT NULL DEFAULT '',
      extended_by VARCHAR(120) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_pincodes (
      id SERIAL PRIMARY KEY,
      franchise_id INTEGER NOT NULL REFERENCES dbo.commerza_franchises(id) ON DELETE CASCADE,
      pincode VARCHAR(20) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      UNIQUE (franchise_id, pincode)
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_agents (
      id SERIAL PRIMARY KEY,
      franchise_id INTEGER NOT NULL REFERENCES dbo.commerza_franchises(id) ON DELETE CASCADE,
      name VARCHAR(150) NOT NULL,
      phone VARCHAR(30) NOT NULL DEFAULT '',
      vehicle_no VARCHAR(40) NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_shipments (
      id SERIAL PRIMARY KEY,
      awb VARCHAR(40) UNIQUE NOT NULL,
      order_id INTEGER REFERENCES dbo.commerza_orders(id) ON DELETE SET NULL,
      franchise_id INTEGER NOT NULL REFERENCES dbo.commerza_franchises(id) ON DELETE CASCADE,
      booking_source VARCHAR(40) NOT NULL DEFAULT 'walk_in',
      payment_mode VARCHAR(20) NOT NULL DEFAULT 'prepaid',
      sender_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      receiver_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      origin_pincode VARCHAR(20) NOT NULL DEFAULT '',
      dest_pincode VARCHAR(20) NOT NULL DEFAULT '',
      pieces INTEGER NOT NULL DEFAULT 1,
      actual_weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0.5,
      volumetric_weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0,
      chargeable_weight_kg NUMERIC(8,3) NOT NULL DEFAULT 0.5,
      declared_value NUMERIC(12,2) NOT NULL DEFAULT 0,
      contents VARCHAR(200) NOT NULL DEFAULT '',
      order_ref VARCHAR(80) NOT NULL DEFAULT '',
      is_fragile BOOLEAN NOT NULL DEFAULT FALSE,
      freight_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      cod_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      paid_by VARCHAR(30) NOT NULL DEFAULT 'unpaid',
      amount_collected NUMERIC(10,2) NOT NULL DEFAULT 0,
      payment_ref VARCHAR(100) NOT NULL DEFAULT '',
      cod_status VARCHAR(30) NOT NULL DEFAULT 'none',
      agent_id INTEGER REFERENCES dbo.commerza_franchise_agents(id) ON DELETE SET NULL,
      edd DATE,
      status VARCHAR(30) NOT NULL DEFAULT 'booked',
      is_quick BOOLEAN NOT NULL DEFAULT FALSE,
      commission_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_pickups (
      id SERIAL PRIMARY KEY,
      pickup_code VARCHAR(40) UNIQUE NOT NULL,
      franchise_id INTEGER NOT NULL REFERENCES dbo.commerza_franchises(id) ON DELETE CASCADE,
      shipment_id INTEGER REFERENCES dbo.commerza_franchise_shipments(id) ON DELETE SET NULL,
      seller_name VARCHAR(150) NOT NULL DEFAULT '',
      contact_phone VARCHAR(30) NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      pincode VARCHAR(20) NOT NULL DEFAULT '',
      slot VARCHAR(60) NOT NULL DEFAULT 'Any time',
      pickup_date DATE NOT NULL DEFAULT CURRENT_DATE,
      agent_id INTEGER REFERENCES dbo.commerza_franchise_agents(id) ON DELETE SET NULL,
      expected_pieces INTEGER NOT NULL DEFAULT 1,
      collected_pieces INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(30) NOT NULL DEFAULT 'REQUESTED',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE dbo.commerza_franchise_shipments
      ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);
    ALTER TABLE dbo.commerza_franchise_shipments
      ADD COLUMN IF NOT EXISTS delivery_proof_url TEXT;
    ALTER TABLE dbo.commerza_franchise_pickups
      ADD COLUMN IF NOT EXISTS proof_url TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_franchise_shipments_idempotency
      ON dbo.commerza_franchise_shipments (franchise_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_bags (
      id SERIAL PRIMARY KEY,
      bag_code VARCHAR(40) UNIQUE NOT NULL,
      franchise_id INTEGER NOT NULL REFERENCES dbo.commerza_franchises(id) ON DELETE CASCADE,
      direction VARCHAR(20) NOT NULL DEFAULT 'outbound',
      from_hub VARCHAR(150) NOT NULL DEFAULT '',
      to_hub VARCHAR(150) NOT NULL DEFAULT '',
      vehicle_no VARCHAR(50) NOT NULL DEFAULT '',
      seal_no VARCHAR(50) NOT NULL DEFAULT '',
      discrepancy_note TEXT NOT NULL DEFAULT '',
      status VARCHAR(30) NOT NULL DEFAULT 'OPEN',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_bag_items (
      id SERIAL PRIMARY KEY,
      bag_id INTEGER NOT NULL REFERENCES dbo.commerza_franchise_bags(id) ON DELETE CASCADE,
      shipment_id INTEGER NOT NULL REFERENCES dbo.commerza_franchise_shipments(id) ON DELETE CASCADE,
      UNIQUE (bag_id, shipment_id)
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_cod_remittances (
      id SERIAL PRIMARY KEY,
      franchise_id INTEGER NOT NULL REFERENCES dbo.commerza_franchises(id) ON DELETE CASCADE,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      reference_no VARCHAR(120) NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      remitted_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dbo.commerza_service_bookings (
      id SERIAL PRIMARY KEY,
      booking_number VARCHAR(60) UNIQUE NOT NULL,
      service_id VARCHAR(60) NOT NULL DEFAULT '',
      provider_name VARCHAR(150) NOT NULL DEFAULT '',
      provider_phone VARCHAR(40) NOT NULL DEFAULT '',
      category VARCHAR(100) NOT NULL DEFAULT '',
      sub_service VARCHAR(200) NOT NULL DEFAULT '',
      starting_price NUMERIC(10,2) NOT NULL DEFAULT 0,
      price_unit VARCHAR(60) NOT NULL DEFAULT '',
      customer_clid BIGINT,
      customer_name VARCHAR(150) NOT NULL DEFAULT '',
      customer_phone VARCHAR(40) NOT NULL DEFAULT '',
      customer_email VARCHAR(150) NOT NULL DEFAULT '',
      service_address TEXT NOT NULL DEFAULT '',
      preferred_date VARCHAR(40) NOT NULL DEFAULT '',
      time_slot VARCHAR(80) NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status VARCHAR(40) NOT NULL DEFAULT 'requested',
      last_emailed_status VARCHAR(40) NOT NULL DEFAULT '',
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ix_commerza_service_bookings_phone ON dbo.commerza_service_bookings (customer_phone);
    CREATE INDEX IF NOT EXISTS ix_commerza_service_bookings_clid ON dbo.commerza_service_bookings (customer_clid);
    ALTER TABLE dbo.commerza_franchise_shipments ADD COLUMN IF NOT EXISTS status_note VARCHAR(200) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_franchise_pickups ADD COLUMN IF NOT EXISTS status_note VARCHAR(200) NOT NULL DEFAULT '';
    ALTER TABLE dbo.commerza_franchise_cod_remittances ADD COLUMN IF NOT EXISTS shipment_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE dbo.commerza_franchise_shipments ADD COLUMN IF NOT EXISTS cod_remittance_id INTEGER;
    ALTER TABLE dbo.commerza_franchises ADD COLUMN IF NOT EXISTS reject_reason VARCHAR(300) NOT NULL DEFAULT '';
  `;
  try {
    await db.query('shopping', sql);
  } catch (e) {
    if (e && (e.code === '42501' || /must be owner/i.test(e.message))) {
      // Non-owner app roles (e.g. commerza_app) cannot ALTER/INDEX existing postgres-owned tables;
      // run each top-level statement separately and skip only privilege-denied DDL.
      const stmts = [];
      let cur = '';
      let inDollar = false;
      let inLineComment = false;
      let inSingle = false;
      for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        const next = sql[i + 1];
        if (inLineComment) {
          cur += ch;
          if (ch === '\n') inLineComment = false;
          continue;
        }
        if (!inDollar && !inSingle && ch === '-' && next === '-') {
          inLineComment = true;
          cur += '--';
          i++;
          continue;
        }
        if (!inDollar && ch === "'") {
          if (inSingle && next === "'") {
            cur += "''";
            i++;
            continue;
          }
          inSingle = !inSingle;
          cur += ch;
          continue;
        }
        if (!inSingle && ch === '$' && next === '$') {
          inDollar = !inDollar;
          cur += '$$';
          i++;
          continue;
        }
        if (ch === ';' && !inDollar && !inSingle) {
          if (cur.trim()) stmts.push(cur.trim());
          cur = '';
          continue;
        }
        cur += ch;
      }
      if (cur.trim()) stmts.push(cur.trim());
      for (const s of stmts) {
        await db.query('shopping', s).catch((err) => {
          if (!(err && (err.code === '42501' || /must be owner/i.test(err.message)))) throw err;
        });
      }
    } else {
      throw e;
    }
  }

  // One open Town Franchise purchase per member (blocks paying twice on a double click). Separate statement so old
  // duplicate rows, if any, only skip the index instead of stopping the schema setup.
  await db.query(
    'shopping',
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_franchise_purchase_open
       ON dbo.commerza_franchise_purchases (member_regno) WHERE status IN ('paying', 'purchased')`
  ).catch((e) => console.error('[commerzaSchema] ux_franchise_purchase_open not created:', e.message));

  // Backfill Unique Partner ID (referalcode) and Binary Tree parent_plid / communityside
  await db.query(
    'shopping',
    "UPDATE dbo.portal_login SET referalcode = 'CMZ-P' || pmid::text WHERE COALESCE(TRIM(referalcode), '') = '' AND pmid IS NOT NULL"
  ).catch(() => { });
  await db.query(
    'shopping',
    'UPDATE dbo.portal_login SET parent_plid = intro_plid WHERE parent_plid IS NULL AND intro_plid IS NOT NULL'
  ).catch(() => { });
  await db.query(
    'shopping',
    `WITH ranked AS (
       SELECT plid, parent_plid, ROW_NUMBER() OVER (PARTITION BY parent_plid ORDER BY plid ASC) AS rn
       FROM dbo.portal_login
       WHERE parent_plid IS NOT NULL AND COALESCE(communityside, 0) = 0
     )
     UPDATE dbo.portal_login l
     SET communityside = CASE WHEN r.rn % 2 = 1 THEN 1 ELSE 2 END
     FROM ranked r
     WHERE l.plid = r.plid`
  ).catch(() => { });

  // Seed default backend Units if empty
  const unitCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM commerza_units');
  if (!unitCount || unitCount === 0) {
    const defaultUnits = [
      ['pcs', 'Pieces (pcs)', 'pcs', 'count', '', 1, 1],
      ['pack', 'Pack', 'pack', 'pack', 'pcs', 1, 2],
      ['box', 'Box', 'box', 'pack', 'pcs', 1, 3],
      ['pair', 'Pair', 'pair', 'count', 'pcs', 2, 4],
      ['set', 'Set', 'set', 'pack', 'pcs', 1, 5],
      ['dozen', 'Dozen (12 pcs)', 'dz', 'count', 'pcs', 12, 6],
      ['kg', 'Kilogram (kg)', 'kg', 'weight', 'g', 1000, 7],
      ['g', 'Gram (g)', 'g', 'weight', 'g', 1, 8],
      ['l', 'Litre (L)', 'L', 'volume', 'ml', 1000, 9],
      ['ml', 'Millilitre (ml)', 'ml', 'volume', 'ml', 1, 10],
      ['m', 'Metre (m)', 'm', 'length', 'cm', 100, 11],
    ];
    for (const [code, name, symbol, group, base, factor, order] of defaultUnits) {
      await db.query(
        'shopping',
        `INSERT INTO commerza_units (code, name, symbol, unit_group, base_unit_code, conversion_factor, sort_order)
         VALUES (@code, @name, @symbol, @group, @base, @factor, @order)
         ON CONFLICT (code) DO NOTHING`,
        { code, name, symbol, group, base, factor, order }
      ).catch(() => { });
    }
  }

  // Seed default backend Sizes if empty
  const sizeCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM commerza_sizes');
  if (!sizeCount || sizeCount === 0) {
    const defaultSizes = [
      ['Standard', 'Standard', 'general', 1],
      ['Free Size', 'Free Size', 'general', 2],
      ['Small', 'Small', 'general', 3],
      ['Medium', 'Medium', 'general', 4],
      ['Large', 'Large', 'general', 5],
      ['XS', 'XS (Extra Small)', 'apparel', 6],
      ['S', 'S (Small)', 'apparel', 7],
      ['M', 'M (Medium)', 'apparel', 8],
      ['L', 'L (Large)', 'apparel', 9],
      ['XL', 'XL (Extra Large)', 'apparel', 10],
      ['XXL', 'XXL (2XL)', 'apparel', 11],
      ['XXXL', 'XXXL (3XL)', 'apparel', 12],
      ['28', '28', 'numeric', 13],
      ['30', '30', 'numeric', 14],
      ['32', '32', 'numeric', 15],
      ['34', '34', 'numeric', 16],
      ['36', '36', 'numeric', 17],
      ['38', '38', 'numeric', 18],
      ['40', '40', 'numeric', 19],
      ['42', '42', 'numeric', 20],
      ['UK 6', 'UK 6', 'footwear', 21],
      ['UK 7', 'UK 7', 'footwear', 22],
      ['UK 8', 'UK 8', 'footwear', 23],
      ['UK 9', 'UK 9', 'footwear', 24],
      ['UK 10', 'UK 10', 'footwear', 25],
      ['UK 11', 'UK 11', 'footwear', 26],
      ['100g', '100g', 'weight', 27],
      ['250g', '250g', 'weight', 28],
      ['500g', '500g', 'weight', 29],
      ['1kg', '1kg', 'weight', 30],
      ['2kg', '2kg', 'weight', 31],
      ['250ml', '250ml', 'volume', 32],
      ['500ml', '500ml', 'volume', 33],
      ['1L', '1L', 'volume', 34],
      ['2L', '2L', 'volume', 35],
      ['Family Pack', 'Family Pack', 'pack', 36],
      ['Combo', 'Combo', 'pack', 37],
      ['Pro', 'Pro', 'pack', 38],
      ['Deluxe', 'Deluxe', 'pack', 39],
    ];
    for (const [code, name, group, order] of defaultSizes) {
      await db.query(
        'shopping',
        `INSERT INTO commerza_sizes (code, name, size_group, sort_order)
         VALUES (@code, @name, @group, @order)
         ON CONFLICT (code) DO NOTHING`,
        { code, name, group, order }
      ).catch(() => { });
    }
  }

  // Seed starter global & category attributes if empty
  const attrCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM commerza_category_attributes');
  if (!attrCount || attrCount === 0) {
    const starterAttrs = [
      [0, 'Brand', 'text', [], true, 1],
      [0, 'Country of Origin', 'select', ['India', 'China', 'USA', 'Germany', 'Japan', 'Other'], false, 2],
      [1, 'Shelf Life / Expiry', 'text', [], false, 3],
      [1, 'Dietary Type', 'select', ['Veg', 'Non-Veg', 'Vegan'], false, 4],
      [2, 'Warranty', 'select', ['No Warranty', '6 Months', '1 Year', '2 Years'], false, 3],
      [3, 'Material / Fabric', 'select', ['Cotton', 'Polyester', 'Silk', 'Denim', 'Leather', 'Blend'], false, 3],
      [3, 'Wash Care', 'select', ['Machine Wash', 'Hand Wash', 'Dry Clean Only'], false, 4],
    ];
    for (const [catid, name, inputType, opts, req, order] of starterAttrs) {
      await db.query(
        'shopping',
        `INSERT INTO commerza_category_attributes (catid, attr_name, input_type, options_json, is_required, sort_order)
         VALUES (@catid, @name, @inputType, @opts::jsonb, @req, @order)`,
        { catid, name, inputType, opts: JSON.stringify(opts), req, order }
      ).catch(() => { });
    }
  }

  // Seed default partner packages if empty
  const pkgCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM commerza_packages');
  if (!pkgCount || pkgCount === 0) {
    const starterPackages = [
      {
        code: 'STARTER',
        name: 'Starter Shop Plan',
        description: 'Ideal for local neighbourhood shops starting online on ZzOON.',
        price: 999,
        duration_days: 365,
        max_products: 25,
        local_delivery_allowed: true,
        shiprocket_allowed: false,
        features: ['Up to 25 products', 'Local pincode & radius delivery', 'Shop verification badge', '1 year validity'],
        sort_order: 1,
      },
      {
        code: 'GROWTH',
        name: 'Growth Partner Plan',
        description: 'Best for growing sellers using both local riders and Shiprocket courier.',
        price: 2499,
        duration_days: 365,
        max_products: 200,
        local_delivery_allowed: true,
        shiprocket_allowed: true,
        features: ['Up to 200 products', 'Local delivery + Shiprocket AWB', 'Priority product approval', '1 year validity'],
        sort_order: 2,
      },
      {
        code: 'ENTERPRISE',
        name: 'Enterprise Brand Plan',
        description: 'Unlimited catalog & full pan-India logistics for established brands.',
        price: 4999,
        duration_days: 365,
        max_products: 9999,
        local_delivery_allowed: true,
        shiprocket_allowed: true,
        features: ['Unlimited products (9999)', 'Local + Shiprocket + Bulk support', 'Dedicated account support', '1 year validity'],
        sort_order: 3,
      },
    ];
    for (const p of starterPackages) {
      await db.query(
        'shopping',
        `INSERT INTO commerza_packages (code, name, description, price, duration_days, max_products, local_delivery_allowed, shiprocket_allowed, features_json, sort_order)
         VALUES (@code, @name, @description, @price, @duration_days, @max_products, @local, @sr, @features::jsonb, @sort)
         ON CONFLICT (code) DO NOTHING`,
        {
          code: p.code,
          name: p.name,
          description: p.description,
          price: p.price,
          duration_days: p.duration_days,
          max_products: p.max_products,
          local: p.local_delivery_allowed,
          sr: p.shiprocket_allowed,
          features: JSON.stringify(p.features),
          sort: p.sort_order,
        }
      );
    }
  }

  // Seed starter group categories, categories, and subcategories if empty
  const grpCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM tbl_categorygroupmaster');
  if (!grpCount || grpCount === 0) {
    const starterGroups = [
      [1, 'Food & Daily Essentials'],
      [2, 'Electronics & Appliances'],
      [3, 'Fashion & Lifestyle'],
      [4, 'Home & Personal Care'],
    ];
    for (const [gmid, groupname] of starterGroups) {
      await db.query(
        'shopping',
        'INSERT INTO tbl_categorygroupmaster (gmid, groupname, status) VALUES (@gmid, @groupname, 1) ON CONFLICT DO NOTHING',
        { gmid, groupname }
      ).catch(() => { });
    }
  }

  const catCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM product_category');
  if (!catCount || catCount === 0) {
    const starterCats = [
      [1, 'Groceries & Essentials', 1],
      [2, 'Electronics & Accessories', 2],
      [3, 'Fashion & Apparel', 3],
      [4, 'Home & Kitchen', 4],
      [5, 'Beauty & Personal Care', 4],
      [6, 'Health & Wellness', 1],
    ];
    for (const [catid, catname, gmid] of starterCats) {
      await db.query(
        'shopping',
        'INSERT INTO product_category (catid, catname, catactive, gmid) VALUES (@catid, @catname, true, @gmid) ON CONFLICT DO NOTHING',
        { catid, catname, gmid }
      ).catch(() => { });
    }
  } else {
    // Link existing starter categories to a group if gmid is null
    await db.query('shopping', 'UPDATE product_category SET gmid = 1 WHERE gmid IS NULL AND catid IN (1, 6)').catch(() => { });
    await db.query('shopping', 'UPDATE product_category SET gmid = 2 WHERE gmid IS NULL AND catid = 2').catch(() => { });
    await db.query('shopping', 'UPDATE product_category SET gmid = 3 WHERE gmid IS NULL AND catid = 3').catch(() => { });
    await db.query('shopping', 'UPDATE product_category SET gmid = 4 WHERE gmid IS NULL AND catid IN (4, 5)').catch(() => { });
  }

  const subCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM product_subcategory');
  if (!subCount || subCount === 0) {
    const starterSubs = [
      [1, 'Fresh Produce & Dairy', 1],
      [2, 'Beverages & Snacks', 1],
      [3, 'Smartphones & Tablets', 2],
      [4, 'Audio & Accessories', 2],
      [5, "Men's Clothing", 3],
      [6, "Women's Clothing", 3],
      [7, 'Kitchen Appliances', 4],
      [8, 'Skincare & Grooming', 5],
      [9, 'Vitamins & Supplements', 6],
    ];
    for (const [scatid, scatname, catid] of starterSubs) {
      await db.query(
        'shopping',
        'INSERT INTO product_subcategory (scatid, scatname, scatactive, catid) VALUES (@scatid, @scatname, true, @catid) ON CONFLICT DO NOTHING',
        { scatid, scatname, catid }
      ).catch(() => { });
    }
  }
  // Seed starter demo Franchise (FRN0011) if empty
  const frCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM dbo.commerza_franchises');
  if (!frCount || frCount === 0) {
    const pwHash = hashStaffPassword('Password@123');
    const fr = await db.queryOne(
      'shopping',
      `INSERT INTO dbo.commerza_franchises
        (code, name, tier, status, owner_name, phone, email, counter_address, place, pincode, facility_name, quick_delivery_enabled, commission_rate, password_hash)
       VALUES
        ('FRN0011', 'FR Like Valanchery', 'Town', 'ACTIVE', 'Husna', '8113840750', 'valanchery@commerzaa.com',
         'Opp: Valanchery Post Office, Calicut road', 'Valanchery, Tirur, Malappuram, Kerala', '676552',
         'FR Like Valanchery Delivery Centre', false, 10.00, @pwHash)
       RETURNING id`,
      { pwHash }
    );
    if (fr?.id) {
      await db.query(
        'shopping',
        `INSERT INTO dbo.commerza_franchise_pincodes (franchise_id, pincode) VALUES (@fid, '676552'), (@fid, '676519') ON CONFLICT DO NOTHING`,
        { fid: fr.id }
      );
      const ag = await db.queryOne(
        'shopping',
        `INSERT INTO dbo.commerza_franchise_agents (franchise_id, name, phone, vehicle_no)
         VALUES (@fid, 'Saleem', '9847011223', 'KL-55-AB-1234') RETURNING id`,
        { fid: fr.id }
      );
      const sh1 = await db.queryOne(
        'shopping',
        `INSERT INTO dbo.commerza_franchise_shipments
          (awb, franchise_id, booking_source, payment_mode, sender_json, receiver_json, origin_pincode, dest_pincode,
           pieces, actual_weight_kg, chargeable_weight_kg, declared_value, contents, freight_amount, cod_amount, status, edd)
         VALUES
          ('CG260928944443', @fid, 'seller', 'prepaid',
           '{"name":"Saleem Store","phone":"8589944496","address":"Opp: Valanchery Post Office, Calicut road"}'::jsonb,
           '{"name":"Husna","phone":"8113840750","address":"233/18, Kavumpuram, Near High School"}'::jsonb,
           '676552', '676552', 1, 0.5, 0.5, 650, 'Herbal Care Pack', 60, 0, 'picked_up', CURRENT_DATE + 2)
         RETURNING id`,
        { fid: fr.id }
      );
      const sh2 = await db.queryOne(
        'shopping',
        `INSERT INTO dbo.commerza_franchise_shipments
          (awb, franchise_id, booking_source, payment_mode, sender_json, receiver_json, origin_pincode, dest_pincode,
           pieces, actual_weight_kg, chargeable_weight_kg, declared_value, contents, freight_amount, cod_amount, status, edd, is_quick)
         VALUES
          ('CG260928761765', @fid, 'seller', 'cod',
           '{"name":"Deepthi","phone":"9544230118","address":"Valanchery, Moochikkal, Malappuram"}'::jsonb,
           '{"name":"Najiya","phone":"9895112233","address":"12345, Moochikkal, Valanchery"}'::jsonb,
           '676552', '676552', 1, 0.8, 0.8, 1200, 'Grocery Box', 75, 1200, 'booked', CURRENT_DATE, true)
         RETURNING id`,
        { fid: fr.id }
      );
      if (sh1?.id) {
        await db.query(
          'shopping',
          `INSERT INTO dbo.commerza_franchise_pickups
            (pickup_code, franchise_id, shipment_id, seller_name, contact_phone, address, pincode, slot, agent_id, expected_pieces, collected_pieces, status)
           VALUES
            ('PK26092841875', @fid, @sh1, 'Saleem Store', '8589944496', 'Opp: Valanchery Post Office, Calicut road, Valanchery', '676552', 'Any time', @ag, 1, 1, 'COMPLETED')`,
          { fid: fr.id, sh1: sh1.id, ag: ag?.id || null }
        );
      }
      if (sh2?.id) {
        await db.query(
          'shopping',
          `INSERT INTO dbo.commerza_franchise_pickups
            (pickup_code, franchise_id, shipment_id, seller_name, contact_phone, address, pincode, slot, expected_pieces, collected_pieces, status)
           VALUES
            ('PK26092807871', @fid, @sh2, 'Deepthi', '9544230118', 'Valanchery, Moochikkal, Valanchery, Malappuram', '676552', 'Any time', 1, 0, 'REQUESTED')`,
          { fid: fr.id, sh2: sh2.id }
        );
      }
    }
  }

  // Seed starter Kerala State -> Zonal -> District hierarchy and link FRN0011
  const stateExists = await db.scalar('shopping', "SELECT 1 FROM dbo.commerza_franchises WHERE tier = 'State' LIMIT 1");
  if (!stateExists) {
    const pwHash = hashStaffPassword('Password@123');
    const st = await db.queryOne(
      'shopping',
      `INSERT INTO dbo.commerza_franchises
        (code, name, tier, status, place, state_name, facility_name, commission_rate, password_hash)
       VALUES
        ('FR-KL', 'Kerala State Franchise', 'State', 'ACTIVE', 'Kerala', 'Kerala', 'Kerala State HQ', 2.00, @pwHash)
       ON CONFLICT (code) DO UPDATE SET tier = 'State', state_name = 'Kerala'
       RETURNING id`,
      { pwHash }
    );
    const zn = await db.queryOne(
      'shopping',
      `INSERT INTO dbo.commerza_franchises
        (code, name, tier, status, parent_franchise_id, place, state_name, zone_name, facility_name, commission_rate, password_hash)
       VALUES
        ('FRZ-KL-N', 'North Kerala Zonal Hub', 'Zonal', 'ACTIVE', @pid, 'Malappuram & Kozhikode Zone', 'Kerala', 'North Kerala', 'North Kerala Zonal Hub', 3.00, @pwHash)
       ON CONFLICT (code) DO UPDATE SET parent_franchise_id = @pid, tier = 'Zonal', zone_name = 'North Kerala'
       RETURNING id`,
      { pid: st?.id || null, pwHash }
    );
    const dist = await db.queryOne(
      'shopping',
      `INSERT INTO dbo.commerza_franchises
        (code, name, tier, status, parent_franchise_id, place, state_name, zone_name, district_name, facility_name, commission_rate, password_hash)
       VALUES
        ('FRD-MLP', 'Malappuram District Hub', 'District', 'ACTIVE', @pid, 'Malappuram, Kerala', 'Kerala', 'North Kerala', 'Malappuram', 'Malappuram District Hub', 5.00, @pwHash)
       ON CONFLICT (code) DO UPDATE SET parent_franchise_id = @pid, tier = 'District', district_name = 'Malappuram'
       RETURNING id`,
      { pid: zn?.id || null, pwHash }
    );
    if (dist?.id) {
      await db.exec(
        'shopping',
        `UPDATE dbo.commerza_franchises
         SET parent_franchise_id = COALESCE(parent_franchise_id, @did),
             state_name = COALESCE(NULLIF(state_name, ''), 'Kerala'),
             zone_name = COALESCE(NULLIF(zone_name, ''), 'North Kerala'),
             district_name = COALESCE(NULLIF(district_name, ''), 'Malappuram')
         WHERE code = 'FRN0011'`,
        { did: dist.id }
      );
    }
  }

  // Seed category-scoped brands idempotently if empty
  const brandCount = await db.scalar('shopping', 'SELECT COUNT(*)::int FROM dbo.commerza_brands');
  if (!brandCount || brandCount === 0) {
    const starterBrands = [
      [0, 'Generic / Unbranded', 'generic'],
      [0, 'Commerzaa Essentials', 'commerzaa-essentials'],
      [1, 'Tata Consumer', 'tata-consumer'],
      [1, 'Organic India', 'organic-india'],
      [1, 'Aashirvaad', 'aashirvaad'],
      [2, 'Samsung', 'samsung'],
      [2, 'Boat', 'boat'],
      [2, 'Philips', 'philips'],
      [2, 'Apple', 'apple'],
      [3, 'Allen Solly', 'allen-solly'],
      [3, 'Fabindia', 'fabindia'],
      [3, 'Bata', 'bata'],
      [4, 'Prestige', 'prestige'],
      [4, 'Milton', 'milton'],
      [5, 'Himalaya', 'himalaya'],
      [5, 'Mamaearth', 'mamaearth'],
      [6, 'Dabur', 'dabur'],
      [6, 'Kottakkal Arya Vaidya Sala', 'kottakkal-avs'],
    ];
    for (const [catid, name, slug] of starterBrands) {
      await db.query(
        'shopping',
        'INSERT INTO dbo.commerza_brands (catid, name, slug) VALUES (@catid, @name, @slug)',
        { catid, name, slug }
      ).catch(() => { });
    }
  }

  // Seed Town Franchise packages idempotently
  await db.query(
    'shopping',
    `INSERT INTO dbo.commerza_franchise_packages (code, name, price, commission_rate, quick_delivery_included, description)
     VALUES
      ('TOWN_STARTER', 'Town Franchise Starter', 9999, 8.00, false, 'Entry-level Town Franchise for 1 assigned pincode. Manage Prime Sellers by category & local Shops.'),
      ('TOWN_STD', 'Town Franchise Standard', 15000, 10.00, false, 'Manage Prime Sellers by category, Shops, Pickups & COD in your assigned Town pincode.'),
      ('TOWN_PRO', 'Town Franchise Pro + Quick', 25000, 12.00, true, 'Includes Quick Delivery dispatch, Prime Seller trade-table meetings & priority hub support.'),
      ('TOWN_ELITE', 'Town Franchise Elite Multi-Pin', 45000, 15.00, true, 'Multi-pincode Town Hub with Quick Delivery fleet, Trade-Table Meetings & priority district hub support.')
     ON CONFLICT (code) DO NOTHING`
  );

  await db.exec(
    'affiliate',
    `
    ALTER TABLE dbo.member_master
      ADD COLUMN IF NOT EXISTS is_customer BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE dbo.member_master
      ADD COLUMN IF NOT EXISTS customer_since TIMESTAMPTZ;
    `
  ).catch(() => { });

  initialized = true;
}

module.exports = { ensureCommerzaSchema };
