'use strict';
/**
 * Prime Seller trade-table meetings.
 *
 *   Franchise  schedules offline meetings (venue, date, start/end time, meeting type) and, when a meeting ends,
 *              generates a short attendance code (also given as a QR payload) for the partners in the room.
 *   Partner    signed up as "Prime Seller" with a state + city (city code). Sees the meetings in scope:
 *                PRIME       -> meetings in the partner's own state  (trade table: state)
 *                PRIME_PLUS  -> meetings anywhere in India           (trade table: India)
 *              Scans / types the code and records two descriptions (previous meeting benefit, today's expected profit).
 *   Admin      sees every attendance with both descriptions (backoffice).
 *   Franchise  sees who scanned in, never the descriptions.
 *
 * Tables live in the shopping DB (dbo), next to the other commerza_* extension tables. Meeting types are rows in
 * dbo.commerza_meeting_types, so new types can be added in the database without a code change.
 */
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const db = require('../db');
const config = require('../config');

const DB = 'shopping';

const PRIME_LEVELS = {
  PRIME: { label: 'Prime Seller', scope: 'state', scopeLabel: 'Trade tables in your state' },
  PRIME_PLUS: { label: 'Prime Plus Seller', scope: 'india', scopeLabel: 'Trade tables across India' },
};

const ATTENDANCE_TYPES = { regular: 'Regular', invitee: 'Invitee' };

const MEETING_STATUSES = ['scheduled', 'completed', 'cancelled'];

/** Minutes an attendance code stays valid after the franchise generates it. */
const CODE_VALID_MINUTES = Math.max(5, parseInt(process.env.MEETING_CODE_VALID_MINUTES, 10) || 30);

/** Prefix of the QR payload: "CMZMEET|<meetingId>|<code>". */
const QR_PREFIX = 'CMZMEET';

let ready = null;

