'use strict';
/**
 * Member business packages (see src/lib/businessPackages.js for the flow).
 *
 * Member (member token)
 *   GET|POST /api/member/business-packages              types + packages, wallet, eligibility, own requests
 *   POST     /api/member/business-packages/purchase     { businessType, packageId, paymentMode: ewallet|cash,
 *                                                         primeLevel?, primePincode?, primeCategoryId?,
 *                                                         franchisePincode?, franchiseBranch?, franchisePlace?,
 *                                                         franchiseAddress? }
 *   POST     /api/member/business-packages/:id/cancel   withdraw a pending request (E-Wallet amount refunded)
 *   GET      /api/member/business-packages/:id/invoice  { html } ZzOON tax invoice of an approved request
 *
 * Partner (partner token)
 *   GET      /api/partner/my-packages                   the member's requests, so the panel can show pending ones
 *   POST     /api/partner/franchise-session             approved Town Franchise: a franchise portal session (no own password)
 *
 * Admin (backoffice token)
 *   GET      /api/admin/member-package-requests?status=&businessType=&search=&page=&limit=
 *   POST     /api/admin/member-package-requests/:id/approve   cash: { paymentMode, amount, referenceNo, paidOn, notes }
 *   POST     /api/admin/member-package-requests/:id/reject    { reason }
 */
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { auth, requireType, signToken } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { resolveMenuKeys } = require('../lib/partnerMenus');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { packageOfferProjection } = require('../lib/packageOffers');
const { payReferralCommission, getPackageCommissionBreakdown } = require('../lib/referralCommission');
const { runDailyPairSettlement, enrichQueuedMembers } = require('../lib/binaryPairMatching');
const { parsePagination, buildPagination } = require('../lib/pagination');
const P = require('../lib/primeMeetings');
const companyInvoice = require('../lib/companyInvoice');
const { DEFAULT_PACKAGE_HSN, DEFAULT_PACKAGE_GST_RATE } = require('../lib/packageTax');
const fval = require('../lib/franchiseValidation');
const { hashStaffPassword } = require('../lib/staffPassword');
const { Decryptword } = require('../utils/crypto');
const { str, checkText, firstError } = require('../lib/validators');
const {
  findMemberByRegno, evaluateMemberEligibility, hasActivePaidPackage, memberLoginId, findPartnerAccount,
  ensurePartnerAccount, memberRegnoForPartner, memberShops,
} = require('../lib/memberAccount');
const {
  ensureBusinessPackageSchema, requestOut, memberRequests,
} = require('../lib/businessPackages');
const coupons = require('../lib/packageCoupons');
const { readBuyerArea, effectiveAreaSql, sameArea, areaLabel } = require('../lib/packageArea');
const { needsLevelReview, readExtraLevels, levelOptions } = require('../lib/marketerLevels');
const { completePincodeArea } = require('../lib/pincodeArea');

const router = express.Router();
const DB = 'shopping';
const memberGuard = [auth, requireType('member')];
const partnerGuard = [auth, requireType('merchant'), partnerMenuAccess];
const adminGuard = [auth, requireType('admin'), adminAccess];

const bad = (res, message, extra = {}) => res.status(400).json({ status: 'false', message, ...extra });
const conflict = (res, message, extra = {}) => res.status(409).json({ status: 'false', message, ...extra });
const posId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function ensureSchemas() {
  await ensureCommerzaSchema();
  await companyInvoice.ensureCompanyInvoiceSchema();
  await P.ensurePrimeMeetingSchema();
  await ensureBusinessPackageSchema();
  await coupons.ensureCouponSchema();
}

/** Gives back the coupon use of a request that did not go ahead; never fails the caller. */
async function releaseCoupon(requestId, why) {
  try {
    await coupons.releaseCouponForRequest(requestId, why);
  } catch (e) {
    console.error('[business-packages] coupon release failed', requestId, e.message);
  }
}

/** Business types a member can buy here: active partner types, Prime Seller and Town Franchise. */
async function sellableTypes() {
  return db.query(
    DB,
    `SELECT id, name, area FROM dbo.commerza_package_types
     WHERE is_active = true AND area IN ('partner', 'prime_seller', 'town_franchise')
     ORDER BY sort_order, id`
  );
}

