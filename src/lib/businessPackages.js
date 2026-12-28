'use strict';
/**
 * Member business packages: the one place a member buys a partner business package (Seller, Professional, Service,
 * Bulk Sellers, Prime Seller, and any type admin adds on Package Plans). Every purchase is a request that admin
 * approves or rejects; only approved packages open their part of the partner panel.
 *
 *   member buys (Member Portal, E-Wallet or cash)  ->  request 'pending'  ->  admin approves  ->  'approved'
 *                                                                     \->  admin rejects   ->  'rejected' (E-Wallet refunded)
 *
 * Approval writes the package into the tables the partner panel already reads, so existing features keep working:
 *   area 'partner'       -> commerza_partner_subscriptions (approved)  -> shop: products, orders, delivery, ...
 *   area 'prime_seller'  -> commerza_partner_prime (approved) + commerza_prime_payments -> Prime Seller menu
 *   area 'town_franchise'-> commerza_franchises (approved, ACTIVE, pincode assigned) + commerza_franchise_purchases
 *                           -> Town Franchise menu in the partner panel (opens the franchise portal, no own password)
 */
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');

const DB = 'shopping';
const AREAS = ['partner', 'prime_seller', 'town_franchise'];
const OPEN_STATUSES = ['paying', 'pending'];

let ready = null;
function ensureBusinessPackageSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_member_package_requests (
        id SERIAL PRIMARY KEY,
        member_regno BIGINT NOT NULL,
        member_login VARCHAR(60) NOT NULL DEFAULT '',
        member_name VARCHAR(160) NOT NULL DEFAULT '',
        member_mobile VARCHAR(20) NOT NULL DEFAULT '',
        member_email VARCHAR(160) NOT NULL DEFAULT '',
        business_type VARCHAR(60) NOT NULL,
        area VARCHAR(30) NOT NULL,                     -- partner | prime_seller | town_franchise
        package_id INTEGER NOT NULL,                   -- commerza_packages.id | commerza_prime_packages.id | commerza_franchise_packages.id
        package_code VARCHAR(40) NOT NULL DEFAULT '',
        package_name VARCHAR(160) NOT NULL DEFAULT '',
        list_price NUMERIC(12,2) NOT NULL DEFAULT 0,
        offer_price NUMERIC(12,2),
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,       -- price charged (offer price while an offer runs)
        duration_days INTEGER NOT NULL DEFAULT 365,
        bonus_days INTEGER NOT NULL DEFAULT 0,
        payment_mode VARCHAR(20) NOT NULL,             -- ewallet | cash (cash = paid to admin)
        payment_status VARCHAR(20) NOT NULL,           -- paying | paid | unpaid | refunded | refund_failed
        collected_mode VARCHAR(20) NOT NULL DEFAULT '',-- cash requests: how admin collected it (cash, upi, ...)
        payment_reference VARCHAR(80) NOT NULL DEFAULT '',
        payment_notes VARCHAR(300) NOT NULL DEFAULT '',
        paid_on DATE,
        prime_level VARCHAR(20),
        prime_pincode VARCHAR(6),
        prime_category_id INTEGER,
        prime_category_name VARCHAR(120),
        prime_state_id INTEGER,
        prime_state_name VARCHAR(120),
        prime_district VARCHAR(120),
        status VARCHAR(20) NOT NULL,                   -- paying | pending | approved | rejected | cancelled
        pmid BIGINT,                                   -- partner account, set at approval
        subscription_id INTEGER,                       -- commerza_partner_subscriptions.id (area partner)
        prime_payment_id INTEGER,                      -- commerza_prime_payments.id (area prime_seller)
        reject_reason VARCHAR(300) NOT NULL DEFAULT '',
        reviewed_by VARCHAR(120) NOT NULL DEFAULT '',
        reviewed_at TIMESTAMP,
        starts_at TIMESTAMP,
        expires_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      -- One open request per member per business type.
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cmpr_open_type ON dbo.commerza_member_package_requests (member_regno, lower(business_type))
        WHERE status IN ('paying', 'pending');
      -- One Prime Seller per category per pincode, also while the request waits (see primeMeetings.findPrimeSlotHolder).
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cmpr_prime_slot ON dbo.commerza_member_package_requests (prime_pincode, prime_category_id)
        WHERE status IN ('paying', 'pending') AND area = 'prime_seller';
      -- Town Franchise: territory pincode, branch details and the franchise created at approval.
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS franchise_pincode VARCHAR(6);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS direct_member_regno BIGINT;
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS direct_member_loginid VARCHAR(60);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS franchise_branch VARCHAR(150);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS franchise_place VARCHAR(100);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS franchise_address VARCHAR(300);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS franchise_id INTEGER;
      -- Commerzaa tax invoice issued at approval (commerza_company_invoices, CGPL/26-27/01 ...).
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS invoice_id INTEGER;
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(40) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS purchased_by_regno BIGINT;
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS purchased_by_login VARCHAR(60) NOT NULL DEFAULT '';
      -- HSN / SAC and GST rate of the package at purchase (printed on the tax invoice at approval).
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(8);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2);
      -- Upgrade: the active request it replaces, and the value of that package taken off the price (amount = price - credit).
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS upgrade_from_id INTEGER;
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS upgrade_credit NUMERIC(12,2) NOT NULL DEFAULT 0;
      -- Coupon (commerza_package_coupons) applied at purchase: amount is already after coupon_discount.
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS coupon_id INTEGER;
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(30) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS coupon_discount NUMERIC(12,2) NOT NULL DEFAULT 0;
      -- Area the member chose when buying a "member chooses the area" package (commerza_packages.area_choose);
      -- NULL area_level = the package's own area applies (src/lib/packageArea.js effectiveAreaSql).
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_level VARCHAR(10);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_state VARCHAR(100);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_zone VARCHAR(100);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_district VARCHAR(100);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_taluk VARCHAR(100);
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_pincodes TEXT;
      -- The member continued although another member already holds that area: never auto-approved, admin decides.
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_conflict BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS area_conflict_note VARCHAR(500) NOT NULL DEFAULT '';
      -- Bulk Marketers: the higher levels admin gave this marketer on approval, e.g. a Malappuram district package also
      -- earning as State "Kerala" and Zone "South Zone": { state, zone, district } (names). NULL = own level only.
      ALTER TABLE dbo.commerza_member_package_requests ADD COLUMN IF NOT EXISTS extra_levels JSONB;
      -- Area request: the area of a package already has a member, so the buyer asks admin first (no payment).
      -- pending -> accepted (the member may now buy the package; used once bought) | rejected | cancelled.
      CREATE TABLE IF NOT EXISTS dbo.commerza_package_area_requests (
        id SERIAL PRIMARY KEY,
        member_regno BIGINT NOT NULL,
        member_login VARCHAR(60) NOT NULL DEFAULT '',
        member_name VARCHAR(150) NOT NULL DEFAULT '',
        member_mobile VARCHAR(20) NOT NULL DEFAULT '',
        requested_by_regno BIGINT,
        requested_by_login VARCHAR(60) NOT NULL DEFAULT '',
        business_type VARCHAR(60) NOT NULL,
        package_id INTEGER NOT NULL,
        package_name VARCHAR(150) NOT NULL DEFAULT '',
        area_label VARCHAR(300) NOT NULL DEFAULT '',
        holders_note VARCHAR(500) NOT NULL DEFAULT '',
        note VARCHAR(300) NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        admin_note VARCHAR(300) NOT NULL DEFAULT '',
        reviewed_by VARCHAR(120) NOT NULL DEFAULT '',
        reviewed_at TIMESTAMP,
        used_request_id INTEGER,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      -- The area the member asked for ("member chooses the area" packages: the state / district ... they picked).
      ALTER TABLE dbo.commerza_package_area_requests ADD COLUMN IF NOT EXISTS area_level VARCHAR(20);
      ALTER TABLE dbo.commerza_package_area_requests ADD COLUMN IF NOT EXISTS area_state VARCHAR(100);
      ALTER TABLE dbo.commerza_package_area_requests ADD COLUMN IF NOT EXISTS area_zone VARCHAR(100);
      ALTER TABLE dbo.commerza_package_area_requests ADD COLUMN IF NOT EXISTS area_district VARCHAR(100);
      ALTER TABLE dbo.commerza_package_area_requests ADD COLUMN IF NOT EXISTS area_taluk VARCHAR(100);
      ALTER TABLE dbo.commerza_package_area_requests ADD COLUMN IF NOT EXISTS area_pincodes TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cpar_open ON dbo.commerza_package_area_requests (member_regno, package_id)
        WHERE status IN ('pending', 'accepted');
      CREATE INDEX IF NOT EXISTS ix_cpar_status ON dbo.commerza_package_area_requests (status, id DESC);
      -- One Town Franchise per pincode, also while the request waits.
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cmpr_franchise_pin ON dbo.commerza_member_package_requests (franchise_pincode)
        WHERE status IN ('paying', 'pending') AND area = 'town_franchise';
      CREATE INDEX IF NOT EXISTS ix_cmpr_member ON dbo.commerza_member_package_requests (member_regno, id DESC);
      CREATE INDEX IF NOT EXISTS ix_cmpr_status ON dbo.commerza_member_package_requests (status, id DESC);
    `).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      ready = null;
      throw e;
    });
  }
  return ready;
}

function isActive(row) {
  return row.status === 'approved' && (!row.expires_at || new Date(row.expires_at) > new Date());
}

/** A request as the member portal, partner panel and backoffice show it. */
function requestOut(row) {
  return {
    id: Number(row.id),
    memberRegno: Number(row.member_regno),
    memberLogin: row.member_login || '',
    memberName: row.member_name || '',
    memberMobile: row.member_mobile || '',
    memberEmail: row.member_email || '',
    businessType: row.business_type,
    area: row.area,
    packageId: Number(row.package_id),
    packageCode: row.package_code || '',
    packageName: row.package_name || '',
    listPrice: Number(row.list_price || 0),
    /**
     * Area the request covers (partner packages only); '' / [] when none: the area the member chose at purchase,
     * else the package's own area (pkg_area_*, set by memberRequests).
     */
    areaLevel: row.area_level || row.pkg_area_level || '',
    areaNames: (row.area_level
      ? [row.area_taluk, row.area_district, row.area_zone, row.area_state]
      : [row.pkg_area_taluk, row.pkg_area_district, row.pkg_area_zone, row.pkg_area_state]).filter(Boolean),
    areaPincodes: String((row.area_level ? row.area_pincodes : row.pkg_area_pincodes) || '').split(',').filter(Boolean),
    areaState: (row.area_level ? row.area_state : row.pkg_area_state) || '',
    areaDistrict: (row.area_level ? row.area_district : row.pkg_area_district) || '',
    /** Bulk Marketers: the higher levels admin gave this marketer on approval ({ state, zone, district }). */
    extraLevels: row.extra_levels || {},
    /** The member continued although another member already holds this area; admin decides. */
    areaConflict: Boolean(row.area_conflict),
    areaConflictNote: row.area_conflict_note || '',
    amount: Number(row.amount || 0),
    durationDays: Number(row.duration_days || 0),
    bonusDays: Number(row.bonus_days || 0),
    paymentMode: row.payment_mode,
    paymentStatus: row.payment_status,
    collectedMode: row.collected_mode || '',
    paymentReference: row.payment_reference || '',
    paidOn: row.paid_on || null,
    primeLevel: row.prime_level || '',
    primePincode: row.prime_pincode || '',
    primeCategoryId: row.prime_category_id == null ? 0 : Number(row.prime_category_id),
    primeCategoryName: row.prime_category_name || '',
    primeStateName: row.prime_state_name || '',
    primeDistrict: row.prime_district || '',
    franchisePincode: row.franchise_pincode || '',
    franchiseBranch: row.franchise_branch || '',
    franchisePlace: row.franchise_place || '',
    franchiseAddress: row.franchise_address || '',
    franchiseId: row.franchise_id == null ? 0 : Number(row.franchise_id),
    invoiceId: row.invoice_id == null ? 0 : Number(row.invoice_id),
    invoiceNumber: row.invoice_number || '',
    hsnCode: row.hsn_code || '',
    gstRate: row.gst_rate == null ? null : Number(row.gst_rate),
    purchasedByRegno: row.purchased_by_regno == null ? 0 : Number(row.purchased_by_regno),
    purchasedByLogin: row.purchased_by_login || '',
    directMemberRegno: row.direct_member_regno == null ? 0 : Number(row.direct_member_regno),
    directMemberLoginId: row.direct_member_loginid || '',
    upgradeFromId: row.upgrade_from_id == null ? 0 : Number(row.upgrade_from_id),
    /** Value of the replaced package taken off the price; amount + upgradeCredit = the package's full value. */
    upgradeCredit: Number(row.upgrade_credit || 0),
    /** Coupon taken off at purchase; amount is after it (amount + upgradeCredit + couponDiscount = full value). */
    couponCode: row.coupon_code || '',
    couponDiscount: Number(row.coupon_discount || 0),
    status: row.status,
    active: isActive(row),
    pmid: row.pmid == null ? 0 : Number(row.pmid),
    rejectReason: row.reject_reason || '',
    reviewedBy: row.reviewed_by || '',
    reviewedAt: row.reviewed_at || null,
    startsAt: row.starts_at || null,
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
  };
}

/** Every request of a member except unfinished E-Wallet attempts, newest first. */
async function memberRequests(regno) {
  await Promise.all([ensureBusinessPackageSchema(), ensureCommerzaSchema()]);
  // package_id points to another table for Prime Seller / Town Franchise, so only partner requests are joined.
  const rows = await db.query(
    DB,
    `SELECT r.*, p.area_level AS pkg_area_level, p.area_state AS pkg_area_state, p.area_zone AS pkg_area_zone,
            p.area_district AS pkg_area_district, p.area_taluk AS pkg_area_taluk, p.area_pincodes AS pkg_area_pincodes
     FROM dbo.commerza_member_package_requests r
     LEFT JOIN dbo.commerza_packages p ON p.id = r.package_id AND r.area = 'partner'
     WHERE (r.member_regno = @regno OR r.purchased_by_regno = @regno) AND r.status <> 'paying'
     ORDER BY r.id DESC LIMIT 200`,
    { regno: Number(regno) }
  );
  return rows.map(requestOut);
}

module.exports = { AREAS, OPEN_STATUSES, ensureBusinessPackageSchema, requestOut, memberRequests, isActive };