function ensurePrimeMeetingSchema() {
  if (!ready) {
    ready = db.query(DB, `
      CREATE SCHEMA IF NOT EXISTS dbo;

      CREATE TABLE IF NOT EXISTS dbo.commerza_meeting_types (
        id SERIAL PRIMARY KEY,
        code VARCHAR(40) UNIQUE NOT NULL,
        name VARCHAR(80) NOT NULL,
        description VARCHAR(255) NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      INSERT INTO dbo.commerza_meeting_types (code, name, description, sort_order) VALUES
        ('TOWN', 'Town', 'Partners of one town meet', 1),
        ('TOWN_TO_TOWN', 'Town to Town', 'Partners of two or more towns meet', 2),
        ('DISTRICT_TO_DISTRICT', 'District to District', 'Partners of two or more districts meet', 3),
        ('STATE_TO_STATE', 'State to State', 'Partners of two or more states meet', 4)
      ON CONFLICT (code) DO NOTHING;

      CREATE TABLE IF NOT EXISTS dbo.commerza_partner_prime (
        pmid BIGINT PRIMARY KEY,
        prime_level VARCHAR(20) NOT NULL DEFAULT 'PRIME',
        sid INTEGER NOT NULL,
        state_name VARCHAR(120) NOT NULL DEFAULT '',
        ctid_col INTEGER NOT NULL,
        city_name VARCHAR(120) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_meetings (
        id SERIAL PRIMARY KEY,
        franchise_did BIGINT NOT NULL,
        franchise_name VARCHAR(150) NOT NULL DEFAULT '',
        franchise_email VARCHAR(150) NOT NULL DEFAULT '',
        meeting_type_id INTEGER NOT NULL REFERENCES dbo.commerza_meeting_types(id),
        title VARCHAR(150) NOT NULL,
        agenda TEXT NOT NULL DEFAULT '',
        mode VARCHAR(20) NOT NULL DEFAULT 'offline',
        venue_name VARCHAR(150) NOT NULL,
        venue_address VARCHAR(400) NOT NULL,
        landmark VARCHAR(150) NOT NULL DEFAULT '',
        sid INTEGER NOT NULL,
        state_name VARCHAR(120) NOT NULL DEFAULT '',
        ctid_col INTEGER NOT NULL,
        city_name VARCHAR(120) NOT NULL DEFAULT '',
        meeting_date DATE NOT NULL,
        start_time TIME NOT NULL,
        end_time TIME NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'scheduled',
        attendance_code VARCHAR(12),
        code_generated_at TIMESTAMP,
        code_expires_at TIMESTAMP,
        ended_at TIMESTAMP,
        cancel_reason VARCHAR(300) NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        CONSTRAINT commerza_franchise_meetings_offline CHECK (mode = 'offline'),
        CONSTRAINT commerza_franchise_meetings_time CHECK (end_time > start_time)
      );
      CREATE INDEX IF NOT EXISTS ix_cfm_date ON dbo.commerza_franchise_meetings (meeting_date);
      CREATE INDEX IF NOT EXISTS ix_cfm_franchise ON dbo.commerza_franchise_meetings (franchise_did);
      CREATE INDEX IF NOT EXISTS ix_cfm_code ON dbo.commerza_franchise_meetings (attendance_code);

      CREATE TABLE IF NOT EXISTS dbo.commerza_meeting_attendance (
        id SERIAL PRIMARY KEY,
        meeting_id INTEGER NOT NULL REFERENCES dbo.commerza_franchise_meetings(id) ON DELETE CASCADE,
        pmid BIGINT NOT NULL,
        plid BIGINT NOT NULL,
        partner_name VARCHAR(150) NOT NULL DEFAULT '',
        partner_login VARCHAR(120) NOT NULL DEFAULT '',
        partner_email VARCHAR(150) NOT NULL DEFAULT '',
        partner_phone VARCHAR(40) NOT NULL DEFAULT '',
        partner_city VARCHAR(120) NOT NULL DEFAULT '',
        prime_level VARCHAR(20) NOT NULL DEFAULT 'PRIME',
        attendance_type VARCHAR(20) NOT NULL DEFAULT 'regular',
        previous_meeting_benefit TEXT NOT NULL,
        today_expected_profit TEXT NOT NULL,
        scanned_via VARCHAR(10) NOT NULL DEFAULT 'code',
        scanned_at TIMESTAMP NOT NULL DEFAULT NOW(),
        admin_mail_sent BOOLEAN NOT NULL DEFAULT FALSE,
        franchise_mail_sent BOOLEAN NOT NULL DEFAULT FALSE,
        CONSTRAINT uq_meeting_attendance UNIQUE (meeting_id, pmid)
      );
      CREATE INDEX IF NOT EXISTS ix_cma_pmid ON dbo.commerza_meeting_attendance (pmid);

      -- Prime Seller business categories (admin managed). One partner per category per pincode.
      CREATE TABLE IF NOT EXISTS dbo.commerza_prime_categories (
        id SERIAL PRIMARY KEY,
        name VARCHAR(80) NOT NULL,
        description VARCHAR(255) NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_prime_category_name ON dbo.commerza_prime_categories (lower(name));
      INSERT INTO dbo.commerza_prime_categories (name, sort_order) VALUES
        ('Jewellery', 1), ('Food Management', 2), ('Hotel', 3), ('Event Management', 4)
      ON CONFLICT DO NOTHING;

      -- Prime record: pincode + category, and admin approval (pending -> approved | rejected).
      -- Rows from before approval existed default to approved.
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS pincode VARCHAR(6);
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES dbo.commerza_prime_categories(id);
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'approved';
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS reject_reason VARCHAR(300) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP;
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS reviewed_by VARCHAR(120) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS bonus_days INTEGER;
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS effective_days INTEGER;
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS features_json JSONB;
      ALTER TABLE dbo.commerza_partner_prime ALTER COLUMN ctid_col DROP NOT NULL;
      CREATE TABLE IF NOT EXISTS dbo.commerza_prime_packages (
        id SERIAL PRIMARY KEY,
        code VARCHAR(40) UNIQUE NOT NULL,
        name VARCHAR(120) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        price NUMERIC(12,2) NOT NULL DEFAULT 0,
        duration_days INTEGER NOT NULL DEFAULT 365,
        bonus_days INTEGER NOT NULL DEFAULT 0,
        offer_price NUMERIC(12,2),
        offer_starts_at TIMESTAMP,
        offer_ends_at TIMESTAMP,
        features_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS bonus_days INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS offer_price NUMERIC(12,2);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS offer_starts_at TIMESTAMP;
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS offer_ends_at TIMESTAMP;
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS features_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS referral_commission_type VARCHAR(10);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS referral_commission_value NUMERIC(12,2);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS generation_commission_type VARCHAR(10);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS generation_commission_value NUMERIC(12,2);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS buyer_cashback_type VARCHAR(10);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS buyer_cashback_value NUMERIC(12,2);
      -- HSN / SAC code (mandatory on Package Plans, NULL until admin sets it) and GST rate (src/lib/packageTax.js); prices include GST.
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(8);
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18;
      -- Products the Prime Seller's shop may list (mandatory on Package Plans); product N+1 asks for an upgrade.
      ALTER TABLE dbo.commerza_prime_packages ADD COLUMN IF NOT EXISTS max_products INTEGER NOT NULL DEFAULT 25;
      INSERT INTO dbo.commerza_prime_packages (code, name, description, price, duration_days, sort_order) VALUES
        ('PRIME-ANNUAL', 'Prime Seller Annual', 'Annual Prime Seller access with state-level meeting access.', 4999, 365, 1),
        ('PRIME-PLUS-ANNUAL', 'Prime Plus Annual', 'Annual Prime Plus access with meeting access across India.', 9999, 365, 2)
      ON CONFLICT (code) DO NOTHING;
      -- Prime levels offered at partner signup. The code decides meeting scope in prime-meetings.js
      -- (PRIME = own state, PRIME_PLUS = all India), so rows are switched on/off, not re-coded.
      CREATE TABLE IF NOT EXISTS dbo.commerza_prime_levels (
        code VARCHAR(20) PRIMARY KEY,
        label VARCHAR(80) NOT NULL,
        hint VARCHAR(160) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO dbo.commerza_prime_levels (code, label, hint, sort_order) VALUES
        ('PRIME', 'Prime Seller', 'Trade tables in your state', 1),
        ('PRIME_PLUS', 'Prime Plus Seller', 'Trade tables across India', 2)
      ON CONFLICT (code) DO NOTHING;
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS package_id INTEGER REFERENCES dbo.commerza_prime_packages(id) ON DELETE SET NULL;
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS starts_at TIMESTAMP;
      ALTER TABLE dbo.commerza_partner_prime ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;

      CREATE UNIQUE INDEX IF NOT EXISTS uq_prime_pincode_category ON dbo.commerza_partner_prime (pincode, category_id)
        WHERE status IN ('pending', 'approved') AND pincode IS NOT NULL AND category_id IS NOT NULL;

      -- Package payment collected by admin when approving a Prime Seller registration.
      CREATE TABLE IF NOT EXISTS dbo.commerza_prime_payments (
        id SERIAL PRIMARY KEY,
        pmid BIGINT NOT NULL,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        payment_mode VARCHAR(20) NOT NULL,
        reference_no VARCHAR(80) NOT NULL DEFAULT '',
        paid_on DATE NOT NULL,
        notes VARCHAR(300) NOT NULL DEFAULT '',
        collected_by VARCHAR(120) NOT NULL DEFAULT '',
        package_id INTEGER REFERENCES dbo.commerza_prime_packages(id) ON DELETE SET NULL,
        list_price NUMERIC(12,2),
        offer_price NUMERIC(12,2),
        offer_started_at TIMESTAMP,
        offer_ends_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS package_id INTEGER REFERENCES dbo.commerza_prime_packages(id) ON DELETE SET NULL;
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS list_price NUMERIC(12,2);
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS offer_price NUMERIC(12,2);
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS offer_started_at TIMESTAMP;
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS offer_ends_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS ix_cpp_pmid ON dbo.commerza_prime_payments (pmid);

      -- Meeting pincode: a partner can use (attend) meetings only in pincodes they have access to.
      ALTER TABLE dbo.commerza_franchise_meetings ADD COLUMN IF NOT EXISTS pincode VARCHAR(6);
      -- A meeting can be open to several pincodes: stored comma-separated ("676307,676101").
      ALTER TABLE dbo.commerza_franchise_meetings ALTER COLUMN pincode TYPE TEXT;
      ALTER TABLE dbo.commerza_franchise_meetings ADD COLUMN IF NOT EXISTS meeting_code VARCHAR(12);
      UPDATE dbo.commerza_franchise_meetings SET meeting_code = attendance_code WHERE meeting_code IS NULL AND attendance_code IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ix_cfm_pincode ON dbo.commerza_franchise_meetings (pincode);
      -- When the "today" reminder went to the Prime Sellers (lib/meetingNotifications.js); NULL = still to send.
      ALTER TABLE dbo.commerza_franchise_meetings ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMP;

      -- Extra pincodes a Prime partner asked for (own registration pincode is always allowed). Admin approves.
      CREATE TABLE IF NOT EXISTS dbo.commerza_prime_pincode_access (
        id SERIAL PRIMARY KEY,
        pmid BIGINT NOT NULL,
        pincode VARCHAR(6) NOT NULL,
        place VARCHAR(200) NOT NULL DEFAULT '',
        state_name VARCHAR(120) NOT NULL DEFAULT '',
        reason VARCHAR(300) NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        reject_reason VARCHAR(300) NOT NULL DEFAULT '',
        requested_at TIMESTAMP NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMP,
        reviewed_by VARCHAR(120) NOT NULL DEFAULT '',
        CONSTRAINT uq_prime_pincode_access UNIQUE (pmid, pincode)
      );
      CREATE INDEX IF NOT EXISTS ix_cppa_status ON dbo.commerza_prime_pincode_access (status);

      -- A payment is for the registration package or for access to an extra pincode.
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS purpose VARCHAR(20) NOT NULL DEFAULT 'registration';
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS access_id INTEGER;
      ALTER TABLE dbo.commerza_prime_payments ADD COLUMN IF NOT EXISTS pincode VARCHAR(6);
      CREATE INDEX IF NOT EXISTS ix_cpp_access ON dbo.commerza_prime_payments (access_id);
      UPDATE dbo.commerza_partner_prime p
      SET package_id = COALESCE(p.package_id, (
            SELECT x.package_id FROM dbo.commerza_prime_payments x
            WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
          )),
          bonus_days = COALESCE(p.bonus_days, (
            SELECT pkg.bonus_days FROM dbo.commerza_prime_packages pkg
            WHERE pkg.id = COALESCE(p.package_id, (
              SELECT x.package_id FROM dbo.commerza_prime_payments x
              WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
            ))
          ), 0),
          effective_days = COALESCE(p.effective_days, (
            SELECT pkg.duration_days + pkg.bonus_days FROM dbo.commerza_prime_packages pkg
            WHERE pkg.id = COALESCE(p.package_id, (
              SELECT x.package_id FROM dbo.commerza_prime_payments x
              WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
            ))
          ), 365),
          features_json = COALESCE(p.features_json, (
            SELECT pkg.features_json FROM dbo.commerza_prime_packages pkg
            WHERE pkg.id = COALESCE(p.package_id, (
              SELECT x.package_id FROM dbo.commerza_prime_payments x
              WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
            ))
          ), '[]'::jsonb),
          starts_at = COALESCE(p.starts_at, (
            SELECT x.created_at FROM dbo.commerza_prime_payments x
            WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
          ), p.created_at),
          expires_at = COALESCE(
            p.expires_at,
            COALESCE((
              SELECT x.created_at FROM dbo.commerza_prime_payments x
              WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
            ), p.created_at) + (
              COALESCE(p.effective_days, (
                SELECT pkg.duration_days + pkg.bonus_days FROM dbo.commerza_prime_packages pkg
                WHERE pkg.id = COALESCE(p.package_id, (
                  SELECT x.package_id FROM dbo.commerza_prime_payments x
                  WHERE x.pmid = p.pmid AND x.purpose = 'registration' ORDER BY x.id DESC LIMIT 1
                ))
              ), 365) || ' days'
            )::interval
          )
      WHERE p.status = 'approved' AND (p.expires_at IS NULL OR p.features_json IS NULL);
    `).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      ready = null;
      throw e;
    });
  }
  return ready;
}