/** The package row of a business type (null when not found / inactive). */
async function findPackage(type, packageId) {
  if (type.area === 'prime_seller') {
    return db.queryOne(DB, `SELECT p.*, ${packageOfferProjection('p')} FROM dbo.commerza_prime_packages p WHERE p.id = @id AND p.is_active = true`, { id: packageId });
  }
  if (type.area === 'town_franchise') {
    return db.queryOne(DB, `SELECT p.*, ${packageOfferProjection('p')} FROM dbo.commerza_franchise_packages p WHERE p.id = @id AND p.is_active = true`, { id: packageId });
  }
  return db.queryOne(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')} FROM dbo.commerza_packages p
     WHERE p.id = @id AND p.is_active = true AND lower(p.package_type) = lower(@type)`,
    { id: packageId, type: type.name }
  );
}

/** The member's latest Town Franchise (any status), or null. */
async function memberFranchise(regno, runner = null) {
  const sql = `SELECT *, (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired
               FROM dbo.commerza_franchises WHERE member_regno = @regno ORDER BY id DESC LIMIT 1`;
  return runner ? runner.queryOne(sql, { regno }) : db.queryOne(DB, sql, { regno });
}

function packageOut(p, area) {
  return {
    id: Number(p.id),
    code: p.code || '',
    name: p.name,
    description: p.description || '',
    price: Number(p.current_price || 0),
    regularPrice: Number(p.price || 0),
    offerActive: Boolean(p.offer_active),
    offerEndsAt: p.offer_active ? p.offer_ends_at : null,
    durationDays: Number(p.duration_days || 365),
    bonusDays: Number(p.bonus_days || 0),
    features: Array.isArray(p.features_json) ? p.features_json : [],
    // Prime Seller and Town Franchise packages have a product limit too (it opens their shop).
    maxProducts: p.max_products == null ? null : Number(p.max_products || 0),
    referralCommissionType: p.referral_commission_type || null,
    referralCommissionValue: p.referral_commission_value == null ? null : Number(p.referral_commission_value),
    generationCommissionType: p.generation_commission_type || null,
    generationCommissionValue: p.generation_commission_value == null ? null : Number(p.generation_commission_value),
    buyerCashbackType: p.buyer_cashback_type || null,
    buyerCashbackValue: p.buyer_cashback_value == null ? null : Number(p.buyer_cashback_value),
    // Area packages (Bulk Marketers): the state / zone / district / taluk / pincodes the package covers; null for the others
    area: p.area_level
      ? {
        level: String(p.area_level),
        // true: the member picks the state / zone / ... of this level when buying
        choose: Boolean(p.area_choose),
        state: p.area_state || '',
        zone: p.area_zone || '',
        district: p.area_district || '',
        taluk: p.area_taluk || '',
        pincodes: String(p.area_pincodes || '').split(',').map((s) => s.trim()).filter(Boolean),
      }
      : null,
  };
}

/**
 * An area package (one with area_level, e.g. Bulk Marketers "Tirur Taluk") is for one member at a time: while
 * another member holds it (approved, not expired) or is buying it (paying / pending), it is taken. Alias p = package.
 */
const AREA_HOLDER_SQL = `SELECT h.id, h.status, h.member_regno FROM dbo.commerza_member_package_requests h
  WHERE h.package_id = p.id AND h.area = 'partner' AND h.member_regno <> @regno
    AND (h.status IN ('paying', 'pending') OR (h.status = 'approved' AND (h.expires_at IS NULL OR h.expires_at > NOW())))`;

/** Another member's request holding this area package, or null. pending = also count requests waiting for admin. */
async function areaPackageHolder(packageId, regno, { pending = true } = {}) {
  return db.queryOne(
    DB,
    `SELECT x.* FROM dbo.commerza_packages p, LATERAL (${AREA_HOLDER_SQL}) x
     WHERE p.id = @id AND p.area_level IS NOT NULL AND NOT p.area_choose ${pending ? '' : "AND x.status = 'approved'"} LIMIT 1`,
    { id: packageId, regno: Number(regno) || 0 }
  );
}

/**
 * Other members who hold `area` (area_level, area_state, ...) in this business type: approved and not expired, or
 * waiting (paying / pending). Fixed-area packages and areas members chose both count. Same level only: a State
 * marketer and a Zone marketer in that state do not clash. Returns [{ id, login, name, status, expiresAt, area }].
 */
async function areaHoldersFor(businessType, area, regno) {
  if (!area?.area_level) return [];
  const rows = await db.query(
    DB,
    `SELECT h.id, h.member_login, h.member_name, h.status, h.expires_at, ${effectiveAreaSql('h', 'p')}
     FROM dbo.commerza_member_package_requests h
     JOIN dbo.commerza_packages p ON p.id = h.package_id
     WHERE h.area = 'partner' AND lower(h.business_type) = lower(@type) AND h.member_regno <> @regno
       AND (h.status IN ('paying', 'pending') OR (h.status = 'approved' AND (h.expires_at IS NULL OR h.expires_at > NOW())))
       AND COALESCE(h.area_level, p.area_level) = @level`,
    { type: businessType, regno: Number(regno) || 0, level: area.area_level }
  );
  return rows.filter((h) => sameArea(area, h)).map((h) => ({
    id: Number(h.id),
    login: h.member_login || '',
    name: h.member_name || '',
    status: h.status,
    expiresAt: h.expires_at || null,
    area: areaLabel(h),
  }));
}

/** A member's open (pending / accepted) area request for a package, or the latest rejected one, or null. */
async function memberAreaRequest(regno, packageId) {
  return db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_package_area_requests
     WHERE member_regno = @regno AND package_id = @pkg AND status IN ('pending', 'accepted', 'rejected')
     ORDER BY (status IN ('pending', 'accepted')) DESC, id DESC LIMIT 1`,
    { regno: Number(regno) || 0, pkg: Number(packageId) || 0 }
  );
}

/** The area an area request is for: the area the member chose, else the package's own area. */
const requestArea = (r, pkg) => (r?.area_level ? r : pkg);
/** An area request is for exactly this area (pincodes: the same set, not only one in common). */
function sameRequestArea(r, pkg, area) {
  const a = requestArea(r, pkg);
  if (!sameArea(a, area)) return false;
  if (area.area_level !== 'pincode') return true;
  const set = (v) => String(v || '').split(',').map((p) => p.trim()).filter(Boolean).sort().join(',');
  return set(a.area_pincodes) === set(area.area_pincodes);
}

/** The member cancelled the purchase an accepted area request was used for: the acceptance can be used again. */
async function reopenAreaRequest(packageRequestId) {
  await db.exec(
    DB,
    `UPDATE dbo.commerza_package_area_requests SET status = 'accepted', used_request_id = NULL, updated_at = NOW()
     WHERE used_request_id = @rid AND status = 'used'`,
    { rid: Number(packageRequestId) }
  ).catch((e) => console.error('[business-packages] reopen area request failed', packageRequestId, e.message));
}

function areaRequestOut(r) {
  return {
    id: Number(r.id),
    memberRegno: Number(r.member_regno),
    memberLogin: r.member_login || '',
    memberName: r.member_name || '',
    memberMobile: r.member_mobile || '',
    requestedByLogin: r.requested_by_login || '',
    businessType: r.business_type,
    packageId: Number(r.package_id),
    packageName: r.package_name || '',
    area: r.area_label || '',
    // The area asked for, as names ("member chooses the area" packages); areaLevel null = the package's own area.
    areaLevel: r.area_level || null,
    areaState: r.area_state || '',
    areaZone: r.area_zone || '',
    areaDistrict: r.area_district || '',
    areaTaluk: r.area_taluk || '',
    areaPincodes: String(r.area_pincodes || '').split(',').map((p) => p.trim()).filter(Boolean),
    holdersNote: r.holders_note || '',
    note: r.note || '',
    status: r.status,
    adminNote: r.admin_note || '',
    reviewedBy: r.reviewed_by || '',
    reviewedAt: r.reviewed_at || null,
    usedRequestId: r.used_request_id == null ? null : Number(r.used_request_id),
    createdAt: r.created_at,
  };
}

/** "Name (LOGIN) till 12 Jan 2027; ..." of the members holding an area. */
const holdersText = (holders) => holders
  .map((h) => `${h.name || h.login} (${h.login})${h.status === 'approved' && h.expiresAt ? ` till ${new Date(h.expiresAt).toLocaleDateString('en-IN')}` : h.status !== 'approved' ? ' - waiting for approval' : ''}`)
  .join('; ');

/**
 * regno: the member looking. A fixed-area package another member holds stays on the list with areaHolders (who holds
 * it) and areaRequest (this member's request to admin for it), so the member can ask admin first.
 */
async function packagesForType(type, regno = 0) {
  if (type.area === 'town_franchise') {
    const rows = await db.query(
      DB,
      `SELECT p.*, ${packageOfferProjection('p')} FROM dbo.commerza_franchise_packages p
       WHERE p.is_active = true ORDER BY p.price, p.id`
    );
    return rows.map((p) => packageOut(p, 'town_franchise'));
  }
  if (type.area === 'prime_seller') {
    const rows = await db.query(
      DB,
      `SELECT p.*, ${packageOfferProjection('p')} FROM dbo.commerza_prime_packages p
       WHERE p.is_active = true ORDER BY p.sort_order, p.id`
    );
    return rows.map((p) => packageOut(p, 'prime_seller'));
  }
  const rows = await db.query(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')} FROM dbo.commerza_packages p
     WHERE p.is_active = true AND lower(p.package_type) = lower(@type)
     ORDER BY p.sort_order, p.id`,
    { type: type.name }
  );
  return Promise.all(rows.map(async (p) => {
    const out = packageOut(p, 'partner');
    if (!p.area_level) return out;
    // "Member chooses the area": who holds an area is only known once the member picks it (at purchase).
    const [holders, request] = await Promise.all([
      p.area_choose ? [] : areaHoldersFor(type.name, p, regno),
      regno ? memberAreaRequest(regno, p.id) : null,
    ]);
    return { ...out, areaHolders: holders, areaRequest: request ? areaRequestOut(request) : null };
  }));
}

async function memberWalletBalance(regno) {
  const v = await db.scalar('affiliate', 'SELECT COALESCE(available_fund, 0) FROM member_performance WHERE regno = @regno', { regno });
  return Number(v || 0);
}

/** Credits the member E-Wallet back (rejected / cancelled request). Returns the new balance. */
async function refundMemberWallet(regno, amount, remark) {
  return db.tx('affiliate', async (t) => {
    const row = await t.queryOne(
      `UPDATE member_performance
       SET available_fund = COALESCE(available_fund, 0) + @amt,
           used_fund = GREATEST(0, COALESCE(used_fund, 0) - @amt)
       WHERE regno = @regno
       RETURNING available_fund`,
      { regno, amt: amount }
    );
    if (!row) throw new Error('Member wallet not found');
    await t.exec(
      `INSERT INTO tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
       VALUES (@regno, 'Cr', @amt, @regno, NOW(), @remark, 1, 1, 1, 1, @bal, 'BUSINESS PACKAGE REFUND')`,
      { regno, amt: amount, remark, bal: Number(row.available_fund) }
    );
    return Number(row.available_fund);
  });
}

/** Refunds a paid E-Wallet request after it was rejected or cancelled, and records the outcome on the request. */
async function refundIfPaid(row, why) {
  if (row.payment_mode !== 'ewallet' || row.payment_status !== 'paid' || !(Number(row.amount) > 0)) return '';
  const payerRegno = Number(row.purchased_by_regno || row.member_regno);
  try {
    await refundMemberWallet(payerRegno, Number(row.amount), `Refund: ${row.package_name} (${row.business_type}) request #${row.id} ${why}`);
    await db.exec(DB, "UPDATE dbo.commerza_member_package_requests SET payment_status = 'refunded', updated_at = NOW() WHERE id = @id", { id: row.id });
    return ` ${money(row.amount)} refunded to the E-Wallet.`;
  } catch (e) {
    console.error('[business-packages] refund failed', row.id, e.message);
    await db.exec(DB, "UPDATE dbo.commerza_member_package_requests SET payment_status = 'refund_failed', updated_at = NOW() WHERE id = @id", { id: row.id });
    return ` The E-Wallet refund of ${money(row.amount)} failed; it needs admin attention.`;
  }
}

/** The member's currently active package of a business type (this flow or an earlier approval), or null. */
async function activePackageOfType(m, type) {
  const fromRequests = await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_member_package_requests
     WHERE member_regno = @regno AND lower(business_type) = lower(@type) AND status = 'approved'
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY id DESC LIMIT 1`,
    { regno: Number(m.regno), type: type.name }
  );
  // fromRequest: bought in this flow, so it can be upgraded (its paid value is known).
  if (fromRequests) return { ...fromRequests, fromRequest: true };
  if (type.area === 'town_franchise') {
    // A franchise from the older Town Franchise flow (waiting for admin, or approved and not expired).
    const fr = await memberFranchise(Number(m.regno));
    if (!fr) return null;
    if (fr.approval_status === 'pending') return { status: 'pending' };
    if (fr.approval_status === 'approved' && !fr.expired && String(fr.status).toUpperCase() === 'ACTIVE') {
      return { id: fr.id, package_name: fr.package_name, expires_at: fr.expires_at };
    }
    return null;
  }
  const acct = await findPartnerAccount(m, null, type.name);
  if (!acct) return null;
  if (type.area === 'prime_seller') {
    return db.queryOne(
      DB,
      `SELECT pmid, status, expires_at FROM commerza_partner_prime
       WHERE pmid = @pmid AND is_active = true
         AND (status = 'pending' OR (status = 'approved' AND (expires_at IS NULL OR expires_at > NOW())))`,
      { pmid: acct.pmid }
    );
  }
  return db.queryOne(
    DB,
    `SELECT s.id, s.package_name, s.expires_at FROM commerza_partner_subscriptions s
     JOIN commerza_packages pkg ON pkg.id = s.package_id
     WHERE s.pmid = @pmid AND s.status = 'approved' AND (s.expires_at IS NULL OR s.expires_at > NOW())
       AND lower(pkg.package_type) = lower(@type)
     ORDER BY s.id DESC LIMIT 1`,
    { pmid: acct.pmid, type: type.name }
  );
}

/** Package tables by area, for the "Maximum products" of a request's package. */
const PACKAGE_TABLE = { partner: 'commerza_packages', prime_seller: 'commerza_prime_packages', town_franchise: 'commerza_franchise_packages' };

/**
 * Adds products: { used, max } to approved and pending requests (e.g. 10 / 200), for the member's request list.
 * used = live products of the shop (same count as the partner subscription); max = the package's Maximum products.
 * A pending upgrade uses the shop of the package it replaces. No limit (Professional / Service): products is null.
 */
async function withProductUsage(requests) {
  const byId = new Map(requests.map((r) => [r.id, r]));
  const pmidOf = (r) => r.pmid || (r.upgradeFromId ? byId.get(r.upgradeFromId)?.pmid || 0 : 0);
  const usedCache = new Map();
  const maxCache = new Map();
  const used = (pmid) => {
    if (!usedCache.has(pmid)) {
      usedCache.set(pmid, db.scalar(
        DB,
        `SELECT COUNT(DISTINCT sp.mprid)::int FROM ims_subproduct sp
         JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
         WHERE mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> 3`,
        { pmid }
      ).then(Number).catch(() => 0));
    }
    return usedCache.get(pmid);
  };
  const max = (area, packageId) => {
    const table = PACKAGE_TABLE[area];
    if (!table || !packageId) return Promise.resolve(0);
    const key = `${area}:${packageId}`;
    if (!maxCache.has(key)) {
      maxCache.set(key, db.scalar(DB, `SELECT max_products FROM dbo.${table} WHERE id = @id`, { id: packageId })
        .then((v) => Number(v || 0)).catch(() => 0));
    }
    return maxCache.get(key);
  };
  return Promise.all(requests.map(async (r) => {
    // Only the active package and a waiting request; an expired or replaced package has no count.
    if (!(r.status === 'pending' || (r.status === 'approved' && r.active))) return { ...r, products: null };
    const limit = await max(r.area, r.packageId);
    if (!(limit > 0)) return { ...r, products: null };
    // A waiting request (new or upgrade) has no products under it yet: 0 / its limit.
    if (r.status === 'pending') return { ...r, products: { used: 0, max: limit } };
    const pmid = pmidOf(r);
    return { ...r, products: { used: pmid ? await used(pmid) : 0, max: limit } };
  }));
}

// ---- Member ---------------------------------------------------------------------------------------------------

const handleOverview = asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = Number(req.user.plid);
  const m = await findMemberByRegno(regno);
  if (!m) return res.status(404).json({ status: 'false', message: 'Member not found' });
  const [types, eligibility, walletBalance, requests, primeLevels, shops] = await Promise.all([
    sellableTypes(),
    evaluateMemberEligibility(m),
    memberWalletBalance(regno),
    memberRequests(regno),
    P.getActivePrimeLevels(),
    memberShops(m),
  ]);
  const withPackages = await Promise.all(types.map(async (t) => ({
    name: t.name,
    area: t.area,
    packages: await packagesForType(t, regno),
  })));
  res.json({
    status: 'true',
    eligibility,
    walletBalance,
    partnerLogin: {
      exists: shops.length > 0,
      activated: shops.some((x) => x.activated),
      loginId: memberLoginId(m),
      shops: shops.filter((x) => x.activated && x.businessType).map((x) => x.businessType),
    },
    types: withPackages,
    primeLevels,
    requests: await withProductUsage(requests),
  });
});
router.get('/api/member/business-packages', ...memberGuard, handleOverview);
router.post('/api/member/business-packages', ...memberGuard, handleOverview);

/** 10-digit Indian mobile of the input ("+91 98470 12345", "098470...") or '' when it is not one. */
function mobileOf(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : '';
}

/** Regnos of the members with this mobile number (at most 3). */
async function regnosByMobile(mobile) {
  const rows = await db.query(
    'affiliate',
    `SELECT regno FROM member_master
     WHERE right(regexp_replace(COALESCE(mobile, ''), '\\D', '', 'g'), 10) = @mobile
     ORDER BY regno LIMIT 3`,
    { mobile }
  );
  return rows.map((r) => Number(r.regno));
}

/**
 * Member by Member ID or mobile number. Returns { member } or { error } (not found, or a mobile used by several members).
 */
async function findMemberByIdOrMobile(rawId) {
  const id = str(rawId);
  if (!id) return { error: 'Enter a Member ID or mobile number.' };
  const byId = await resolveMemberByInput(id, { mobile: false });
  if (byId) return { member: byId };
  const mobile = mobileOf(id);
  if (!mobile) return { error: `Member "${id}" not found.` };
  const regnos = await regnosByMobile(mobile);
  if (!regnos.length) return { error: `No member with mobile number ${mobile}.` };
  if (regnos.length > 1) return { error: `More than one member uses mobile number ${mobile}. Enter the Member ID instead.` };
  const m = await findMemberByRegno(regnos[0]);
  return m ? { member: m } : { error: `No member with mobile number ${mobile}.` };
}

async function resolveMemberByInput(rawId, { mobile = true } = {}) {
  const id = str(rawId);
  if (!id) return null;
  if (mobile && mobileOf(id)) {
    const found = await findMemberByIdOrMobile(id);
    return found.member || null;
  }
  const hit = await db.queryOne(
    'affiliate',
    `SELECT regno FROM member_master
     WHERE lower(COALESCE(loginid, '')) = lower(@id)
        OR lower(COALESCE(username, '')) = lower(@id)
        OR ('CO' || regno::text) = upper(@id)
        OR ('CG' || regno::text) = upper(@id)
        OR regno::text = @id
     ORDER BY regno LIMIT 1`,
    { id }
  );
  if (!hit) return null;
  return findMemberByRegno(Number(hit.regno));
}

router.get('/api/member/business-packages/lookup-member', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const q = str(req.query.id || req.query.memberId);
  if (!q) return bad(res, 'Enter a Member ID or mobile number to look up.');
  const found = await findMemberByIdOrMobile(q);
  if (!found.member) return res.status(404).json({ status: 'false', message: found.error });
  const target = found.member;
  const [eligibility, pkgStatus] = await Promise.all([
    evaluateMemberEligibility(target),
    hasActivePaidPackage(target.regno),
  ]);
  res.json({
    status: 'true',
    member: {
      regno: Number(target.regno),
      loginId: memberLoginId(target),
      name: [target.fname, target.lname].filter(Boolean).join(' ').trim() || memberLoginId(target),
      mobile: String(target.mobile || '').trim(),
      email: String(target.emailid || '').trim(),
      city: String(target.cityname || target.ocity || '').trim(),
      state: String(target.statename || '').trim(),
      isSelf: Number(target.regno) === Number(req.user.plid),
      hasActivePackage: pkgStatus.eligible,
      profileComplete: eligibility.profileComplete,
      profilePercent: eligibility.profilePercent,
      missingProfileFields: eligibility.missingProfileFields,
    },
  });
}));

router.post('/api/member/business-packages/purchase', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const payerRegno = Number(req.user.plid);
  const b = req.body || {};
  const paymentMode = String(b.paymentMode || '').toLowerCase();
  if (!['ewallet', 'cash'].includes(paymentMode)) return bad(res, 'Choose how you will pay: E-Wallet or Cash to admin');

  const payer = await findMemberByRegno(payerRegno);
  if (!payer) return res.status(404).json({ status: 'false', message: 'Member not found' });

  let m = payer;
  let regno = payerRegno;
  const rawTargetId = str(b.targetMemberId);
  if (rawTargetId) {
    const target = await resolveMemberByInput(rawTargetId);
    if (!target) return bad(res, `Target Member ID "${rawTargetId}" not found.`);
    m = target;
    regno = Number(target.regno);
  }
  const isForOther = regno !== payerRegno;

  // Neither KYC nor a complete profile is needed to buy a business package.

  const type = (await sellableTypes()).find((t) => t.name.toLowerCase() === String(b.businessType || '').trim().toLowerCase());
  if (!type) return bad(res, 'Select a business type');

  const packageId = posId(b.packageId);
  const pkg = await findPackage(type, packageId);
  if (!pkg) return bad(res, `Select a ${type.name} package`);

  // Area packages: the area this request covers. "Member chooses the area" packages: the state / district ... the
  // member picks now; older fixed-area packages: the area the admin set. If another member already holds that area,
  // the member is told who and must first send an area request to admin (no payment). Once admin accepts it (for that
  // same area), the member buys as usual.
  let chosenArea = null;
  let areaConflict = null;
  let acceptedAreaRequest = null;
  if (type.area === 'partner' && pkg.area_level) {
    if (pkg.area_choose) {
      const pick = readBuyerArea(String(pkg.area_level), b);
      if (pick.error) return bad(res, pick.error, { code: 'AREA_REQUIRED' });
      const pinError = await completePincodeArea(pick);
      if (pinError) return bad(res, pinError, { code: 'AREA_REQUIRED' });
      chosenArea = {
        area_level: pick.level, area_state: pick.state, area_zone: pick.zone,
        area_district: pick.district, area_taluk: pick.taluk, area_pincodes: pick.pincodes,
      };
    }
    const area = chosenArea || pkg;
    const holders = await areaHoldersFor(type.name, area, regno);
    if (holders.length) {
      const who = holdersText(holders);
      const found = await memberAreaRequest(regno, pkg.id);
      // A request for another area of this package does not count for this one.
      const request = found && sameRequestArea(found, pkg, area) ? found : null;
      if (found && !request && ['pending', 'accepted'].includes(found.status)) {
        return conflict(res, `${areaLabel(area)} already has a ${type.name} member: ${who}. You already have a request with admin for ${found.area_label}; cancel it first to ask for another area.`, {
          code: 'AREA_TAKEN', area: areaLabel(area), holders,
        });
      }
      if (request?.status !== 'accepted') {
        return conflict(res, request?.status === 'pending'
          ? `${areaLabel(area)} already has a ${type.name} member: ${who}. Your request is waiting for admin; you can buy once admin accepts it.`
          : `${areaLabel(area)} already has a ${type.name} member: ${who}. Choose another ${pkg.area_choose ? 'area' : 'package'}, or send a request to admin (no payment now).`, {
          code: 'AREA_TAKEN_REQUEST', area: areaLabel(area), holders,
          areaRequest: request ? areaRequestOut(request) : null,
        });
      }
      acceptedAreaRequest = request;
      areaConflict = `Admin accepted area request #${request.id}. Area ${areaLabel(area)} also held by: ${who}`.slice(0, 500);
    }
  }
  const price = Math.round(Number(pkg.current_price || 0) * 100) / 100;
  if (!(price >= 0)) return bad(res, 'This package has no valid price. Contact Admin.');
  let amount = price;

  const open = await db.queryOne(
    DB,
    `SELECT id, package_name FROM dbo.commerza_member_package_requests
     WHERE member_regno = @regno AND lower(business_type) = lower(@type) AND status IN ('paying', 'pending') LIMIT 1`,
    { regno, type: type.name }
  );
  if (open) return conflict(res, `Your ${type.name} request (${open.package_name}) is already waiting for admin approval.`);
  const active = await activePackageOfType(m, type);
  // Upgrade: an active package can be replaced by a higher one. The member pays the new price minus what the
  // current package was worth, and the new package's validity starts on approval (today + its days).
  let upgradeFrom = null;
  let upgradeCredit = 0;
  if (active) {
    if (active.status === 'pending') return conflict(res, `Your ${type.name} registration is already waiting for admin approval.`);
    if (b.upgrade !== true) {
      return conflict(res, `You already have an active ${type.name} package${active.expires_at ? ` until ${new Date(active.expires_at).toLocaleDateString('en-IN')}` : ''}. Choose a higher package to upgrade.`);
    }
    if (type.area === 'town_franchise') return bad(res, 'A Town Franchise package cannot be upgraded here. Contact Admin.');
    if (!active.fromRequest) return bad(res, `Your current ${type.name} package was activated by Admin, so it cannot be upgraded here. Contact Admin.`);
    if (Number(active.package_id) === Number(pkg.id)) return bad(res, `${pkg.name} is your current package. Choose a higher package to upgrade.`);
    // What the current package was worth: paid now plus any credit it got as an upgrade itself.
    // A coupon on the current package lowered what was paid, not what the package was worth.
    upgradeCredit = Math.round((Number(active.amount || 0) + Number(active.upgrade_credit || 0) + Number(active.coupon_discount || 0)) * 100) / 100;
    if (!(price > upgradeCredit)) {
      return bad(res, `${pkg.name} (${money(price)}) is not higher than your current ${active.package_name} (${money(upgradeCredit)}). Choose a higher package to upgrade.`);
    }
    amount = Math.round((price - upgradeCredit) * 100) / 100;
    upgradeFrom = active;
  }

  // Prime Seller: level, pincode and category; one partner per category in a pincode.
  let prime = null;
  if (type.area === 'prime_seller' && upgradeFrom) {
    // Upgrade keeps the Prime slot (level, pincode, category) of the current package.
    prime = {
      level: upgradeFrom.prime_level, pincode: upgradeFrom.prime_pincode,
      stateId: upgradeFrom.prime_state_id, stateName: upgradeFrom.prime_state_name, district: upgradeFrom.prime_district,
      categoryId: upgradeFrom.prime_category_id == null ? null : Number(upgradeFrom.prime_category_id),
      categoryName: upgradeFrom.prime_category_name,
    };
  } else if (type.area === 'prime_seller') {
    const levels = await P.getActivePrimeLevels();
    const level = String(b.primeLevel || levels[0]?.code || '').trim().toUpperCase();
    if (!levels.some((l) => l.code === level)) return bad(res, `Select ${levels.map((l) => l.label).join(' or ') || 'a Prime level'}`);
    const pin = await P.resolvePincode(b.primePincode);
    if (pin.error) return bad(res, pin.error);
    const category = await P.getPrimeCategory(b.primeCategoryId);
    if (!category) return bad(res, 'Select your business category');
    const acct = await findPartnerAccount(m, null, type.name);
    const holder = await P.findPrimeSlotHolder(pin.pincode, Number(category.id), acct?.pmid || 0);
    if (holder) return conflict(res, P.slotTakenMessage(holder, category.name, pin.pincode), { code: 'PRIME_SLOT_TAKEN' });
    prime = { level, ...pin, categoryId: Number(category.id), categoryName: category.name };
  }

  // Town Franchise: the territory pincode (one franchise per pincode) and the branch details.
  let franchise = null;
  if (type.area === 'town_franchise') {
    franchise = {
      pincode: str(b.franchisePincode),
      branch: str(b.franchiseBranch),
      place: str(b.franchisePlace),
      address: str(b.franchiseAddress),
    };
    const err = firstError([
      fval.checkPin(franchise.pincode, 'Territory pincode'),
      checkText(franchise.branch, 'Branch name', { required: true, min: 3, max: 150 }),
      checkText(franchise.place, 'Place', { required: false, max: 100 }),
      checkText(franchise.address, 'Counter address', { required: false, max: 300 }),
    ]);
    if (err) return bad(res, err);
    const own = await memberFranchise(regno);
    const clash = await fval.pincodeClash([franchise.pincode], own?.id || 0);
    if (clash) return conflict(res, `${clash}. Choose another pincode for your Town Franchise.`, { code: 'FRANCHISE_PIN_TAKEN' });
  }

  // Optional Direct Member ID (gets full direct referral commission without splitting)
  let directMemberRegno = null;
  let directMemberLoginId = null;
  const rawDirectId = str(b.directMemberId);
  if (rawDirectId) {
    let dm = await db.queryOne(
      'affiliate',
      `SELECT regno, COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS loginid
       FROM member_master
       WHERE lower(COALESCE(loginid, '')) = lower(@id)
          OR lower(COALESCE(username, '')) = lower(@id)
          OR ('CO' || regno::text) = upper(@id)
       ORDER BY regno LIMIT 1`,
      { id: rawDirectId }
    );
    if (!dm && mobileOf(rawDirectId)) { // a mobile number instead of the Member ID
      const found = await findMemberByIdOrMobile(rawDirectId);
      if (!found.member) return bad(res, `Direct Member: ${found.error}`);
      dm = { regno: found.member.regno, loginid: memberLoginId(found.member) };
    }
    if (!dm) return bad(res, `Direct Member ID "${rawDirectId}" not found.`);
    if (Number(dm.regno) === regno) return bad(res, 'You cannot enter your own Member ID as the Direct Member.');
    directMemberRegno = Number(dm.regno);
    directMemberLoginId = String(dm.loginid || rawDirectId).slice(0, 60);
  }

  // 1. Reserve the request. E-Wallet requests start as 'paying' until the wallet (another database) is debited.
  //    A coupon is checked and one of its uses taken in the same transaction, so it is used only if the request is saved.
  const couponCode = coupons.normCode(b.couponCode);
  const amountBeforeCoupon = amount;
  let couponDiscount = 0;
  let reserved;
  try {
    reserved = await db.tx(DB, async (t) => {
    let coupon = null;
    if (couponCode) {
      const claim = await coupons.claimCoupon(t, couponCode, amountBeforeCoupon, regno);
      if (claim.error) throw Object.assign(new Error(claim.error), { couponError: true });
      coupon = claim.coupon;
      couponDiscount = claim.discount;
      amount = Math.round((amountBeforeCoupon - couponDiscount) * 100) / 100;
    }
    const row = await t.queryOne(
      `INSERT INTO dbo.commerza_member_package_requests (
         member_regno, member_login, member_name, member_mobile, member_email,
         purchased_by_regno, purchased_by_login,
         business_type, area, package_id, package_code, package_name, list_price, offer_price, amount,
         duration_days, bonus_days, payment_mode, payment_status,
         prime_level, prime_pincode, prime_category_id, prime_category_name, prime_state_id, prime_state_name, prime_district,
         franchise_pincode, franchise_branch, franchise_place, franchise_address,
         direct_member_regno, direct_member_loginid, hsn_code, gst_rate,
         upgrade_from_id, upgrade_credit,
         coupon_id, coupon_code, coupon_discount,
         area_level, area_state, area_zone, area_district, area_taluk, area_pincodes, area_conflict, area_conflict_note,
         status
       ) VALUES (
         @regno, @login, @name, @mobile, @email,
         @payerRegno, @payerLogin,
         @type, @area, @pkgId, @pkgCode, @pkgName, @listPrice, @offerPrice, @amount,
         @days, @bonus, @mode, @payStatus,
         @level, @pincode, @cid, @cname, @sid, @sname, @district,
         @frPin, @frBranch, @frPlace, @frAddress,
         @directRegno, @directLogin, @hsn, @gst,
         @upgradeFrom, @upgradeCredit,
         @couponId, @couponCode, @couponDiscount,
         @aLevel, @aState, @aZone, @aDistrict, @aTaluk, @aPincodes, @aConflict, @aConflictNote,
         @status
       ) RETURNING *`,
      {
        regno, login: memberLoginId(m), name: [m.fname, m.lname].filter(Boolean).join(' ').trim(),
        mobile: String(m.mobile || '').trim(), email: String(m.emailid || '').trim(),
        payerRegno, payerLogin: memberLoginId(payer),
        type: type.name, area: type.area, pkgId: Number(pkg.id), pkgCode: pkg.code || '', pkgName: pkg.name,
        listPrice: Number(pkg.price || 0), offerPrice: pkg.offer_active ? Number(pkg.offer_price) : null, amount,
        days: Number(pkg.duration_days || 365), bonus: Number(pkg.bonus_days || 0),
        mode: paymentMode,
        payStatus: paymentMode === 'cash' ? 'unpaid' : (amount > 0 ? 'paying' : 'paid'),
        level: prime?.level || null, pincode: prime?.pincode || null, cid: prime?.categoryId || null,
        cname: prime?.categoryName || null, sid: prime?.stateId || null, sname: prime?.stateName || null,
        district: prime?.district || null,
        frPin: franchise?.pincode || null, frBranch: franchise?.branch || null,
        frPlace: franchise?.place || null, frAddress: franchise?.address || null,
        directRegno: directMemberRegno, directLogin: directMemberLoginId,
        hsn: pkg.hsn_code || DEFAULT_PACKAGE_HSN,
        gst: pkg.gst_rate == null ? DEFAULT_PACKAGE_GST_RATE : Number(pkg.gst_rate),
        upgradeFrom: upgradeFrom ? Number(upgradeFrom.id) : null,
        upgradeCredit,
        couponId: coupon ? Number(coupon.id) : null,
        couponCode: coupon ? coupon.code : '',
        couponDiscount,
        aLevel: chosenArea?.area_level || null, aState: chosenArea?.area_state || null, aZone: chosenArea?.area_zone || null,
        aDistrict: chosenArea?.area_district || null, aTaluk: chosenArea?.area_taluk || null, aPincodes: chosenArea?.area_pincodes || null,
        aConflict: Boolean(areaConflict), aConflictNote: areaConflict || '',
        status: paymentMode === 'ewallet' && amount > 0 ? 'paying' : 'pending',
      }
    );
    if (coupon) await coupons.recordCouponUsage(t, coupon, row, amountBeforeCoupon, couponDiscount);
    return row;
    });
  } catch (e) {
    if (e && e.couponError) return bad(res, `Coupon ${couponCode}: ${e.message}`, { code: 'COUPON_INVALID' });
    if (e && e.code === '23505') {
      const which = String(e.constraint || e.message);
      if (/prime_slot/.test(which)) {
        return conflict(res, 'Another member just asked for this category in this pincode. Choose another category.', { code: 'PRIME_SLOT_TAKEN' });
      }
      if (/franchise_pin/.test(which)) {
        return conflict(res, 'Another member is already waiting for a Town Franchise in this pincode. Choose another pincode.', { code: 'FRANCHISE_PIN_TAKEN' });
      }
      return conflict(res, `Your ${type.name} request is already waiting for admin approval.`);
    }
    throw e;
  }

  // 2. E-Wallet: debit now; the amount is held until admin approves, and refunded if admin rejects.
  if (reserved.status === 'paying') {
    let balanceAfter;
    try {
      balanceAfter = await db.tx('affiliate', async (t) => {
        const row = await t.queryOne(
          `UPDATE member_performance
           SET available_fund = COALESCE(available_fund, 0) - @amt,
               used_fund = COALESCE(used_fund, 0) + @amt
           WHERE regno = @regno AND COALESCE(available_fund, 0) >= @amt
           RETURNING available_fund`,
          { regno: payerRegno, amt: amount }
        );
        if (!row) return null;
        await t.exec(
          `INSERT INTO tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
           VALUES (@regno, 'Dr', @amt, @regno, NOW(), @remark, 1, 1, 1, 1, @bal, 'BUSINESS PACKAGE')`,
          { regno: payerRegno, amt: amount, remark: `${type.name} package: ${pkg.name}${isForOther ? ` for ${memberLoginId(m)}` : ''} (request #${reserved.id})`, bal: Number(row.available_fund) }
        );
        return Number(row.available_fund);
      });
    } catch (e) {
      await releaseCoupon(reserved.id, 'E-Wallet payment failed');
      await db.exec(DB, 'DELETE FROM dbo.commerza_member_package_requests WHERE id = @id', { id: reserved.id }).catch(() => {});
      throw e;
    }
    if (balanceAfter === null) {
      await releaseCoupon(reserved.id, 'Insufficient E-Wallet balance');
      await db.exec(DB, 'DELETE FROM dbo.commerza_member_package_requests WHERE id = @id', { id: reserved.id });
      return bad(res, `Insufficient E-Wallet balance. Required: ${money(amount)}. Add funds to your E-Wallet or choose Cash to admin.`, { code: 'INSUFFICIENT_WALLET' });
    }
    reserved = await db.queryOne(
      DB,
      "UPDATE dbo.commerza_member_package_requests SET status = 'pending', payment_status = 'paid', updated_at = NOW() WHERE id = @id RETURNING *",
      { id: reserved.id }
    );
  }

  // 3. E-Wallet: already paid, so the package is approved now (no admin step). If that cannot be done (e.g. the
  //    Prime slot or franchise pincode was taken meanwhile), the request stays pending for admin as before.
  //    A coupon that covers the whole amount leaves nothing to collect, so that is approved now too, also for cash.
  const freeByCoupon = couponDiscount > 0 && amount === 0;
  // The admin-accepted area request is used up by this purchase (a new purchase needs a new request).
  if (acceptedAreaRequest) {
    await db.exec(
      DB,
      "UPDATE dbo.commerza_package_area_requests SET status = 'used', used_request_id = @rid, updated_at = NOW() WHERE id = @id AND status = 'accepted'",
      { id: Number(acceptedAreaRequest.id), rid: Number(reserved.id) }
    );
  }
  let autoApproved = false;
  let autoNote = '';
  // A purchase whose area admin already accepted goes on as usual (E-Wallet: activated now; cash: pending for admin).
  // Bulk Marketers packages below State level wait for admin, who gives the marketer its higher levels on approval.
  const needsAdminLevels = needsLevelReview(type.name, chosenArea?.area_level || pkg.area_level);
  if ((paymentMode === 'ewallet' || freeByCoupon) && reserved.status === 'pending' && (!areaConflict || acceptedAreaRequest) && !needsAdminLevels) {
    try {
      const out = await approvePendingRequest(Number(reserved.id), freeByCoupon
        ? { by: 'Auto (100% coupon)', body: { paymentMode: 'cash', amount: 0, notes: `Nothing to pay: coupon ${couponCode}` } }
        : { by: 'Auto (E-Wallet payment)' });
      if (out.done) {
        reserved = out.done;
        autoApproved = true;
        autoNote = `${out.done.invoice_number ? ` Tax invoice ${out.done.invoice_number} issued.` : ''}${out.commissionNote}`;
      } else {
        console.warn('[business-packages] auto-approval left for admin', reserved.id, out.error);
      }
    } catch (e) {
      console.error('[business-packages] auto-approval failed', reserved.id, e.message);
    }
  }

  const couponPart = couponDiscount > 0 ? ` - coupon ${money(couponDiscount)}` : '';
  const upgradeNote = upgradeFrom
    ? ` Upgrade from ${upgradeFrom.package_name}: ${money(price)} - ${money(upgradeCredit)}${couponPart} = ${money(amount)}. The new package runs ${autoApproved ? 'from today' : 'from approval'} for ${Number(pkg.duration_days || 365) + Number(pkg.bonus_days || 0)} days.`
    : '';
  const couponNote = couponDiscount > 0 && !upgradeFrom
    ? ` Coupon ${couponCode} saved you ${money(couponDiscount)}.`
    : '';
  let message;
  if (freeByCoupon) {
    message = autoApproved
      ? `${pkg.name} (${type.name}) activated. Nothing to pay. It is now active in your partner panel.${autoNote}`
      : `${pkg.name} (${type.name}) request sent to admin for approval. Nothing to pay.`;
  } else if (paymentMode === 'cash') {
    message = `${pkg.name} (${type.name}) request sent to admin. Pay ${money(amount)} to admin; the package opens in your partner panel once admin approves it.`;
  } else if (autoApproved) {
    message = `${pkg.name} (${type.name}) bought with your E-Wallet (${money(amount)}) and activated. It is now active in your partner panel.${autoNote}`;
  } else {
    message = `${pkg.name} (${type.name}) bought with your E-Wallet and sent to admin for approval. ${money(amount)} is held and refunded if admin rejects the request.`;
  }
  res.status(201).json({
    status: 'true',
    autoApproved,
    message: message + couponNote + upgradeNote
      + (areaConflict && !acceptedAreaRequest ? ' This area already has a member, so admin has been alerted and will decide on your request.' : ''),
    request: requestOut(reserved),
    walletBalance: await memberWalletBalance(payerRegno),
  });
}));