const PRIME_STATUSES = ['pending', 'approved', 'rejected'];

/** How admin collected the Prime Seller package payment. */
const PAYMENT_MODES = { cash: 'Cash', upi: 'UPI', bank_transfer: 'Bank transfer', cheque: 'Cheque', card: 'Card' };

function primeOut(row) {
  const level = PRIME_LEVELS[row.prime_level] ? row.prime_level : 'PRIME';
  return {
    pmid: Number(row.pmid),
    primeLevel: level,
    label: PRIME_LEVELS[level].label,
    scope: PRIME_LEVELS[level].scope,
    scopeLabel: PRIME_LEVELS[level].scopeLabel,
    stateId: Number(row.sid),
    stateName: row.state_name,
    cityId: row.ctid_col == null ? 0 : Number(row.ctid_col),
    cityName: row.city_name || '',
    pincode: row.pincode || '',
    categoryId: row.category_id == null ? 0 : Number(row.category_id),
    categoryName: row.category_name || '',
    status: row.status,
    rejectReason: row.reject_reason || '',
    packageId: row.package_id == null ? null : Number(row.package_id),
    startsAt: row.starts_at || null,
    expiresAt: row.expires_at || null,
    bonusDays: Number(row.bonus_days || 0),
    effectiveDays: Number(row.effective_days || 0),
    features: row.features_json || [],
  };
}

const PRIME_SELECT = `SELECT p.*, c.name AS category_name
  FROM commerza_partner_prime p LEFT JOIN commerza_prime_categories c ON c.id = p.category_id`;

/** The partner's approved Prime record, or null (not a Prime Seller, or still waiting for admin approval). */
async function getPartnerPrime(pmid) {
  await ensurePrimeMeetingSchema();
  const row = await db.queryOne(DB, `${PRIME_SELECT} WHERE p.pmid = @pmid AND p.is_active = true AND p.status = 'approved' AND (p.expires_at IS NULL OR p.expires_at > NOW())`, { pmid });
  return row ? primeOut(row) : null;
}

/** The partner's Prime application in any status (pending / approved / rejected), or null. */
async function getPartnerPrimeApplication(pmid) {
  await ensurePrimeMeetingSchema();
  const row = await db.queryOne(DB, `${PRIME_SELECT} WHERE p.pmid = @pmid AND p.is_active = true`, { pmid });
  return row ? primeOut(row) : null;
}

/**
 * Indian pincode -> state, from the postal circle prefix (first 3 digits where a circle splits, else first 2).
 * Only the state is needed: it decides which trade tables a Prime (state-level) partner sees.
 */
const PIN3 = {
  160: 'Chandigarh', 194: 'Ladakh', 403: 'Goa', 396: 'Dadra and Nagar Haveli and Daman and Diu',
  605: 'Puducherry', 609: 'Puducherry', 533: 'Puducherry', 673: 'Kerala', 682: 'Kerala', 737: 'Sikkim', 744: 'Andaman and Nicobar Islands',
  790: 'Arunachal Pradesh', 791: 'Arunachal Pradesh', 792: 'Arunachal Pradesh', 793: 'Meghalaya', 794: 'Meghalaya',
  795: 'Manipur', 796: 'Mizoram', 797: 'Nagaland', 798: 'Nagaland', 799: 'Tripura',
  244: 'Uttar Pradesh', 246: 'Uttarakhand', 247: 'Uttarakhand', 248: 'Uttarakhand', 249: 'Uttarakhand', 262: 'Uttarakhand', 263: 'Uttarakhand',
  814: 'Jharkhand', 815: 'Jharkhand', 816: 'Jharkhand', 822: 'Jharkhand', 825: 'Jharkhand', 826: 'Jharkhand', 827: 'Jharkhand',
  828: 'Jharkhand', 829: 'Jharkhand', 831: 'Jharkhand', 832: 'Jharkhand', 833: 'Jharkhand', 834: 'Jharkhand', 835: 'Jharkhand',
};
const PIN2 = {
  11: 'Delhi', 12: 'Haryana', 13: 'Haryana', 14: 'Punjab', 15: 'Punjab', 16: 'Punjab', 17: 'Himachal Pradesh',
  18: 'Jammu and Kashmir', 19: 'Jammu and Kashmir',
  20: 'Uttar Pradesh', 21: 'Uttar Pradesh', 22: 'Uttar Pradesh', 23: 'Uttar Pradesh', 24: 'Uttar Pradesh',
  25: 'Uttar Pradesh', 26: 'Uttar Pradesh', 27: 'Uttar Pradesh', 28: 'Uttar Pradesh',
  30: 'Rajasthan', 31: 'Rajasthan', 32: 'Rajasthan', 33: 'Rajasthan', 34: 'Rajasthan',
  36: 'Gujarat', 37: 'Gujarat', 38: 'Gujarat', 39: 'Gujarat',
  40: 'Maharashtra', 41: 'Maharashtra', 42: 'Maharashtra', 43: 'Maharashtra', 44: 'Maharashtra',
  45: 'Madhya Pradesh', 46: 'Madhya Pradesh', 47: 'Madhya Pradesh', 48: 'Madhya Pradesh', 49: 'Chhattisgarh',
  50: 'Telangana', 51: 'Andhra Pradesh', 52: 'Andhra Pradesh', 53: 'Andhra Pradesh',
  56: 'Karnataka', 57: 'Karnataka', 58: 'Karnataka', 59: 'Karnataka',
  60: 'Tamil Nadu', 61: 'Tamil Nadu', 62: 'Tamil Nadu', 63: 'Tamil Nadu', 64: 'Tamil Nadu',
  67: 'Kerala', 68: 'Kerala', 69: 'Kerala',
  70: 'West Bengal', 71: 'West Bengal', 72: 'West Bengal', 73: 'West Bengal', 74: 'West Bengal',
  75: 'Odisha', 76: 'Odisha', 77: 'Odisha', 78: 'Assam',
  80: 'Bihar', 81: 'Bihar', 82: 'Bihar', 83: 'Jharkhand', 84: 'Bihar', 85: 'Bihar',
};