router.post('/api/member/business-packages/:id/cancel', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = Number(req.user.plid);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_member_package_requests
     SET status = 'cancelled', reject_reason = 'Cancelled by member', updated_at = NOW()
     WHERE id = @id AND (member_regno = @regno OR purchased_by_regno = @regno) AND status = 'pending'
     RETURNING *`,
    { id: posId(req.params.id), regno }
  );
  if (!row) return conflict(res, 'Only a request still waiting for admin approval can be cancelled.');
  const refundNote = await refundIfPaid(row, 'cancelled');
  await releaseCoupon(row.id, 'Cancelled by member');
  await reopenAreaRequest(row.id);
  res.json({ status: 'true', message: `Request cancelled.${refundNote}`, walletBalance: await memberWalletBalance(regno) });
}));

/**
 * Checkout: is the area the member picked ("member chooses the area" packages) free? Query: businessType, packageId,
 * targetMemberId (buying for another member), areaState / areaZone / areaDistrict / areaTaluk / areaPincodes (comma separated).
 * Returns { area, holders, areaRequest }: holders = other members who hold it now; areaRequest = the buyer's request
 * to admin for this same area (pending / accepted / rejected), if any. Nothing is reserved.
 */
router.get('/api/member/business-packages/area-check', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const q = req.query || {};
  let regno = Number(req.user.plid);
  if (str(q.targetMemberId)) {
    const m = await resolveMemberByInput(String(q.targetMemberId));
    if (!m) return bad(res, `Target Member ID "${str(q.targetMemberId)}" not found.`);
    regno = Number(m.regno);
  }
  const type = (await sellableTypes()).find((t) => t.name.toLowerCase() === String(q.businessType || '').trim().toLowerCase());
  if (!type || type.area !== 'partner') return bad(res, 'Select a business type');
  const pkg = await findPackage(type, posId(q.packageId));
  if (!pkg) return bad(res, `Select a ${type.name} package`);
  if (!pkg.area_level) return res.json({ status: 'true', area: '', holders: [], areaRequest: null });
  let area = pkg;
  if (pkg.area_choose) {
    const pick = readBuyerArea(String(pkg.area_level), q);
    if (pick.error) return bad(res, pick.error, { code: 'AREA_REQUIRED' });
    const pinError = await completePincodeArea(pick);
    if (pinError) return bad(res, pinError, { code: 'AREA_REQUIRED' });
    area = {
      area_level: pick.level, area_state: pick.state, area_zone: pick.zone,
      area_district: pick.district, area_taluk: pick.taluk, area_pincodes: pick.pincodes,
    };
  }
  const [holders, found] = await Promise.all([areaHoldersFor(type.name, area, regno), memberAreaRequest(regno, pkg.id)]);
  const request = found && sameRequestArea(found, pkg, area) ? found : null;
  res.json({ status: 'true', area: areaLabel(area), holders, areaRequest: request ? areaRequestOut(request) : null });
}));

/**
 * Area request: the area of a fixed-area package (e.g. a state) already has a member, so the member asks admin to let
 * them have it too. No payment. Body: businessType, packageId, targetMemberId (buying for another member), note.
 */
router.post('/api/member/business-packages/area-request', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const b = req.body || {};
  const payerRegno = Number(req.user.plid);
  const payer = await findMemberByRegno(payerRegno);
  if (!payer) return res.status(404).json({ status: 'false', message: 'Member not found' });
  let m = payer;
  if (str(b.targetMemberId)) {
    m = await resolveMemberByInput(b.targetMemberId);
    if (!m) return bad(res, `Target Member ID "${str(b.targetMemberId)}" not found.`);
  }
  const regno = Number(m.regno);
  const type = (await sellableTypes()).find((t) => t.name.toLowerCase() === String(b.businessType || '').trim().toLowerCase());
  if (!type || type.area !== 'partner') return bad(res, 'Select a business type');
  const pkg = await findPackage(type, posId(b.packageId));
  if (!pkg) return bad(res, `Select a ${type.name} package`);
  if (!pkg.area_level) return bad(res, `${pkg.name} is not an area package: buy it directly.`);
  // "Member chooses the area": the area the member picked (same body fields as the purchase).
  let chosen = null;
  if (pkg.area_choose) {
    const pick = readBuyerArea(String(pkg.area_level), b);
    if (pick.error) return bad(res, pick.error, { code: 'AREA_REQUIRED' });
    const pinError = await completePincodeArea(pick);
    if (pinError) return bad(res, pinError, { code: 'AREA_REQUIRED' });
    chosen = {
      area_level: pick.level, area_state: pick.state, area_zone: pick.zone,
      area_district: pick.district, area_taluk: pick.taluk, area_pincodes: pick.pincodes,
    };
  }
  const area = chosen || pkg;

  const holders = await areaHoldersFor(type.name, area, regno);
  if (!holders.length) return bad(res, `${areaLabel(area)} is free now: you can buy ${pkg.name} directly.`, { code: 'AREA_FREE' });
  const open = await memberAreaRequest(regno, pkg.id);
  const sameOpen = open && sameRequestArea(open, pkg, area);
  if (open?.status === 'pending') {
    return conflict(res, sameOpen ? 'Your request for this area is already waiting for admin.' : `Your request for ${open.area_label} is already waiting for admin. Cancel it first to ask for another area.`);
  }
  if (open?.status === 'accepted') {
    return conflict(res, sameOpen ? 'Admin already accepted your request: you can buy this package now.' : `Admin already accepted your request for ${open.area_label}. Cancel it first to ask for another area.`);
  }

  const note = String(b.note || '').trim().slice(0, 300);
  let row;
  try {
    row = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_package_area_requests
         (member_regno, member_login, member_name, member_mobile, requested_by_regno, requested_by_login,
          business_type, package_id, package_name, area_label, holders_note, note,
          area_level, area_state, area_zone, area_district, area_taluk, area_pincodes)
       VALUES (@regno, @login, @name, @mobile, @byRegno, @byLogin, @type, @pkgId, @pkgName, @area, @holders, @note,
          @aLevel, @aState, @aZone, @aDistrict, @aTaluk, @aPincodes)
       RETURNING *`,
      {
        regno, login: memberLoginId(m), name: [m.fname, m.lname].filter(Boolean).join(' ').trim(),
        mobile: String(m.mobile || '').trim(), byRegno: payerRegno, byLogin: memberLoginId(payer),
        type: type.name, pkgId: Number(pkg.id), pkgName: pkg.name, area: areaLabel(area).slice(0, 300),
        holders: holdersText(holders).slice(0, 500), note,
        aLevel: chosen?.area_level || null, aState: chosen?.area_state || null, aZone: chosen?.area_zone || null,
        aDistrict: chosen?.area_district || null, aTaluk: chosen?.area_taluk || null, aPincodes: chosen?.area_pincodes || null,
      }
    );
  } catch (e) {
    if (e && e.code === '23505') return conflict(res, 'A request for this area is already with admin.');
    throw e;
  }
  res.status(201).json({
    status: 'true',
    message: `Request sent to admin for ${pkg.name} (${areaLabel(area)}). Nothing to pay now; once admin accepts, you can buy the package.`,
    areaRequest: areaRequestOut(row),
  });
}));

router.post('/api/member/business-packages/area-request/:id/cancel', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = Number(req.user.plid);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_package_area_requests SET status = 'cancelled', updated_at = NOW()
     WHERE id = @id AND (member_regno = @regno OR requested_by_regno = @regno) AND status IN ('pending', 'accepted')
     RETURNING *`,
    { id: posId(req.params.id), regno }
  );
  if (!row) return conflict(res, 'Only a waiting or accepted area request can be cancelled.');
  res.json({ status: 'true', message: 'Area request cancelled.' });
}));

// ---- Partner --------------------------------------------------------------------------------------------------

/**
 * The ZzOON tax invoice of an approved, paid package request, as a row of commerza_company_invoices.
 * Requests approved before invoices existed get theirs now (dated today, next CGPL number), so every paid
 * package can be downloaded. Returns null for requests not approved yet and for free packages.
 */
async function ensureRequestInvoice(request) {
  if (request.invoice_id) {
    const inv = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_company_invoices WHERE id = @id', { id: Number(request.invoice_id) });
    if (inv) return inv;
  }
  if (request.status !== 'approved') return null;
  // What was actually collected: the shop subscription / Prime payment written at approval, else the request amount.
  let paid = null;
  if (request.subscription_id) {
    paid = await db.scalar(DB, 'SELECT amount_paid FROM dbo.commerza_partner_subscriptions WHERE id = @id', { id: Number(request.subscription_id) });
  } else if (request.prime_payment_id) {
    paid = await db.scalar(DB, 'SELECT amount FROM dbo.commerza_prime_payments WHERE id = @id', { id: Number(request.prime_payment_id) });
  }
  const amount = Number(paid ?? request.amount ?? 0);
  if (!(amount > 0)) return null;
  const m = await findMemberByRegno(Number(request.member_regno));
  return db.tx(DB, async (t) => {
    const row = await t.queryOne('SELECT * FROM dbo.commerza_member_package_requests WHERE id = @id FOR UPDATE', { id: Number(request.id) });
    if (row.invoice_id) return t.queryOne('SELECT * FROM dbo.commerza_company_invoices WHERE id = @id', { id: Number(row.invoice_id) });
    const inv = await companyInvoice.createPackageInvoice(t, row, m, amount, 'system');
    if (inv) {
      await t.exec(
        `UPDATE dbo.commerza_member_package_requests SET invoice_id = @invoiceId, invoice_number = @invoiceNumber, updated_at = NOW()
         WHERE id = @id`,
        { id: Number(row.id), invoiceId: Number(inv.id), invoiceNumber: inv.invoice_number }
      );
    }
    return inv;
  });
}

async function sendRequestInvoice(res, request) {
  const inv = request && await ensureRequestInvoice(request);
  if (!inv) {
    return res.status(404).json({
      status: 'false',
      message: request && request.status !== 'approved'
        ? 'The invoice is issued when admin approves this package.'
        : 'No invoice for this package (nothing was paid).',
    });
  }
  res.json({ status: 'true', invoiceNumber: inv.invoice_number, html: companyInvoice.renderCompanyInvoiceHtml(inv) });
}

router.get('/api/member/business-packages/:id/invoice', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const request = await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_member_package_requests
     WHERE id = @id AND (member_regno = @regno OR purchased_by_regno = @regno)`,
    { id: posId(req.params.id), regno: Number(req.user.plid) }
  );
  await sendRequestInvoice(res, request);
}));

/**
 * Every activated (approved, not expired), paid package of a member on one invoice page
 * (companyInvoice.renderCombinedInvoiceHtml). Issues missing invoices the same way as the single download.
 */
async function sendActivatedInvoices(res, regno) {
  const rows = regno ? await db.query(
    DB,
    `SELECT * FROM dbo.commerza_member_package_requests
     WHERE (member_regno = @regno OR purchased_by_regno = @regno)
       AND status = 'approved' AND (expires_at IS NULL OR expires_at > NOW()) AND amount > 0
     ORDER BY id`,
    { regno: Number(regno) }
  ) : [];
  const invoices = [];
  for (const r of rows) {
    const inv = await ensureRequestInvoice(r);
    if (inv) invoices.push(inv);
  }
  if (!invoices.length) return res.status(404).json({ status: 'false', message: 'No invoices yet: invoices are issued for paid, activated packages.' });
  res.json({
    status: 'true',
    invoiceNumbers: invoices.map((i) => i.invoice_number),
    html: companyInvoice.renderCombinedInvoiceHtml(invoices),
  });
}

router.get('/api/member/business-packages/invoices', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  await sendActivatedInvoices(res, Number(req.user.plid));
}));

router.get('/api/partner/my-packages/invoices', ...partnerGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  await sendActivatedInvoices(res, await memberRegnoForPartner(Number(req.user.pmid), Number(req.user.memberRegno || 0)));
}));