const STATE_ALIASES = {
  'dadra and nagar haveli': 'Dadra and Nagar Haveli and Daman and Diu',
  'daman and diu': 'Dadra and Nagar Haveli and Daman and Diu',
  'pondicherry': 'Puducherry',
  'orissa': 'Odisha',
  'andaman & nicobar islands': 'Andaman and Nicobar Islands',
  'jammu & kashmir': 'Jammu and Kashmir',
  'new delhi': 'Delhi',
};

/**
 * Validates a 6-digit pincode and resolves its state, district and area. Uses the same India Post lookup as the
 * storefront location popup (lib/deliveryPricing lookupPincode -> api.postalpincode.in): a pincode that does not
 * exist is refused. Only when that service cannot be reached does it fall back to the postal-circle prefix table.
 */
async function resolvePincode(raw) {
  const pincode = String(raw || '').replace(/\s/g, '');
  if (!/^[1-9]\d{5}$/.test(pincode)) return { error: 'Enter a valid 6-digit pincode' };

  const { lookupPincode } = require('./deliveryPricing');
  const info = await lookupPincode(pincode);
  let stateName = '';
  let district = '';
  let area = '';
  if (info.valid) {
    stateName = String(info.state || '').trim();
    district = String(info.district || info.city || '').trim();
    area = String(info.area || '').trim();
  } else if (/unable to verify|timed out|lookup failed/i.test(String(info.message || ''))) {
    stateName = PIN3[pincode.slice(0, 3)] || PIN2[pincode.slice(0, 2)] || '';
  } else {
    return { error: `Pincode ${pincode} does not exist. Check the pincode and try again.` };
  }
  if (!stateName) return { error: 'This pincode is not recognised. Check the pincode and try again.' };

  const wanted = STATE_ALIASES[stateName.toLowerCase()] || stateName;
  const row = await db.queryOne('affiliate',
    "SELECT sid, statename FROM state WHERE lower(replace(statename, '&', 'and')) = lower(replace(@n, '&', 'and')) LIMIT 1", { n: wanted });
  if (!row) return { error: `State ${stateName} is not set up. Contact support.` };
  return { pincode, stateId: Number(row.sid), stateName: row.statename, district, area };
}