/** Partner Panel → My Packages: invoice of a package request of the member who owns this shop. */
router.get('/api/partner/my-packages/:id/invoice', ...partnerGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = await memberRegnoForPartner(Number(req.user.pmid), Number(req.user.memberRegno || 0));
  const request = regno ? await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_member_package_requests
     WHERE id = @id AND (member_regno = @regno OR purchased_by_regno = @regno)`,
    { id: posId(req.params.id), regno: Number(regno) }
  ) : null;
  await sendRequestInvoice(res, request);
}));

router.get('/api/partner/my-packages', ...partnerGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = await memberRegnoForPartner(Number(req.user.pmid), Number(req.user.memberRegno || 0));
  const requests = regno ? await memberRequests(regno) : [];
  const fr = regno ? await memberFranchise(regno) : null;
  const franchiseActive = Boolean(fr && fr.approval_status === 'approved' && !fr.expired && String(fr.status).toUpperCase() === 'ACTIVE');
  // The business type chosen at Register Shop: the panel shows that package's status first.
  const reg = await db.queryOne(
    DB,
    `SELECT COALESCE(t.name, b.business_type) AS business_type, t.id AS type_id, t.area, t.menu_keys
     FROM dbo.commerza_partner_business_type b
     LEFT JOIN dbo.commerza_package_types t
       ON t.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(t.name) = lower(b.business_type))
     WHERE b.pmid = @pmid`,
    { pmid: Number(req.user.pmid) }
  );
  // A shop shows only the packages of its own business type (the member's other shops have their own logins).
  const own = reg ? requests.filter((r) => r.businessType.toLowerCase() === String(reg.business_type).toLowerCase()) : requests;
  res.json({
    status: 'true',
    requests: own,
    // Every package of the member (all shop types): the Invoice / Package downloads cover them all.
    allRequests: requests,
    franchise: fr ? { active: franchiseActive, code: fr.code, name: fr.name, expiresAt: fr.expires_at || null } : null,
    registeredType: reg ? { id: reg.type_id == null ? null : Number(reg.type_id), name: reg.business_type, area: reg.area || 'partner' } : null,
    // Partner panel menus admin enabled for this shop type (Partner Menu Access). null = no recorded type: show all.
    menus: reg ? resolveMenuKeys({ name: reg.business_type, area: reg.area || 'partner', menu_keys: reg.menu_keys }) : null,
  });
}));

/** Approved Town Franchise: signs a franchise portal session, so the partner opens it without a separate password. */
router.post('/api/partner/franchise-session', ...partnerGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = await memberRegnoForPartner(Number(req.user.pmid), Number(req.user.memberRegno || 0));
  const fr = regno ? await memberFranchise(regno) : null;
  if (!fr) return res.status(404).json({ status: 'false', message: 'No Town Franchise package. Buy one in Member Portal → Business Packages.' });
  if (fr.approval_status !== 'approved') {
    return res.status(403).json({ status: 'false', message: 'Your Town Franchise is waiting for admin approval.' });
  }
  if (fr.expired || String(fr.status).toUpperCase() !== 'ACTIVE') {
    return res.status(403).json({ status: 'false', message: 'Your Town Franchise is not active (expired or stopped by admin). Renew it in Member Portal → Business Packages.' });
  }
  await db.exec(DB, 'UPDATE dbo.commerza_franchises SET last_login_at = NOW() WHERE id = @id', { id: fr.id })
    .catch((e) => console.error('[business-packages] could not record franchise login time:', e.message));
  const token = signToken({
    userType: 'franchise', franchiseId: fr.id, did: fr.id, code: fr.code, name: fr.name, email: fr.email || '',
  });
  const { password_hash: _ph, expired: _ex, ...franchise } = fr;
  res.json({ status: 'true', token, franchise });
}));

// ---- Admin ----------------------------------------------------------------------------------------------------

router.get('/api/admin/member-package-requests', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const status = String(req.query.status || '').toLowerCase();
  const businessType = String(req.query.businessType || '').trim();
  const search = String(req.query.search || '').trim();
  const where = ["r.status <> 'paying'"];
  const params = { limit, offset };
  if (['pending', 'approved', 'rejected', 'cancelled'].includes(status)) { where.push('r.status = @status'); params.status = status; }
  if (businessType) { where.push('lower(r.business_type) = lower(@btype)'); params.btype = businessType; }
  // kind=upgrade: only upgrades of an active package; kind=new: only first purchases.
  const kind = String(req.query.kind || '').toLowerCase();
  // packageId + packageType: one package of one business type (package ids repeat between the types' tables).
  if (/^\d+$/.test(String(req.query.packageId || '')) && String(req.query.packageType || '').trim()) {
    where.push('r.package_id = @pkgId AND lower(r.business_type) = lower(@pkgType)');
    params.pkgId = Number(req.query.packageId);
    params.pkgType = String(req.query.packageType).trim();
  }
  if (kind === 'upgrade') where.push('r.upgrade_from_id IS NOT NULL');
  if (kind === 'new') where.push('r.upgrade_from_id IS NULL');
  // areaConflict=1: only requests whose area already had another member (admin alert).
  if (String(req.query.areaConflict || '') === '1') where.push('r.area_conflict');
  if (search) {
    where.push(`(r.member_login ILIKE @like OR r.member_name ILIKE @like OR r.member_mobile ILIKE @like
                 OR r.member_email ILIKE @like OR r.package_name ILIKE @like OR COALESCE(r.prime_pincode, '') ILIKE @like
                 OR COALESCE(r.franchise_pincode, '') ILIKE @like OR COALESCE(r.purchased_by_login, '') ILIKE @like
                 OR COALESCE(r.direct_member_loginid, '') ILIKE @like)`);
    params.like = `%${search}%`;
  }
  const whereSql = where.join(' AND ');
  const [rows, total, counts, upgradesPending, types, areaAlertsPending, packageRows] = await Promise.all([
    // Upgrades also carry the package they replace (its name and current expiry).
    db.query(DB, `SELECT r.*, o.package_name AS upgrade_from_name, o.expires_at AS upgrade_from_expires_at,
                         p.area_level AS pkg_area_level, p.area_state AS pkg_area_state, p.area_zone AS pkg_area_zone,
                         p.area_district AS pkg_area_district, p.area_taluk AS pkg_area_taluk, p.area_pincodes AS pkg_area_pincodes
                  FROM dbo.commerza_member_package_requests r
                  LEFT JOIN dbo.commerza_member_package_requests o ON o.id = r.upgrade_from_id
                  LEFT JOIN dbo.commerza_packages p ON p.id = r.package_id AND r.area = 'partner'
                  WHERE ${whereSql} ORDER BY r.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_member_package_requests r WHERE ${whereSql}`, params),
    db.query(DB, "SELECT status, COUNT(*)::int AS n FROM dbo.commerza_member_package_requests WHERE status <> 'paying' GROUP BY status"),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_member_package_requests WHERE status = 'pending' AND upgrade_from_id IS NOT NULL"),
    sellableTypes(),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_member_package_requests WHERE status = 'pending' AND area_conflict"),
    db.query(DB, `SELECT DISTINCT package_id, package_name, business_type FROM dbo.commerza_member_package_requests
                  WHERE status <> 'paying' AND package_id IS NOT NULL ORDER BY business_type, package_name`),
  ]);
  const extraRegnos = [...new Set(
    rows.flatMap((r) => [Number(r.purchased_by_regno || 0), Number(r.direct_member_regno || 0)]).filter((n) => n > 0)
  )];
  const extraNameMap = new Map();
  if (extraRegnos.length > 0) {
    const ms = await db.query(
      'affiliate',
      "SELECT regno, TRIM(CONCAT_WS(' ', fname, lname)) AS name FROM dbo.member_master WHERE regno = ANY(@ids::bigint[])",
      { ids: extraRegnos }
    ).catch(() => []);
    for (const m of ms) extraNameMap.set(Number(m.regno), m.name || '');
  }
  res.json({
    status: 'true',
    requests: rows.map((r) => ({
      ...requestOut(r),
      purchasedByName: r.purchased_by_regno ? (extraNameMap.get(Number(r.purchased_by_regno)) || '') : '',
      directMemberName: r.direct_member_regno ? (extraNameMap.get(Number(r.direct_member_regno)) || '') : '',
      upgradeFromName: r.upgrade_from_name || '',
      upgradeFromExpiresAt: r.upgrade_from_expires_at || null,
    })),
    pagination: buildPagination(page, limit, Number(total || 0)),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
    upgradesPending: Number(upgradesPending || 0),
    // Pending requests for an area another member already holds: admin must decide.
    areaAlertsPending: Number(areaAlertsPending || 0),
    businessTypes: types.map((t) => t.name),
    packages: packageRows.map((p) => ({ id: Number(p.package_id), name: p.package_name || '', businessType: p.business_type })),
    paymentModes: Object.entries(P.PAYMENT_MODES).map(([value, label]) => ({ value, label })),
  });
}));

/**
 * Approves a Town Franchise request inside the approval transaction: creates (or renews) the member's franchise as
 * approved and ACTIVE with the requested pincode, and records the purchase the referral commission points at.
 * The franchise portal is opened from the partner panel, so the stored password is random and never used.
 */
async function approveTownFranchise(t, row, m, pay, effectiveDays) {
  const regno = Number(row.member_regno);
  const pkg = await t.queryOne('SELECT * FROM dbo.commerza_franchise_packages WHERE id = @id', { id: row.package_id });
  const existing = await memberFranchise(regno, t);
  const exceptId = existing?.id || 0;
  const phone = fval.cleanMobile(m.mobile);
  const email = String(m.emailid || '').trim().toLowerCase();
  const [phoneTaken, emailTaken] = await Promise.all([
    phone ? fval.identifierTaken({ phone, email: '', exceptId }) : null,
    email ? fval.identifierTaken({ phone: '', email, exceptId }) : null,
  ]);
  let code = existing?.code;
  if (!code) {
    code = `FRN${regno}`;
    if (await t.queryOne('SELECT 1 AS x FROM dbo.commerza_franchises WHERE UPPER(code) = @code', { code })) {
      code = `FRN${regno}${crypto.randomInt(100, 999)}`;
    }
  }
  const shopLogin = await t.queryOne(
    `SELECT pl.password
     FROM dbo.portal_login pl
     LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
     WHERE b.member_regno = @regno
        OR lower(pl.loginid) IN (lower(@loginid), lower(@username))
     ORDER BY (b.member_regno = @regno) DESC, pl.plid ASC
     LIMIT 1`,
    { regno, loginid: m.loginid || '', username: m.username || '' }
  );
  // Town Franchise and its owning shop intentionally share the same login password.
  // portal_login stores the legacy reversible value; the franchise table stores a one-way scrypt hash.
  const shopPassword = shopLogin?.password ? Decryptword(shopLogin.password) : '';
  const values = {
    code,
    name: row.franchise_branch,
    owner: [m.fname, m.lname].filter(Boolean).join(' ').trim() || row.member_login,
    phone: phoneTaken ? '' : phone,
    email: emailTaken ? '' : email,
    addr: row.franchise_address || '',
    place: row.franchise_place || '',
    pin: row.franchise_pincode,
    facility: `${row.franchise_branch} Town Centre`,
    quick: Boolean(pkg?.quick_delivery_included),
    comm: Number(pkg?.commission_rate || 10),
    pwHash: hashStaffPassword(shopPassword || crypto.randomBytes(12).toString('hex')),
    regno,
    pkgId: pkg ? Number(pkg.id) : null,
    pkgName: row.package_name,
    pkgAmt: Number(pay.amount || 0),
    payStatus: pay.mode === 'member_ewallet' ? 'paid_wallet' : 'paid_admin',
    bonusDays: Number(row.bonus_days || 0),
    days: effectiveDays,
    features: JSON.stringify(pkg?.features_json || []),
    existingId: exceptId,
  };
  const fr = existing
    ? await t.queryOne(
      `UPDATE dbo.commerza_franchises
       SET name = @name, status = 'ACTIVE', owner_name = @owner, phone = @phone, email = @email,
           counter_address = @addr, place = @place, pincode = @pin, requested_pincode = @pin,
           facility_name = @facility, quick_delivery_enabled = @quick, commission_rate = @comm,
           password_hash = @pwHash,
           package_id = @pkgId, package_name = @pkgName, package_amount = @pkgAmt, payment_status = @payStatus,
           approval_status = 'approved', bonus_days = @bonusDays, effective_days = @days, features_json = @features::jsonb,
           reject_reason = '', approved_at = NOW(), starts_at = NOW(),
           expires_at = NOW() + (@days::int * INTERVAL '1 day'), updated_at = NOW()
       WHERE id = @existingId RETURNING id`,
      values
    )
    : await t.queryOne(
      `INSERT INTO dbo.commerza_franchises
        (code, name, tier, status, owner_name, phone, email, counter_address, place, pincode,
         facility_name, quick_delivery_enabled, commission_rate, password_hash,
         member_regno, requested_pincode, package_id, package_name, package_amount, payment_status, approval_status,
         bonus_days, effective_days, features_json, approved_at, starts_at, expires_at)
       VALUES
        (@code, @name, 'Town', 'ACTIVE', @owner, @phone, @email, @addr, @place, @pin,
         @facility, @quick, @comm, @pwHash,
         @regno, @pin, @pkgId, @pkgName, @pkgAmt, @payStatus, 'approved',
         @bonusDays, @days, @features::jsonb, NOW(), NOW(), NOW() + (@days::int * INTERVAL '1 day'))
       RETURNING id`,
      values
    );
  const franchiseId = Number(fr.id);
  await t.exec('DELETE FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @id', { id: franchiseId });
  await t.exec(
    'INSERT INTO dbo.commerza_franchise_pincodes (franchise_id, pincode) VALUES (@id, @pin) ON CONFLICT DO NOTHING',
    { id: franchiseId, pin: row.franchise_pincode }
  );

  let commission = null;
  if (pkg) {
    const purchase = await t.queryOne(
      `INSERT INTO dbo.commerza_franchise_purchases
        (member_regno, package_id, package_code, package_name, amount, list_price, offer_price,
         duration_days, bonus_days, effective_days, features_json, commission_rate, quick_delivery_included,
         payment_status, status, franchise_id, purchased_at, applied_at)
       VALUES (@regno, @pkgId, @pkgCode, @pkgName, @amount, @listPrice, @offerPrice,
         @duration, @bonusDays, @days, @features::jsonb, @comm, @quick,
         @payStatus, 'approved', @fid, NOW(), NOW())
       RETURNING id`,
      {
        ...values, pkgCode: pkg.code || row.package_code || '', amount: Number(pay.amount || 0),
        listPrice: Number(row.list_price || 0), offerPrice: row.offer_price, duration: Number(row.duration_days || 365),
        fid: franchiseId,
      }
    );
    if (pay.amount > 0) {
      commission = {
        source: 'town_franchise', purchaseId: Number(purchase.id), buyerRegno: regno, package: pkg,
        amountPaid: pay.amount, commissionBaseAmount: Number(row.list_price || pkg.price || 0),
      };
    }
  }
  return { franchiseId, commission };
}

/** Cash request: how admin collected the money. E-Wallet requests were paid at purchase. */
function readCashPayment(body, row) {
  const mode = String(body.paymentMode || '').toLowerCase();
  if (!P.PAYMENT_MODES[mode]) return { error: 'Select how the payment was collected' };
  const amount = body.amount === undefined || body.amount === '' ? Number(row.amount) : Math.round(Number(body.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount < 0) return { error: 'Enter the amount collected' };
  if (Number(row.amount) > 0 && !(amount > 0)) return { error: 'Enter the amount collected' };
  const referenceNo = String(body.referenceNo || '').trim().slice(0, 80);
  if (mode !== 'cash' && referenceNo.length < 3) return { error: `Enter the ${P.PAYMENT_MODES[mode]} reference / transaction number` };
  const paidOn = String(body.paidOn || '').trim() || new Date().toISOString().slice(0, 10);
  if (!DATE_RE.test(paidOn) || Number.isNaN(Date.parse(paidOn))) return { error: 'Payment date is invalid' };
  if (paidOn > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) return { error: 'Payment date cannot be in the future' };
  return { values: { mode, amount, referenceNo, paidOn, notes: String(body.notes || '').trim().slice(0, 300) } };
}

/**
 * Approves a pending request: opens the package in the member's partner shop, issues the tax invoice and pays the
 * referral commission. Used by admin (Member Package Requests) and automatically for E-Wallet purchases and
 * purchases fully covered by a coupon.
 * Returns { done, commissionNote } or { error, httpStatus }.
 */
async function approvePendingRequest(id, { body = {}, by, remark = '' }) {
  const fail = (httpStatus, error) => ({ httpStatus, error });
  const row = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_member_package_requests WHERE id = @id', { id });
  if (!row) return fail(404, 'Request not found');
  if (row.status !== 'pending') return fail(409, `This request is already ${row.status}.`);

  let pay;
  if (row.payment_mode === 'cash') {
    const parsed = readCashPayment(body, row);
    if (parsed.error) return fail(400, parsed.error);
    pay = parsed.values;
  } else {
    pay = { mode: 'member_ewallet', amount: Number(row.amount), referenceNo: `EWALLET-REQ-${row.id}`, paidOn: null, notes: '' };
  }

  const m = await findMemberByRegno(Number(row.member_regno));
  if (!m) return fail(400, 'The member account of this request no longer exists.');
  const effectiveDays = Number(row.duration_days || 365) + Number(row.bonus_days || 0);

  // An area package (e.g. Bulk Marketers "Tirur Taluk") has one active member at a time, unless admin already
  // accepted this member's area request (area_conflict: admin knows the area has another member).
  if (row.area === 'partner' && row.package_id && !row.area_conflict) {
    const holder = await areaPackageHolder(Number(row.package_id), Number(row.member_regno), { pending: false });
    if (holder) return fail(409, `${row.package_name} is already active for another member (request #${holder.id}). Reject this request with a reason.`);
  }

  if (row.area === 'town_franchise') {
    const own = await memberFranchise(Number(row.member_regno));
    const clash = await fval.pincodeClash([row.franchise_pincode], own?.id || 0);
    if (clash) return fail(409, `${clash}. Reject this request with a reason.`);
  }

  // Bulk Marketers: the higher levels admin gives this marketer (a district package also earning as State / Zone).
  let extraLevels = null;
  if (row.area === 'partner' && row.package_id) {
    const own = row.area_level ? row : await db.queryOne(DB, 'SELECT area_level, area_state, area_district FROM commerza_packages WHERE id = @id', { id: row.package_id });
    const read = await readExtraLevels(row.business_type, { level: own?.area_level, state: own?.area_state, district: own?.area_district }, body);
    if (read.error) return fail(400, read.error);
    extraLevels = read.levels;
  }

  let commission = null;
  let done;
  try {
    done = await db.tx(DB, async (t) => {
      const locked = await t.queryOne("SELECT id FROM dbo.commerza_member_package_requests WHERE id = @id AND status = 'pending' FOR UPDATE", { id });
      if (!locked) return null;
      // Each business type has its own shop (same affiliate id): approval opens the package in that shop.
      const acct = await ensurePartnerAccount(m, t, row.business_type);
      let subscriptionId = null;
      let primePaymentId = null;
      let franchiseId = null;

      if (row.area === 'town_franchise') {
        const made = await approveTownFranchise(t, row, m, pay, effectiveDays);
        franchiseId = made.franchiseId;
        commission = made.commission;
      } else if (row.area === 'prime_seller') {
        const pkg = await t.queryOne('SELECT * FROM dbo.commerza_prime_packages WHERE id = @id', { id: row.package_id });
        await P.upsertPartnerPrime(t, acct.pmid, {
          primeLevel: row.prime_level, stateId: Number(row.prime_state_id), stateName: row.prime_state_name,
          district: row.prime_district || '', pincode: row.prime_pincode, categoryId: Number(row.prime_category_id),
        });
        await t.query(
          `UPDATE commerza_partner_prime
           SET status = 'approved', reject_reason = '', reviewed_at = NOW(), reviewed_by = @by,
               package_id = @pkgId, starts_at = NOW(), bonus_days = @bonus, effective_days = @days,
               features_json = @features::jsonb, expires_at = NOW() + (@days::int * INTERVAL '1 day'), updated_at = NOW()
           WHERE pmid = @pmid`,
          {
            pmid: acct.pmid, by, pkgId: pkg ? Number(pkg.id) : null, bonus: Number(row.bonus_days || 0), days: effectiveDays,
            features: JSON.stringify(pkg?.features_json || []),
          }
        );
        if (pay.amount > 0) {
          const payment = await t.queryOne(
            `INSERT INTO commerza_prime_payments (
               pmid, amount, payment_mode, reference_no, paid_on, notes, collected_by, purpose, package_id, list_price, offer_price
             ) VALUES (
               @pmid, @amount, @mode, @ref, COALESCE(@paidOn::date, CURRENT_DATE), @notes, @by, 'registration', @pkgId, @listPrice, @offerPrice
             ) RETURNING id`,
            {
              pmid: acct.pmid, amount: pay.amount, mode: pay.mode, ref: pay.referenceNo, paidOn: pay.paidOn,
              notes: pay.notes || `Member business package request #${row.id}`, by,
              pkgId: pkg ? Number(pkg.id) : null, listPrice: Number(row.list_price || 0), offerPrice: row.offer_price,
            }
          );
          primePaymentId = Number(payment.id);
          if (pkg) {
            commission = {
              source: 'prime_seller', purchaseId: primePaymentId, buyerPmid: acct.pmid, buyerRegno: Number(row.member_regno), package: pkg,
              // Upgrade: commission only on the difference paid, not the full package price again.
              amountPaid: pay.amount, commissionBaseAmount: row.upgrade_from_id ? pay.amount : Number(pkg.price || 0),
            };
          }
        }
      } else {
        const pkg = await t.queryOne('SELECT * FROM commerza_packages WHERE id = @id', { id: row.package_id });
        const sub = await t.queryOne(
          `INSERT INTO commerza_partner_subscriptions (
             pmid, package_id, package_name, duration_days, bonus_days, effective_days,
             max_products, local_delivery_allowed, shiprocket_allowed, features_json,
             list_price, offer_price, amount_expected, amount_paid, commission_base_amount,
             payment_method, transaction_ref, notes, status, admin_remark, verified_by, starts_at, expires_at
           ) VALUES (
             @pmid, @pkgId, @pkgName, @days, @bonus, @effective,
             @maxProducts, @local, @sr, @features::jsonb,
             @listPrice, @offerPrice, @expected, @paid, @commissionBase,
             @method, @ref, @notes, 'approved', @remark, @by, NOW(), NOW() + (@effective::int * INTERVAL '1 day')
           ) RETURNING id`,
          {
            pmid: acct.pmid, pkgId: Number(row.package_id), pkgName: row.package_name,
            days: Number(row.duration_days || 365), bonus: Number(row.bonus_days || 0), effective: effectiveDays,
            maxProducts: pkg?.can_add_products === false ? 0 : Number(pkg?.max_products || 25), // 0 = "Allow adding products" unticked
            local: pkg ? Boolean(pkg.local_delivery_allowed) : true,
            sr: pkg ? Boolean(pkg.shiprocket_allowed) : true,
            features: JSON.stringify(pkg?.features_json || []),
            listPrice: Number(row.list_price || 0), offerPrice: row.offer_price,
            expected: Number(row.amount || 0), paid: pay.amount,
            commissionBase: row.upgrade_from_id ? pay.amount : Number(row.list_price || 0),
            method: pay.mode === 'member_ewallet' ? 'member_ewallet' : `admin_${pay.mode}`,
            ref: pay.referenceNo || `REQ-${row.id}`,
            notes: `${row.business_type} package from Member Portal request #${row.id}${pay.notes ? ` — ${pay.notes}` : ''}`,
            remark, by,
          }
        );
        subscriptionId = Number(sub.id);
        await t.query('UPDATE portal_master SET active = true WHERE pmid = @pmid', { pmid: acct.pmid });
        await t.query(
          `INSERT INTO commerza_shop_delivery_settings (pmid, delivery_verified)
           VALUES (@pmid, true)
           ON CONFLICT (pmid) DO UPDATE SET delivery_verified = true, updated_at = NOW()`,
          { pmid: acct.pmid }
        );
        if (pay.amount > 0 && pkg) {
          commission = {
            source: 'partner', purchaseId: subscriptionId, buyerPmid: acct.pmid, buyerRegno: Number(row.member_regno), package: pkg,
            amountPaid: pay.amount, commissionBaseAmount: row.upgrade_from_id ? pay.amount : Number(row.list_price || 0),
          };
        }
      }

      // Upgrade: the replaced package ends now (the new one runs from today), so it no longer shows as active.
      if (row.upgrade_from_id) {
        const old = await t.queryOne(
          `UPDATE dbo.commerza_member_package_requests SET expires_at = NOW(), updated_at = NOW()
           WHERE id = @oldId AND status = 'approved' AND (expires_at IS NULL OR expires_at > NOW())
           RETURNING subscription_id`,
          { oldId: Number(row.upgrade_from_id) }
        );
        if (old?.subscription_id && subscriptionId) {
          await t.query(
            'UPDATE commerza_partner_subscriptions SET expires_at = NOW() WHERE id = @sid AND (expires_at IS NULL OR expires_at > NOW())',
            { sid: Number(old.subscription_id) }
          );
        }
      }

      // ZzOON's tax invoice (CGPL/26-27/NN) for what was paid, numbered in this same transaction.
      const invoice = await companyInvoice.createPackageInvoice(t, { ...row, pmid: acct.pmid }, m, pay.amount, by);

      return t.queryOne(
        `UPDATE dbo.commerza_member_package_requests
         SET status = 'approved', payment_status = 'paid', pmid = @pmid,
             invoice_id = @invoiceId, invoice_number = @invoiceNumber,
             subscription_id = @subId, prime_payment_id = @payId, franchise_id = @frId,
             collected_mode = @collected, payment_reference = @ref, paid_on = COALESCE(@paidOn::date, CURRENT_DATE),
             payment_notes = @notes, reviewed_by = @by, reviewed_at = NOW(),
             starts_at = NOW(), expires_at = NOW() + (@days::int * INTERVAL '1 day'), updated_at = NOW(),
             extra_levels = @extraLevels::jsonb
         WHERE id = @id
         RETURNING *`,
        {
          id, extraLevels: extraLevels ? JSON.stringify(extraLevels) : null, pmid: acct.pmid, subId: subscriptionId, payId: primePaymentId, frId: franchiseId,
          collected: pay.mode === 'member_ewallet' ? 'ewallet' : pay.mode, ref: pay.referenceNo, paidOn: pay.paidOn,
          notes: pay.notes || remark, by, days: effectiveDays,
          invoiceId: invoice ? Number(invoice.id) : null, invoiceNumber: invoice?.invoice_number || '',
        }
      );
    });
  } catch (e) {
    if (e && e.code === '23505' && /prime/.test(String(e.constraint || e.message))) {
      return fail(409, 'Another partner already holds this Prime category in this pincode. Reject this request with a reason.');
    }
    throw e;
  }
  if (!done) return fail(409, 'This request was already reviewed.');
  if (done.pmid) require('../lib/offerNotifications').announceProvider(Number(done.pmid)); // customers: a new professional or service, when both the profile and the package are active

  let commissionNote = '';
  if (commission) {
    commission.directMemberRegno = done.direct_member_regno ? Number(done.direct_member_regno) : 0;
    await payReferralCommission(commission);
    const failedRow = await db.queryOne(
      DB,
      "SELECT status FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @id AND status IN ('failed', 'pending') LIMIT 1",
      { source: commission.source, id: commission.purchaseId }
    );
    if (failedRow) commissionNote = ' Some commission payouts need admin attention.';
  }
  return { done, commissionNote };
}

const approveRequest = asyncHandler(async (req, res) => {
  await ensureSchemas();
  const out = await approvePendingRequest(posId(req.params.id), {
    body: req.body || {},
    by: String(req.user.userName || 'admin').slice(0, 120),
    remark: String(req.body?.remark || '').trim().slice(0, 300),
  });
  if (out.error) return res.status(out.httpStatus).json({ status: 'false', message: out.error });
  const { done, commissionNote } = out;
  res.json({
    status: 'true',
    message: `${done.package_name} (${done.business_type}) ${done.upgrade_from_id ? 'upgrade ' : ''}approved for ${done.member_login}.${
      done.upgrade_from_id ? ' The previous package has ended; the new one runs from today.' : ''}${
      done.area === 'town_franchise' ? ` Pincode ${done.franchise_pincode} assigned.` : ''} It is now active in their partner panel.${
      done.invoice_number ? ` Tax invoice ${done.invoice_number} issued.` : ''}${commissionNote}`,
    request: requestOut(done),
  });
});

const rejectRequest = asyncHandler(async (req, res) => {
  await ensureSchemas();
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (reason.length < 3) return bad(res, 'Give a reason for rejecting');
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_member_package_requests
     SET status = 'rejected', reject_reason = @reason, reviewed_by = @by, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = @id AND status = 'pending'
     RETURNING *`,
    { id: posId(req.params.id), reason, by: String(req.user.userName || 'admin').slice(0, 120) }
  );
  if (!row) return conflict(res, 'Only a pending request can be rejected.');
  const refundNote = await refundIfPaid(row, 'rejected');
  await releaseCoupon(row.id, 'Rejected by admin');
  res.json({
    status: 'true',
    message: `${row.upgrade_from_id ? 'Upgrade request' : 'Request'} rejected.${refundNote}${row.upgrade_from_id ? ' The current package stays active.' : ''}`,
  });
});

const BM_AREA_SQL = `p.area_level AS pkg_area_level, p.area_state AS pkg_area_state, p.area_zone AS pkg_area_zone,
                     p.area_district AS pkg_area_district, p.area_taluk AS pkg_area_taluk, p.area_pincodes AS pkg_area_pincodes`;

/**
 * Bulk Marketers dashboard: every Bulk Marketers package request with its area and the other levels admin gave it.
 * ?status=pending|approved|rejected|cancelled|all (approved also accepts active|expired; default active) &level= &packageId= &state= &search= &page= &limit=
 * Returns { marketers, counts, summary: { total, byLevel }, packages, states, pagination }.
 */
router.get('/api/admin/bulk-marketers', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const STATUSES = ['active', 'expired', 'approved', 'pending', 'rejected', 'cancelled', 'all'];
  const status = STATUSES.includes(String(req.query.status)) ? String(req.query.status) : 'active';
  const level = ['state', 'zone', 'district', 'taluk', 'pincode'].includes(String(req.query.level)) ? String(req.query.level) : '';
  const search = String(req.query.search || '').trim().slice(0, 100);
  const state = String(req.query.state || '').trim().slice(0, 100);
  const scope = "r.area = 'partner' AND lower(trim(r.business_type)) LIKE 'bulk marketer%'";
  const base = `${scope} AND r.status = 'approved'`;
  const live = '(r.expires_at IS NULL OR r.expires_at > NOW())';
  const where = [scope];
  const params = { limit, offset };
  if (status === 'active') where.push(`r.status = 'approved'`, live);
  else if (status === 'expired') where.push(`r.status = 'approved'`, `NOT ${live}`);
  else if (status !== 'all') where.push('r.status = @status'), params.status = status === 'approved' ? 'approved' : status;
  if (/^\d+$/.test(String(req.query.packageId || ''))) { where.push('r.package_id = @pkgId'); params.pkgId = Number(req.query.packageId); }
  // The level of the marketer's own package (levels admin gave on top are not counted here).
  if (level) where.push(`COALESCE(r.area_level, p.area_level) = @level`), params.level = level;
  if (state) { where.push('COALESCE(r.area_state, p.area_state) ILIKE @state'); params.state = state; }
  if (search) {
    where.push(`(r.member_login ILIKE @like OR r.member_name ILIKE @like OR r.member_mobile ILIKE @like OR r.member_email ILIKE @like
                 OR r.package_name ILIKE @like OR COALESCE(r.area_pincodes, p.area_pincodes, '') ILIKE @like
                 OR COALESCE(r.area_district, p.area_district, '') ILIKE @like OR COALESCE(r.area_taluk, p.area_taluk, '') ILIKE @like)`);
    params.like = `%${search}%`;
  }
  const whereSql = where.join(' AND ');
  const from = 'FROM dbo.commerza_member_package_requests r LEFT JOIN dbo.commerza_packages p ON p.id = r.package_id';
  const [rows, total, everyone, packageRows, countRows] = await Promise.all([
    db.query(DB, `SELECT r.*, ${BM_AREA_SQL} ${from} WHERE ${whereSql} ORDER BY r.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${from} WHERE ${whereSql}`, params),
    db.query(DB, `SELECT COALESCE(r.area_level, p.area_level) AS level, COALESCE(r.area_state, p.area_state) AS state, r.extra_levels
                  ${from} WHERE ${base} AND ${live}`),
    db.query(DB, `SELECT DISTINCT r.package_id, r.package_name ${from} WHERE ${scope} ORDER BY r.package_name`),
    db.query(DB, `SELECT r.status, COUNT(*)::int AS n ${from} WHERE ${scope} GROUP BY r.status`),
  ]);
  const counts = { pending: 0, approved: 0, rejected: 0, cancelled: 0 };
  for (const c of countRows) if (c.status in counts) counts[c.status] = Number(c.n);
  const byLevel = { state: 0, zone: 0, district: 0, taluk: 0, town: 0 };
  for (const m of everyone) {
    const own = m.level === 'pincode' ? 'town' : m.level;
    if (own in byLevel) byLevel[own] += 1;
  }
  res.json({
    status: 'true',
    marketers: rows.map(requestOut),
    counts,
    summary: { total: everyone.length, byLevel },
    packages: packageRows.map((p) => ({ id: Number(p.package_id), name: p.package_name || '' })),
    states: [...new Set(everyone.map((m) => m.state).filter(Boolean))].sort(),
    pagination: buildPagination(page, limit, Number(total || 0)),
  });
}));

// Edit the other levels of an approved Bulk Marketers package (also after approval). Only commissions set from now on use it.
router.put('/api/admin/member-package-requests/:id/extra-levels', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const id = posId(req.params.id);
  const row = await db.queryOne(
    DB,
    `SELECT r.*, ${BM_AREA_SQL} FROM dbo.commerza_member_package_requests r LEFT JOIN dbo.commerza_packages p ON p.id = r.package_id
     WHERE r.id = @id AND r.area = 'partner'`,
    { id }
  );
  if (!row || row.status !== 'approved') return conflict(res, 'Only an approved Bulk Marketers package can be edited.');
  const own = row.area_level ? { level: row.area_level, state: row.area_state, district: row.area_district }
    : { level: row.pkg_area_level, state: row.pkg_area_state, district: row.pkg_area_district };
  if (!needsLevelReview(row.business_type, own.level)) return bad(res, 'This package has no other levels to set.');
  const read = await readExtraLevels(row.business_type, own, req.body || {});
  if (read.error) return bad(res, read.error);
  const saved = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_member_package_requests SET extra_levels = @extra::jsonb, updated_at = NOW() WHERE id = @id RETURNING *`,
    { id, extra: read.levels ? JSON.stringify(read.levels) : null }
  );
  res.json({
    status: 'true',
    message: read.levels ? 'Levels saved. They apply to commissions set from now on.' : 'Extra levels removed. Only its own level earns now.',
    request: requestOut({ ...row, ...saved }),
  });
}));