/**
 * Pincodes a Prime partner may use: the registration pincode plus approved extra pincodes.
 * Returns { pincodes: Set<string>, requests: [...] } (requests = every extra-pincode request, any status).
 */
async function partnerPincodeAccess(prime) {
  await ensurePrimeMeetingSchema();
  const rows = await db.query(DB,
    `SELECT id, pincode, place, state_name, reason, status, reject_reason, requested_at, reviewed_at
     FROM commerza_prime_pincode_access WHERE pmid = @pmid ORDER BY requested_at DESC`, { pmid: prime.pmid });
  const pincodes = new Set();
  if (prime.pincode) pincodes.add(prime.pincode);
  for (const r of rows) if (r.status === 'approved') pincodes.add(r.pincode);
  return {
    pincodes,
    requests: rows.map((r) => ({
      id: Number(r.id),
      pincode: r.pincode,
      place: r.place || '',
      stateName: r.state_name || '',
      reason: r.reason || '',
      status: r.status,
      rejectReason: r.reject_reason || '',
      requestedAt: r.requested_at,
      reviewedAt: r.reviewed_at,
    })),
  };
}

/** Active (enabled) category by id, or null. */
async function getPrimeCategory(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  await ensurePrimeMeetingSchema();
  return db.queryOne(DB, 'SELECT id, name FROM commerza_prime_categories WHERE id = @id AND is_active = true', { id: n });
}

/**
 * Who already holds this pincode + category (pending or approved), other than `exceptPmid`.
 * Returns { pmid, status } or null when the slot is free.
 */
async function findPrimeSlotHolder(pincode, categoryId, exceptPmid = 0) {
  await ensurePrimeMeetingSchema();
  await require('./businessPackages').ensureBusinessPackageSchema();
  // A Prime Seller package bought in the Member Portal holds the slot while it waits for admin approval.
  return db.queryOne(DB,
    `SELECT pmid, status FROM (
       SELECT pmid, status FROM commerza_partner_prime
       WHERE pincode = @pincode AND category_id = @cid AND status IN ('pending', 'approved') AND is_active = true AND pmid <> @pmid
       UNION ALL
       SELECT COALESCE(pmid, 0) AS pmid, 'pending' AS status FROM dbo.commerza_member_package_requests
       WHERE area = 'prime_seller' AND prime_pincode = @pincode AND prime_category_id = @cid AND status IN ('paying', 'pending')
     ) h
     ORDER BY (status = 'approved') DESC LIMIT 1`,
    { pincode, cid: Number(categoryId), pmid: Number(exceptPmid) || 0 });
}

/**
 * Every active category with whether it is still free in this pincode (one partner per category per pincode).
 * Used by GET /api/storefront/pincode/:pincode?prime=1 for the Prime Seller signup dropdown.
 */
async function primeCategoriesForPincode(pincode) {
  await ensurePrimeMeetingSchema();
  await require('./businessPackages').ensureBusinessPackageSchema();
  const rows = await db.query(DB,
    `SELECT c.id, c.name, h.status AS taken_status
     FROM commerza_prime_categories c
     LEFT JOIN LATERAL (
       SELECT x.status FROM (
         SELECT p.status FROM commerza_partner_prime p
         WHERE p.pincode = @pincode AND p.category_id = c.id AND p.status IN ('pending', 'approved') AND p.is_active = true
         UNION ALL
         SELECT 'pending' FROM dbo.commerza_member_package_requests r
         WHERE r.area = 'prime_seller' AND r.prime_pincode = @pincode AND r.prime_category_id = c.id AND r.status IN ('paying', 'pending')
       ) x
       ORDER BY (x.status = 'approved') DESC LIMIT 1
     ) h ON true
     WHERE c.is_active = true
     ORDER BY c.sort_order, c.name`, { pincode });
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    available: !r.taken_status,
    message: r.taken_status ? slotTakenMessage({ status: r.taken_status }, r.name, pincode) : `${r.name} is available in ${pincode}.`,
  }));
}

function slotTakenMessage(holder, categoryName, pincode) {
  return holder.status === 'approved'
    ? `A ${categoryName} Prime Seller is already active for pincode ${pincode}. Only one partner per category is allowed in each pincode.`
    : `A ${categoryName} Prime Seller application for pincode ${pincode} is already waiting for approval. Choose another category.`;
}

/** Reads a state and a city (city code = city.city_id) from the affiliate location master and checks they belong together. */
async function resolveLocation(stateId, cityId) {
  const sid = Number(stateId);
  const ctid = Number(cityId);
  if (!Number.isInteger(sid) || sid <= 0) return { error: 'State is required' };
  if (!Number.isInteger(ctid) || ctid <= 0) return { error: 'City is required' };
  const row = await db.queryOne(
    'affiliate',
    `SELECT s.sid, s.statename, c.city_id, c.cityname
     FROM city c JOIN state s ON s.sid = c.sid
     WHERE c.city_id = @ctid AND c.sid = @sid LIMIT 1`,
    { ctid, sid }
  );
  if (!row) return { error: 'Select a valid city for the selected state' };
  return { stateId: Number(row.sid), stateName: row.statename || '', cityId: Number(row.city_id), cityName: row.cityname || '' };
}

/**
 * Creates or updates a partner's Prime application (inside the caller's transaction when `t` is given).
 * A new or changed application waits for admin approval (status pending).
 */
async function upsertPartnerPrime(t, pmid, { primeLevel, stateId, stateName, district, pincode, categoryId }) {
  const sql = `INSERT INTO commerza_partner_prime (pmid, prime_level, sid, state_name, ctid_col, city_name, pincode, category_id, status, is_active)
               VALUES (@pmid, @level, @sid, @sname, NULL, @cname, @pincode, @cid, 'pending', true)
               ON CONFLICT (pmid) DO UPDATE SET prime_level = EXCLUDED.prime_level, sid = EXCLUDED.sid,
                 state_name = EXCLUDED.state_name, ctid_col = NULL, city_name = EXCLUDED.city_name, pincode = EXCLUDED.pincode,
                 category_id = EXCLUDED.category_id,
                 status = CASE WHEN commerza_partner_prime.status = 'approved'
                                AND commerza_partner_prime.pincode IS NOT DISTINCT FROM EXCLUDED.pincode
                                AND commerza_partner_prime.category_id IS NOT DISTINCT FROM EXCLUDED.category_id
                                AND commerza_partner_prime.prime_level = EXCLUDED.prime_level
                               THEN 'approved' ELSE 'pending' END,
                 reject_reason = '', is_active = true, updated_at = NOW()`;
  const params = { pmid, level: primeLevel, sid: stateId, sname: stateName, cname: district || '', pincode, cid: categoryId };
  return t ? t.query(sql, params) : db.query(DB, sql, params);
}

/** 6 characters, no look-alikes (0/O, 1/I/L). */
function newAttendanceCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/**
 * Accepts what the partner scanned or typed: the QR payload "CMZMEET|<id>|<code>" or the bare code.
 * Returns { meetingId|null, code, via } with the code upper-cased and stripped of spaces/dashes.
 */
function parseAttendanceInput(raw) {
  const s = String(raw || '').trim();
  const clean = (c) => String(c || '').replace(/[\s-]/g, '').toUpperCase();
  const parts = s.split('|');
  if (parts.length === 3 && parts[0].toUpperCase() === QR_PREFIX && /^\d+$/.test(parts[1])) {
    return { meetingId: Number(parts[1]), code: clean(parts[2]), via: 'qr' };
  }
  // QR link form: <partner portal>/prime/attend?m=<id>&code=<code>
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const m = u.searchParams.get('m');
      return { meetingId: m && /^\d+$/.test(m) ? Number(m) : null, code: clean(u.searchParams.get('code')), via: 'qr' };
    } catch (_) { /* not a URL: fall through */ }
  }
  return { meetingId: null, code: clean(s), via: 'code' };
}

/**
 * What the franchise's QR should encode. With PARTNER_PORTAL_URL set it is a link to the partner portal's attend page,
 * so any phone camera opens it; otherwise "CMZMEET|<id>|<code>" (read by the portal's in-app scanner).
 */
function qrPayload(meetingId, code) {
  const portal = String(process.env.PARTNER_PORTAL_URL || '').trim().replace(/\/+$/, '');
  if (portal) return `${portal}/prime/attend?m=${meetingId}&code=${code}`;
  return `${QR_PREFIX}|${meetingId}|${code}`;
}

// ---- mail ----

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function smtpTransport() {
  const a = config.app || {};
  if (!a.SMPT_HOST || !a.SMPT_Username) return null;
  const port = Number(a.SMPT_PORT || 587);
  return nodemailer.createTransport({
    host: a.SMPT_HOST,
    port,
    secure: String(a.SMTP_EnableSSL).toLowerCase() === 'true' || port === 465,
    auth: { user: a.SMPT_Username, pass: a.SMPT_Password },
  });
}

/** Sends one mail; resolves true when it went out. Without SMTP (local dev) it logs and resolves false. */
async function sendMail({ to, subject, html }) {
  const recipients = (Array.isArray(to) ? to : [to]).map((x) => String(x || '').trim()).filter(Boolean);
  if (!recipients.length) return false;
  const transport = smtpTransport();
  if (!transport) {
    console.log(`[prime-meetings] SMTP not configured; mail "${subject}" to ${recipients.join(', ')} not sent.`);
    return false;
  }
  const from = (config.app && (config.app.CompanySendMailEmailId || config.app.SMPT_Username)) || '';
  await transport.sendMail({ from: `ZzOON <${from}>`, to: recipients.join(','), subject, html });
  return true;
}