// Approve dialog of a Bulk Marketers request: choices for the levels admin can give, and who is already active in the area.
router.get('/api/admin/member-package-requests/:id/level-options', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const row = await db.queryOne(
    DB,
    `SELECT r.id, r.business_type, ${effectiveAreaSql()}
     FROM dbo.commerza_member_package_requests r JOIN dbo.commerza_packages p ON p.id = r.package_id
     WHERE r.id = @id AND r.area = 'partner'`,
    { id: posId(req.params.id) }
  );
  if (!row || !needsLevelReview(row.business_type, row.area_level)) return res.json({ status: 'true', zones: [], taluks: [], holders: [] });
  res.json({ status: 'true', ...(await levelOptions(Number(row.id), { level: row.area_level, state: row.area_state, district: row.area_district })) });
}));
router.post('/api/admin/member-package-requests/:id/approve', ...adminGuard, approveRequest);
router.post('/api/admin/member-package-requests/:id/reject', ...adminGuard, rejectRequest);

// Area requests (no payment): a member asks for a package whose area already has a member.
router.get('/api/admin/package-area-requests', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const status = String(req.query.status || 'pending').toLowerCase();
  const params = {};
  let where = '';
  // accepted = accepted, bought or not yet (used).
  if (status === 'accepted') where = "WHERE r.status IN ('accepted', 'used')";
  else if (['pending', 'rejected', 'cancelled', 'used'].includes(status)) { where = 'WHERE r.status = @status'; params.status = status; }
  const [rows, counts] = await Promise.all([
    db.query(DB, `SELECT r.* FROM dbo.commerza_package_area_requests r ${where} ORDER BY r.id DESC LIMIT 200`, params),
    db.query(DB, 'SELECT status, COUNT(*)::int AS n FROM dbo.commerza_package_area_requests GROUP BY status'),
  ]);
  // Who holds the area now (it may have changed since the request).
  const requests = await Promise.all(rows.map(async (r) => {
    const out = areaRequestOut(r);
    if (r.status !== 'pending') return out;
    const pkg = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_packages WHERE id = @id', { id: r.package_id });
    const holders = pkg?.area_level ? await areaHoldersFor(r.business_type, requestArea(r, pkg), Number(r.member_regno)) : [];
    return { ...out, holdersNow: holders };
  }));
  res.json({ status: 'true', requests, counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) });
}));

async function reviewAreaRequest(req, res, accept) {
  await ensureSchemas();
  const note = String(req.body?.reason || req.body?.note || '').trim().slice(0, 300);
  if (!accept && note.length < 3) return bad(res, 'Give a reason for rejecting');
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_package_area_requests
     SET status = @status, admin_note = @note, reviewed_by = @by, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = @id AND status = 'pending' RETURNING *`,
    { id: posId(req.params.id), status: accept ? 'accepted' : 'rejected', note, by: String(req.user.userName || 'admin').slice(0, 120) }
  );
  if (!row) return conflict(res, 'Only a pending area request can be reviewed.');
  res.json({
    status: 'true',
    message: accept
      ? `Accepted. ${row.member_login} can now buy ${row.package_name} (${row.area_label}); the purchase then goes on as usual.`
      : `Area request of ${row.member_login} rejected.`,
    areaRequest: areaRequestOut(row),
  });
}
router.post('/api/admin/package-area-requests/:id/accept', ...adminGuard, asyncHandler((req, res) => reviewAreaRequest(req, res, true)));
router.post('/api/admin/package-area-requests/:id/reject', ...adminGuard, asyncHandler((req, res) => reviewAreaRequest(req, res, false)));

router.get('/api/admin/member-package-requests/:id/commissions', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const id = posId(req.params.id);
  const row = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_member_package_requests WHERE id = @id', { id });
  if (!row) return res.status(404).json({ status: 'false', message: 'Request not found' });

  let source = 'partner';
  let purchaseId = Number(row.subscription_id || 0);
  if (row.area === 'prime_seller') {
    source = 'prime_seller';
    purchaseId = Number(row.prime_payment_id || 0);
  } else if (row.area === 'town_franchise') {
    source = 'town_franchise';
    if (row.franchise_id) {
      const fp = await db.queryOne(
        DB,
        'SELECT id FROM dbo.commerza_franchise_purchases WHERE franchise_id = @fid AND member_regno = @regno ORDER BY id DESC LIMIT 1',
        { fid: Number(row.franchise_id), regno: Number(row.member_regno) }
      );
      purchaseId = Number(fp?.id || 0);
    }
  }
  const rows = purchaseId ? await getPackageCommissionBreakdown(source, purchaseId) : [];
  res.json({ status: 'true', source, purchaseId, request: requestOut(row), rows });
}));

router.get('/api/admin/package-earnings', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const businessType = String(req.query.businessType || '').trim();
  const search = String(req.query.search || '').trim();

  const where = ["r.status = 'approved'"];
  const params = { limit, offset };
  if (businessType) {
    where.push('lower(r.business_type) = lower(@btype)');
    params.btype = businessType;
  }
  if (search) {
    where.push(`(r.member_login ILIKE @like OR r.member_name ILIKE @like OR r.package_name ILIKE @like OR COALESCE(r.direct_member_loginid, '') ILIKE @like)`);
    params.like = `%${search}%`;
  }
  const whereSql = where.join(' AND ');

  const cte = `
    WITH approved_pkgs AS (
      SELECT r.*,
        CASE
          WHEN r.area = 'prime_seller' THEN 'prime_seller'
          WHEN r.area = 'town_franchise' THEN 'town_franchise'
          ELSE 'partner'
        END AS comm_source,
        CASE
          WHEN r.area = 'prime_seller' THEN COALESCE(r.prime_payment_id, 0)
          WHEN r.area = 'town_franchise' THEN COALESCE((
            SELECT fp.id FROM dbo.commerza_franchise_purchases fp
            WHERE fp.franchise_id = r.franchise_id AND fp.member_regno = r.member_regno
            ORDER BY fp.id DESC LIMIT 1
          ), 0)
          ELSE COALESCE(r.subscription_id, 0)
        END AS comm_purchase_id
      FROM dbo.commerza_member_package_requests r
      WHERE ${whereSql}
    ),
    pkg_ledger AS (
      SELECT ap.id, ap.member_regno, ap.member_login, ap.member_name, ap.member_mobile, ap.member_email,
             ap.business_type, ap.area, ap.package_name, ap.list_price, ap.amount, ap.payment_mode,
             ap.direct_member_loginid, ap.reviewed_at, ap.created_at, ap.comm_source, ap.comm_purchase_id,
             COALESCE(SUM(CASE WHEN c.level = 0 AND c.referrer_kind IN ('member', 'partner') AND c.status = 'credited' THEN c.commission_amount ELSE 0 END), 0) AS direct_paid,
             COALESCE(SUM(CASE WHEN c.level BETWEEN 1 AND 10 AND c.status = 'credited' THEN c.commission_amount ELSE 0 END), 0) AS gen_paid,
             COALESCE(SUM(CASE WHEN c.level IN (-1, -2) AND c.status = 'credited' THEN c.commission_amount ELSE 0 END), 0) AS cashback_paid,
             COALESCE(SUM(CASE WHEN c.level = 0 AND c.referrer_kind = 'admin_pool' AND c.status = 'credited' THEN c.commission_amount ELSE 0 END), 0) AS admin_pool_direct,
             COALESCE(SUM(CASE WHEN c.level = 99 AND c.referrer_kind = 'admin_pool' AND c.status = 'credited' THEN c.commission_amount ELSE 0 END), 0) AS admin_pool_gen
      FROM approved_pkgs ap
      LEFT JOIN dbo.commerza_referral_commissions c
        ON c.source = ap.comm_source AND c.purchase_id = ap.comm_purchase_id
      GROUP BY ap.id, ap.member_regno, ap.member_login, ap.member_name, ap.member_mobile, ap.member_email,
               ap.business_type, ap.area, ap.package_name, ap.list_price, ap.amount, ap.payment_mode,
               ap.direct_member_loginid, ap.reviewed_at, ap.created_at, ap.comm_source, ap.comm_purchase_id
    )
  `;

  const [summaryRow, rows, types] = await Promise.all([
    db.queryOne(
      DB,
      `${cte}
       SELECT COUNT(*)::int AS total_packages,
              COALESCE(SUM(amount), 0) AS total_revenue,
              COALESCE(SUM(direct_paid), 0) AS total_direct_paid,
              COALESCE(SUM(gen_paid), 0) AS total_gen_paid,
              COALESCE(SUM(cashback_paid), 0) AS total_cashback_paid,
              COALESCE(SUM(admin_pool_direct), 0) AS total_admin_pool_direct,
              COALESCE(SUM(admin_pool_gen), 0) AS total_admin_pool_gen
       FROM pkg_ledger`,
      params
    ),
    db.query(
      DB,
      `${cte}
       SELECT * FROM pkg_ledger
       ORDER BY id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
    sellableTypes(),
  ]);

  const totalPackages = Number(summaryRow?.total_packages || 0);
  const totalRevenue = Number(summaryRow?.total_revenue || 0);
  const totalDirectPaid = Number(summaryRow?.total_direct_paid || 0);
  const totalGenPaid = Number(summaryRow?.total_gen_paid || 0);
  const totalCashbackPaid = Number(summaryRow?.total_cashback_paid || 0);
  const totalAdminPoolDirect = Number(summaryRow?.total_admin_pool_direct || 0);
  const totalAdminPoolGen = Number(summaryRow?.total_admin_pool_gen || 0);
  const totalAdminPoolCommissions = Math.round((totalAdminPoolDirect + totalAdminPoolGen) * 100) / 100;
  const totalDistributedToMembers = Math.round((totalDirectPaid + totalGenPaid + totalCashbackPaid) * 100) / 100;
  const totalAdminEarnings = Math.round((totalRevenue - totalDistributedToMembers) * 100) / 100;
  const totalBasePackageShare = Math.round((totalAdminEarnings - totalAdminPoolCommissions) * 100) / 100;

  res.json({
    status: 'true',
    summary: {
      totalPackages,
      totalRevenue,
      totalDirectPaid,
      totalGenPaid,
      totalCashbackPaid,
      totalDistributedToMembers,
      totalAdminPoolDirect,
      totalAdminPoolGen,
      totalAdminPoolCommissions,
      totalBasePackageShare,
      totalAdminEarnings,
    },
    items: rows.map((r) => {
      const amount = Number(r.amount || 0);
      const directPaid = Number(r.direct_paid || 0);
      const genPaid = Number(r.gen_paid || 0);
      const cashbackPaid = Number(r.cashback_paid || 0);
      const adminPoolDirect = Number(r.admin_pool_direct || 0);
      const adminPoolGen = Number(r.admin_pool_gen || 0);
      const distributed = Math.round((directPaid + genPaid + cashbackPaid) * 100) / 100;
      const adminPoolTotal = Math.round((adminPoolDirect + adminPoolGen) * 100) / 100;
      const adminTotalEarned = Math.round((amount - distributed) * 100) / 100;
      const adminBaseShare = Math.round((adminTotalEarned - adminPoolTotal) * 100) / 100;
      return {
        id: Number(r.id),
        memberLogin: r.member_login || '',
        memberName: r.member_name || '',
        memberMobile: r.member_mobile || '',
        memberEmail: r.member_email || '',
        businessType: r.business_type,
        area: r.area,
        packageName: r.package_name || '',
        amount,
        paymentMode: r.payment_mode,
        directMemberLoginId: r.direct_member_loginid || '',
        reviewedAt: r.reviewed_at || r.created_at,
        directPaid,
        genPaid,
        cashbackPaid,
        distributed,
        adminPoolDirect,
        adminPoolGen,
        adminPoolTotal,
        adminBaseShare,
        adminTotalEarned,
      };
    }),
    pagination: buildPagination(page, limit, totalPackages),
    businessTypes: types.map((t) => t.name),
  });
}));