/** Admin addresses for attendance mails: MEETING_ADMIN_EMAIL (comma separated) or ADMIN_EMAIL. */
function adminRecipients() {
  return String(process.env.MEETING_ADMIN_EMAIL || process.env.ADMIN_EMAIL || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
}

const fmtDate = (d) => {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  return Number.isNaN(dt.getTime()) ? String(d) : dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};
const fmtTime = (t) => {
  const m = String(t || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return String(t || '');
  const h = Number(m[1]);
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
};
const fmtDateTime = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

function rowsTable(rows) {
  return `<table cellpadding="6" style="border-collapse:collapse;font-size:14px">${rows
    .map(([k, v]) => `<tr><td style="color:#64748b;border-bottom:1px solid #e2e8f0">${escapeHtml(k)}</td><td style="border-bottom:1px solid #e2e8f0"><strong>${escapeHtml(v)}</strong></td></tr>`)
    .join('')}</table>`;
}

/**
 * Mails a new attendance: admin gets the full record including both descriptions; the franchise gets the
 * scan details only (no descriptions). Updates the *_mail_sent flags. Never throws.
 */
async function sendAttendanceMails(attendanceId) {
  try {
    const a = await db.queryOne(
      DB,
      `SELECT a.*, m.title, m.venue_name, m.venue_address, m.city_name AS meeting_city, m.state_name AS meeting_state,
              m.meeting_date, m.start_time, m.end_time, m.franchise_name, m.franchise_email, t.name AS meeting_type
       FROM commerza_meeting_attendance a
       JOIN commerza_franchise_meetings m ON m.id = a.meeting_id
       JOIN commerza_meeting_types t ON t.id = m.meeting_type_id
       WHERE a.id = @id`,
      { id: attendanceId }
    );
    if (!a) return;
    const scan = [
      ['Meeting', a.title],
      ['Meeting type', a.meeting_type],
      ['Venue', `${a.venue_name}, ${a.venue_address}`],
      ['City / State', `${a.meeting_city}, ${a.meeting_state}`],
      ['Date & time', `${fmtDate(a.meeting_date)}, ${fmtTime(a.start_time)} – ${fmtTime(a.end_time)}`],
      ['Partner', `${a.partner_name} (${a.partner_login})`],
      ['Partner city', a.partner_city],
      ['Prime level', PRIME_LEVELS[a.prime_level]?.label || a.prime_level],
      ['Attendance', ATTENDANCE_TYPES[a.attendance_type] || a.attendance_type],
      ['Scanned at', fmtDateTime(a.scanned_at)],
    ];

    const adminHtml = `<p>A Prime partner has marked attendance for an offline meeting.</p>${rowsTable([...scan, ['Franchise', a.franchise_name]])}
<h4 style="margin:18px 0 6px">Benefit / profit from the previous meeting</h4><p style="white-space:pre-wrap">${escapeHtml(a.previous_meeting_benefit)}</p>
<h4 style="margin:18px 0 6px">Profit expected from today's meeting</h4><p style="white-space:pre-wrap">${escapeHtml(a.today_expected_profit)}</p>`;
    const franchiseHtml = `<p>A partner has scanned in to your meeting.</p>${rowsTable(scan)}`;

    const subject = `Meeting attendance: ${a.partner_name} — ${a.title} (${fmtDate(a.meeting_date)})`;
    const [adminSent, franchiseSent] = await Promise.all([
      sendMail({ to: adminRecipients(), subject, html: adminHtml }).catch((e) => { console.error('[prime-meetings] admin mail', e.message); return false; }),
      sendMail({ to: a.franchise_email, subject, html: franchiseHtml }).catch((e) => { console.error('[prime-meetings] franchise mail', e.message); return false; }),
    ]);
    await db.query(DB, 'UPDATE commerza_meeting_attendance SET admin_mail_sent = @a, franchise_mail_sent = @f WHERE id = @id',
      { a: adminSent, f: franchiseSent, id: attendanceId });
  } catch (e) {
    console.error('[prime-meetings] attendance mail failed', e.message);
  }
}

/** Active Prime levels for signup, in display order: [{ code, label, hint }]. */
async function getActivePrimeLevels() {
  await ensurePrimeMeetingSchema();
  return db.query(
    DB,
    `SELECT code, label, hint FROM dbo.commerza_prime_levels
     WHERE is_active = true AND code IN (${Object.keys(PRIME_LEVELS).map((c) => `'${c}'`).join(', ')})
     ORDER BY sort_order, code`
  );
}

module.exports = {
  getActivePrimeLevels,
  DB,
  PRIME_LEVELS,
  ATTENDANCE_TYPES,
  MEETING_STATUSES,
  CODE_VALID_MINUTES,
  ensurePrimeMeetingSchema,
  PRIME_STATUSES,
  PAYMENT_MODES,
  getPartnerPrime,
  getPartnerPrimeApplication,
  resolveLocation,
  resolvePincode,
  primeCategoriesForPincode,
  getPrimeCategory,
  findPrimeSlotHolder,
  partnerPincodeAccess,
  slotTakenMessage,
  upsertPartnerPrime,
  newAttendanceCode,
  parseAttendanceInput,
  qrPayload,
  sendAttendanceMails,
};