router.get('/api/admin/binary-pair-report', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim().toLowerCase();
  const regnoFilter = posId(req.query.regno);
  const fromDate = DATE_RE.test(String(req.query.fromDate || '').trim()) ? String(req.query.fromDate).trim() : null;
  const toDate = DATE_RE.test(String(req.query.toDate || '').trim()) ? String(req.query.toDate).trim() : null;
  const { page, limit, offset } = parsePagination(req.query, 25, 100);

  const nodeWhere = ['1=1'];
  const nodeParams = { limit, offset };
  if (search) {
    nodeWhere.push('(n.loginid ILIKE @like OR n.member_name ILIKE @like OR n.package_name ILIKE @like)');
    nodeParams.like = `%${search}%`;
  }
  if (regnoFilter) {
    nodeWhere.push('n.regno = @regno');
    nodeParams.regno = regnoFilter;
  }
  const nodeWhereSql = nodeWhere.join(' AND ');

  const histWhere = ['1=1'];
  const histParams = { limit, offset };
  if (search) {
    histWhere.push('(h.loginid ILIKE @like OR h.trigger_member_loginid ILIKE @like OR h.note ILIKE @like)');
    histParams.like = `%${search}%`;
  }
  if (['credited', 'no_pair', 'ineligible', 'admin_redirected'].includes(status)) {
    histWhere.push('h.status = @status');
    histParams.status = status;
  }
  if (regnoFilter) {
    histWhere.push('h.regno = @regno');
    histParams.regno = regnoFilter;
  }
  const histWhereSql = histWhere.join(' AND ');

  const [summaryRow, adminRedirIncome, nodeCount, nodes, histCount, history, pendingNodes, settAgg, settlements] = await Promise.all([
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS total_nodes,
              COUNT(*) FILTER (WHERE is_pair_eligible)::int AS eligible_nodes,
              COALESCE(SUM(total_pairs_matched), 0)::int AS total_pairs_matched,
              COALESCE(SUM(total_pair_income), 0) AS total_pair_income,
              COALESCE(SUM(left_carry), 0)::int AS total_left_carry,
              COALESCE(SUM(right_carry), 0)::int AS total_right_carry
       FROM dbo.commerza_binary_tree_nodes`
    ),
    db.scalar(
      DB,
      "SELECT COALESCE(SUM(pair_income), 0) FROM dbo.commerza_binary_pair_history WHERE status = 'admin_redirected'"
    ),
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_binary_tree_nodes n WHERE ${nodeWhereSql}`, nodeParams),
    db.query(
      DB,
      `SELECT n.*, p.loginid AS parent_loginid, p.member_name AS parent_name
       FROM dbo.commerza_binary_tree_nodes n
       LEFT JOIN dbo.commerza_binary_tree_nodes p ON p.regno = n.parent_regno
       WHERE ${nodeWhereSql}
       ORDER BY n.updated_at DESC, n.regno DESC
       LIMIT @limit OFFSET @offset`,
      nodeParams
    ),
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_binary_pair_history h WHERE ${histWhereSql}`, histParams),
    db.query(
      DB,
      `SELECT h.*
       FROM dbo.commerza_binary_pair_history h
       WHERE ${histWhereSql}
       ORDER BY h.id DESC
       LIMIT @limit OFFSET @offset`,
      histParams
    ),
    db.query(
      DB,
      `SELECT n.regno, n.loginid, n.member_name, n.package_name, n.parent_regno,
              n.left_carry, n.right_carry, n.pending_left, n.pending_right, n.pending_members_json,
              n.total_pairs_matched, p.loginid AS parent_loginid, p.member_name AS parent_name
       FROM dbo.commerza_binary_tree_nodes n
       LEFT JOIN dbo.commerza_binary_tree_nodes p ON p.regno = n.parent_regno
       WHERE n.pending_left > 0 OR n.pending_right > 0
       ORDER BY n.regno ASC
       LIMIT 200`
    ),
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS total_records,
              COALESCE(SUM(s.pairs_matched), 0)::int AS total_pairs_settled,
              COALESCE(SUM(CASE WHEN s.payout_target = 'member_wallet' THEN s.pair_amount ELSE 0 END), 0) AS member_paid_amount,
              COALESCE(SUM(CASE WHEN s.payout_target = 'admin_cg100001' THEN s.pair_amount ELSE 0 END), 0) AS admin_redirected_amount,
              COALESCE(SUM(s.flushed_pairs), 0)::int AS total_flushed_pairs
       FROM dbo.commerza_binary_pair_settlements s
       WHERE (@regno::bigint IS NULL OR s.member_regno = @regno::bigint)
         AND (@like::text = '' OR s.member_loginid ILIKE @like OR s.member_name ILIKE @like OR s.parent_loginid ILIKE @like OR s.remark ILIKE @like)
         AND (@fromDate::date IS NULL OR s.settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR s.settlement_date <= @toDate::date)
         AND (@st::text = ''
              OR (@st = 'credited' AND s.payout_target = 'member_wallet')
              OR (@st = 'admin_redirected' AND s.payout_target = 'admin_cg100001')
              OR (@st = 'cap_flushed' AND s.payout_target = 'cap_flushed'))`,
      { regno: regnoFilter || null, like: search ? `%${search}%` : '', fromDate, toDate, st: status || '' }
    ),
    db.query(
      DB,
      `SELECT s.* FROM dbo.commerza_binary_pair_settlements s
       WHERE (@regno::bigint IS NULL OR s.member_regno = @regno::bigint)
         AND (@like::text = '' OR s.member_loginid ILIKE @like OR s.member_name ILIKE @like OR s.parent_loginid ILIKE @like OR s.remark ILIKE @like)
         AND (@fromDate::date IS NULL OR s.settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR s.settlement_date <= @toDate::date)
         AND (@st::text = ''
              OR (@st = 'credited' AND s.payout_target = 'member_wallet')
              OR (@st = 'admin_redirected' AND s.payout_target = 'admin_cg100001')
              OR (@st = 'cap_flushed' AND s.payout_target = 'cap_flushed'))
       ORDER BY s.settlement_date DESC, s.id DESC
       LIMIT @limit OFFSET @offset`,
      { regno: regnoFilter || null, like: search ? `%${search}%` : '', fromDate, toDate, st: status || '', limit, offset }
    ),
  ]);

  const pendingSettlements = await Promise.all(
    pendingNodes.map(async (n) => {
      const openingLeft = Number(n.left_carry || 0);
      const openingRight = Number(n.right_carry || 0);
      const addedLeft = Number(n.pending_left || 0);
      const addedRight = Number(n.pending_right || 0);
      const rawPairs = Math.min(openingLeft + addedLeft, openingRight + addedRight);
      const totalPairsMatched = Number(n.total_pairs_matched || 0);
      const remainingCap = Math.max(0, 25 - totalPairsMatched);
      const estimatedPairs = Math.min(rawPairs, remainingCap);
      const flushedPairs = Math.max(0, rawPairs - estimatedPairs);
      const estimatedIncome = Math.round(estimatedPairs * 200 * 100) / 100;
      const [pkgCheck, pairedMembers] = await Promise.all([
        estimatedPairs > 0 ? hasActivePaidPackage(Number(n.regno)) : Promise.resolve({ eligible: true }),
        rawPairs > 0 ? enrichQueuedMembers(Number(n.regno), n.pending_members_json) : Promise.resolve([]),
      ]);
      return {
        regno: Number(n.regno),
        loginid: n.loginid || '',
        memberName: n.member_name || '',
        parentRegno: Number(n.parent_regno || 0),
        parentLoginId: n.parent_loginid || (n.parent_regno ? `CG${n.parent_regno}` : ''),
        parentName: n.parent_name || '',
        packageName: n.package_name || '',
        openingLeft,
        openingRight,
        addedLeft,
        addedRight,
        totalPairsMatched,
        remainingCap,
        estimatedPairs,
        flushedPairs,
        estimatedIncome,
        hasActivePackage: pkgCheck.eligible,
        pairedMembers,
      };
    })
  );

  res.json({
    status: 'true',
    summary: {
      totalNodes: Number(summaryRow?.total_nodes || 0),
      eligibleNodes: Number(summaryRow?.eligible_nodes || 0),
      totalPairsMatched: Number(summaryRow?.total_pairs_matched || 0),
      totalPairIncome: Number(summaryRow?.total_pair_income || 0),
      adminRedirectedIncome: Number(adminRedirIncome || 0),
      totalLeftCarry: Number(summaryRow?.total_left_carry || 0),
      totalRightCarry: Number(summaryRow?.total_right_carry || 0),
      pendingLeft: nodes.reduce((s, n) => s + Number(n.pending_left || 0), 0),
      pendingRight: nodes.reduce((s, n) => s + Number(n.pending_right || 0), 0),
      pendingPairsReady: pendingSettlements.reduce((s, p) => s + p.estimatedPairs, 0),
    },
    pendingSettlements,
    nodes: nodes.map((n) => ({
      regno: Number(n.regno),
      loginid: n.loginid || '',
      memberName: n.member_name || '',
      parentRegno: Number(n.parent_regno || 0),
      parentLoginId: n.parent_loginid || (n.parent_regno ? `CO${n.parent_regno}` : ''),
      side: n.side || '',
      packageName: n.package_name || '',
      activatedAmount: Number(n.activated_amount || 0),
      isPairEligible: Boolean(n.is_pair_eligible),
      pairCounted: Boolean(n.pair_counted),
      activatedAt: n.activated_at || null,
      leftTotal: Number(n.left_total || 0),
      rightTotal: Number(n.right_total || 0),
      pendingLeft: Number(n.pending_left || 0),
      pendingRight: Number(n.pending_right || 0),
      leftCarry: Number(n.left_carry || 0),
      rightCarry: Number(n.right_carry || 0),
      totalPairsMatched: Number(n.total_pairs_matched || 0),
      totalPairIncome: Number(n.total_pair_income || 0),
    })),
    nodesPagination: buildPagination(page, limit, Number(nodeCount || 0)),
    history: history.map((h) => ({
      id: Number(h.id),
      regno: Number(h.regno),
      loginid: h.loginid || '',
      pairDate: h.pair_date,
      triggerSource: h.trigger_source,
      triggerPurchaseId: Number(h.trigger_purchase_id),
      triggerMemberLoginId: h.trigger_member_loginid || '',
      triggerSide: h.trigger_side,
      openingLeft: Number(h.opening_left || 0),
      openingRight: Number(h.opening_right || 0),
      addedLeft: Number(h.added_left || 0),
      addedRight: Number(h.added_right || 0),
      totalLeft: Number(h.total_left || 0),
      totalRight: Number(h.total_right || 0),
      pairsMatched: Number(h.pairs_matched || 0),
      flushedPairs: Number(h.flushed_pairs || 0),
      pairRate: Number(h.pair_rate || 200),
      pairIncome: Number(h.pair_income || 0),
      closingLeftCarry: Number(h.closing_left_carry || 0),
      closingRightCarry: Number(h.closing_right_carry || 0),
      pairedMembers: Array.isArray(h.paired_members_json) ? h.paired_members_json : [],
      status: h.status,
      note: h.note || '',
      createdAt: h.created_at,
    })),
    historyPagination: buildPagination(page, limit, Number(histCount || 0)),
    settlementSummary: {
      totalRecords: Number(settAgg?.total_records || 0),
      totalPairsSettled: Number(settAgg?.total_pairs_settled || 0),
      memberPaidAmount: Number(settAgg?.member_paid_amount || 0),
      adminRedirectedAmount: Number(settAgg?.admin_redirected_amount || 0),
      totalFlushedPairs: Number(settAgg?.total_flushed_pairs || 0),
    },
    settlements: settlements.map((s) => ({
      id: Number(s.id),
      settlementDate: s.settlement_date,
      memberRegno: Number(s.member_regno),
      memberLoginId: s.member_loginid || '',
      memberName: s.member_name || '',
      parentRegno: Number(s.parent_regno || 0),
      parentLoginId: s.parent_loginid || '',
      parentName: s.parent_name || '',
      matchedMembers: Array.isArray(s.matched_members_json) ? s.matched_members_json : [],
      pairsMatched: Number(s.pairs_matched || 0),
      flushedPairs: Number(s.flushed_pairs || 0),
      totalPairsAfter: Number(s.total_pairs_after || 0),
      pairRate: Number(s.pair_rate || 200),
      pairAmount: Number(s.pair_amount || 0),
      payoutTarget: s.payout_target,
      recipientLoginId: s.recipient_loginid || '',
      recipientName: s.recipient_name || '',
      remark: s.remark || '',
      settledBy: s.settled_by || '',
      createdAt: s.created_at,
    })),
    settlementsPagination: buildPagination(page, limit, Number(settAgg?.total_records || 0)),
  });
}));

router.post('/api/admin/binary-pair-settle', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const rawDate = req.body?.date || req.body?.pairDate;
  const targetDate = rawDate ? String(rawDate).trim() : null;
  const targetRegno = posId(req.body?.regno) || null;
  const settledBy = String(req.admin?.email || req.user?.email || 'admin').trim();
  const result = await runDailyPairSettlement(targetDate, targetRegno, settledBy);
  res.json({
    status: 'true',
    message: result.settledCount
      ? `Pair settlement (${result.pairDate}) completed for ${result.settledCount} member(s): ${result.totalPairsMatched} pair(s) matched (₹${result.totalPairIncome}).`
      : `No unsettled Left/Right pairs for ${result.pairDate}${result.skippedCount ? ` (${result.skippedCount} already settled on this date)` : ''}.`,
    ...result,
  });
}));

/**
 * Admin → Bulk Sellers → Registrations (backoffice BulkSellersPage; list in src/modules/bulk-sellers.js).
 * Same approval as above, limited to Bulk Sellers requests. On a cash request admin may approve a different Bulk
 * Sellers package than the one the member chose; an E-Wallet request keeps the package it was paid for.
 */
const bulkRequestOnly = asyncHandler(async (req, res, next) => {
  await ensureSchemas();
  const id = posId(req.params.id);
  const row = id ? await db.queryOne(
    DB,
    "SELECT * FROM dbo.commerza_member_package_requests WHERE id = @id AND lower(business_type) LIKE 'bulk%'",
    { id }
  ) : null;
  if (!row) return res.status(404).json({ status: 'false', message: 'Bulk Seller registration not found' });

  const packageId = posId(req.body?.packageId);
  if (req.path.endsWith('/approve') && row.status === 'pending' && packageId && packageId !== Number(row.package_id)) {
    if (row.payment_mode !== 'cash') {
      return bad(res, `This request was paid from E-Wallet for ${row.package_name}; that package cannot be changed. Reject it instead.`);
    }
    const pkg = await findPackage({ name: row.business_type, area: row.area }, packageId);
    if (!pkg) return bad(res, 'Select an active Bulk Sellers package');
    await db.exec(
      DB,
      `UPDATE dbo.commerza_member_package_requests
       SET package_id = @pkgId, package_code = @pkgCode, package_name = @pkgName, list_price = @listPrice,
           offer_price = @offerPrice, amount = @amount, duration_days = @days, bonus_days = @bonus, updated_at = NOW()
       WHERE id = @id AND status = 'pending'`,
      {
        id, pkgId: Number(pkg.id), pkgCode: pkg.code || '', pkgName: pkg.name,
        listPrice: Number(pkg.price || 0), offerPrice: pkg.offer_active ? Number(pkg.offer_price) : null,
        amount: Number(pkg.current_price ?? pkg.price ?? 0),
        days: Number(pkg.duration_days || 365), bonus: Number(pkg.bonus_days || 0),
      }
    );
    // If the approval itself is then refused (any 4xx / 5xx answer), put the request's own package back, so a
    // failed approval never leaves the request on a package the member did not choose.
    const sendJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode < 400) return sendJson(body);
      db.exec(
        DB,
        `UPDATE dbo.commerza_member_package_requests
         SET package_id = @pkgId, package_code = @pkgCode, package_name = @pkgName, list_price = @listPrice,
             offer_price = @offerPrice, amount = @amount, duration_days = @days, bonus_days = @bonus, updated_at = NOW()
         WHERE id = @id AND status = 'pending'`,
        {
          id, pkgId: row.package_id, pkgCode: row.package_code, pkgName: row.package_name, listPrice: row.list_price,
          offerPrice: row.offer_price, amount: row.amount, days: row.duration_days, bonus: row.bonus_days,
        }
      ).catch((e) => console.error('bulk seller package restore:', e.message)).finally(() => sendJson(body));
      return res;
    };
  }
  return next();
});

router.post('/api/admin/bulk-sellers/:id/approve', ...adminGuard, bulkRequestOnly, approveRequest);
router.post('/api/admin/bulk-sellers/:id/reject', ...adminGuard, bulkRequestOnly, rejectRequest);

module.exports = router;
