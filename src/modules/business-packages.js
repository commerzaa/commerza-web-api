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
 *   GET      /api/member/business-packages/:id/invoice  { html } Commerzaa tax invoice of an approved request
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
const { payReferralCommission } = require('../lib/referralCommission');
const { parsePagination, buildPagination } = require('../lib/pagination');
const P = require('../lib/primeMeetings');
const companyInvoice = require('../lib/companyInvoice');
const fval = require('../lib/franchiseValidation');
const { hashStaffPassword } = require('../lib/staffPassword');
const { str, checkText, firstError } = require('../lib/validators');
const {
  findMemberByRegno, evaluateMemberEligibility, eligibilityMessage, memberLoginId, findPartnerAccount,
  ensurePartnerAccount, memberRegnoForPartner, memberShops,
} = require('../lib/memberAccount');
const {
  ensureBusinessPackageSchema, requestOut, memberRequests,
} = require('../lib/businessPackages');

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
    maxProducts: area === 'partner' ? Number(p.max_products || 0) : null,
  };
}

async function packagesForType(type) {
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
  return rows.map((p) => packageOut(p, 'partner'));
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
  try {
    await refundMemberWallet(Number(row.member_regno), Number(row.amount), `Refund: ${row.package_name} (${row.business_type}) request #${row.id} ${why}`);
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
    `SELECT id, package_name, expires_at FROM dbo.commerza_member_package_requests
     WHERE member_regno = @regno AND lower(business_type) = lower(@type) AND status = 'approved'
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY id DESC LIMIT 1`,
    { regno: Number(m.regno), type: type.name }
  );
  if (fromRequests) return fromRequests;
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
    packages: await packagesForType(t),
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
    requests,
  });
});
router.get('/api/member/business-packages', ...memberGuard, handleOverview);
router.post('/api/member/business-packages', ...memberGuard, handleOverview);

router.post('/api/member/business-packages/purchase', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = Number(req.user.plid);
  const b = req.body || {};
  const paymentMode = String(b.paymentMode || '').toLowerCase();
  if (!['ewallet', 'cash'].includes(paymentMode)) return bad(res, 'Choose how you will pay: E-Wallet or Cash to admin');

  const m = await findMemberByRegno(regno);
  if (!m) return res.status(404).json({ status: 'false', message: 'Member not found' });
  const eligibility = await evaluateMemberEligibility(m);
  // KYC is not needed to buy a business package; only a complete profile is.
  if (!eligibility.profileComplete) {
    return bad(res, `Complete your profile before buying a business package: ${eligibilityMessage({ ...eligibility, kycComplete: true })}.`, {
      code: 'PROFILE_INCOMPLETE', ...eligibility,
    });
  }

  const type = (await sellableTypes()).find((t) => t.name.toLowerCase() === String(b.businessType || '').trim().toLowerCase());
  if (!type) return bad(res, 'Select a business type');

  const packageId = posId(b.packageId);
  const pkg = await findPackage(type, packageId);
  if (!pkg) return bad(res, `Select a ${type.name} package`);
  const amount = Math.round(Number(pkg.current_price || 0) * 100) / 100;
  if (!(amount >= 0)) return bad(res, 'This package has no valid price. Contact Admin.');

  const open = await db.queryOne(
    DB,
    `SELECT id, package_name FROM dbo.commerza_member_package_requests
     WHERE member_regno = @regno AND lower(business_type) = lower(@type) AND status IN ('paying', 'pending') LIMIT 1`,
    { regno, type: type.name }
  );
  if (open) return conflict(res, `Your ${type.name} request (${open.package_name}) is already waiting for admin approval.`);
  const active = await activePackageOfType(m, type);
  if (active) {
    return conflict(res, active.status === 'pending'
      ? `Your ${type.name} registration is already waiting for admin approval.`
      : `You already have an active ${type.name} package${active.expires_at ? ` until ${new Date(active.expires_at).toLocaleDateString('en-IN')}` : ''}.`);
  }

  // Prime Seller: level, pincode and category; one partner per category in a pincode.
  let prime = null;
  if (type.area === 'prime_seller') {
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

  // 1. Reserve the request. E-Wallet requests start as 'paying' until the wallet (another database) is debited.
  let reserved;
  try {
    reserved = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_member_package_requests (
         member_regno, member_login, member_name, member_mobile, member_email,
         business_type, area, package_id, package_code, package_name, list_price, offer_price, amount,
         duration_days, bonus_days, payment_mode, payment_status,
         prime_level, prime_pincode, prime_category_id, prime_category_name, prime_state_id, prime_state_name, prime_district,
         franchise_pincode, franchise_branch, franchise_place, franchise_address,
         status
       ) VALUES (
         @regno, @login, @name, @mobile, @email,
         @type, @area, @pkgId, @pkgCode, @pkgName, @listPrice, @offerPrice, @amount,
         @days, @bonus, @mode, @payStatus,
         @level, @pincode, @cid, @cname, @sid, @sname, @district,
         @frPin, @frBranch, @frPlace, @frAddress,
         @status
       ) RETURNING *`,
      {
        regno, login: memberLoginId(m), name: [m.fname, m.lname].filter(Boolean).join(' ').trim(),
        mobile: String(m.mobile || '').trim(), email: String(m.emailid || '').trim(),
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
        status: paymentMode === 'ewallet' && amount > 0 ? 'paying' : 'pending',
      }
    );
  } catch (e) {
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
          { regno, amt: amount }
        );
        if (!row) return null;
        await t.exec(
          `INSERT INTO tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
           VALUES (@regno, 'Dr', @amt, @regno, NOW(), @remark, 1, 1, 1, 1, @bal, 'BUSINESS PACKAGE')`,
          { regno, amt: amount, remark: `${type.name} package: ${pkg.name} (request #${reserved.id})`, bal: Number(row.available_fund) }
        );
        return Number(row.available_fund);
      });
    } catch (e) {
      await db.exec(DB, 'DELETE FROM dbo.commerza_member_package_requests WHERE id = @id', { id: reserved.id }).catch(() => {});
      throw e;
    }
    if (balanceAfter === null) {
      await db.exec(DB, 'DELETE FROM dbo.commerza_member_package_requests WHERE id = @id', { id: reserved.id });
      return bad(res, `Insufficient E-Wallet balance. Required: ${money(amount)}. Add funds to your E-Wallet or choose Cash to admin.`, { code: 'INSUFFICIENT_WALLET' });
    }
    reserved = await db.queryOne(
      DB,
      "UPDATE dbo.commerza_member_package_requests SET status = 'pending', payment_status = 'paid', updated_at = NOW() WHERE id = @id RETURNING *",
      { id: reserved.id }
    );
  }

  res.status(201).json({
    status: 'true',
    message: paymentMode === 'cash'
      ? `${pkg.name} (${type.name}) request sent to admin. Pay ${money(amount)} to admin; the package opens in your partner panel once admin approves it.`
      : `${pkg.name} (${type.name}) bought with your E-Wallet and sent to admin for approval. ${money(amount)} is held and refunded if admin rejects the request.`,
    request: requestOut(reserved),
    walletBalance: await memberWalletBalance(regno),
  });
}));

router.post('/api/member/business-packages/:id/cancel', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const regno = Number(req.user.plid);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_member_package_requests
     SET status = 'cancelled', reject_reason = 'Cancelled by member', updated_at = NOW()
     WHERE id = @id AND member_regno = @regno AND status = 'pending'
     RETURNING *`,
    { id: posId(req.params.id), regno }
  );
  if (!row) return conflict(res, 'Only a request still waiting for admin approval can be cancelled.');
  const refundNote = await refundIfPaid(row, 'cancelled');
  res.json({ status: 'true', message: `Request cancelled.${refundNote}`, walletBalance: await memberWalletBalance(regno) });
}));

// ---- Partner --------------------------------------------------------------------------------------------------

router.get('/api/member/business-packages/:id/invoice', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureSchemas();
  const row = await db.queryOne(
    DB,
    `SELECT i.* FROM dbo.commerza_member_package_requests r
     JOIN dbo.commerza_company_invoices i ON i.id = r.invoice_id
     WHERE r.id = @id AND r.member_regno = @regno`,
    { id: posId(req.params.id), regno: Number(req.user.plid) }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'No invoice for this package yet' });
  res.json({ status: 'true', invoiceNumber: row.invoice_number, html: companyInvoice.renderCompanyInvoiceHtml(row) });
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
  if (search) {
    where.push(`(r.member_login ILIKE @like OR r.member_name ILIKE @like OR r.member_mobile ILIKE @like
                 OR r.member_email ILIKE @like OR r.package_name ILIKE @like OR COALESCE(r.prime_pincode, '') ILIKE @like
                 OR COALESCE(r.franchise_pincode, '') ILIKE @like)`);
    params.like = `%${search}%`;
  }
  const whereSql = where.join(' AND ');
  const [rows, total, counts, types] = await Promise.all([
    db.query(DB, `SELECT r.* FROM dbo.commerza_member_package_requests r WHERE ${whereSql} ORDER BY r.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_member_package_requests r WHERE ${whereSql}`, params),
    db.query(DB, "SELECT status, COUNT(*)::int AS n FROM dbo.commerza_member_package_requests WHERE status <> 'paying' GROUP BY status"),
    sellableTypes(),
  ]);
  res.json({
    status: 'true',
    requests: rows.map(requestOut),
    pagination: buildPagination(page, limit, Number(total || 0)),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
    businessTypes: types.map((t) => t.name),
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
    pwHash: hashStaffPassword(crypto.randomBytes(12).toString('hex')),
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

const approveRequest = asyncHandler(async (req, res) => {
  await ensureSchemas();
  const id = posId(req.params.id);
  const row = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_member_package_requests WHERE id = @id', { id });
  if (!row) return res.status(404).json({ status: 'false', message: 'Request not found' });
  if (row.status !== 'pending') return conflict(res, `This request is already ${row.status}.`);

  let pay;
  if (row.payment_mode === 'cash') {
    const parsed = readCashPayment(req.body || {}, row);
    if (parsed.error) return bad(res, parsed.error);
    pay = parsed.values;
  } else {
    pay = { mode: 'member_ewallet', amount: Number(row.amount), referenceNo: `EWALLET-REQ-${row.id}`, paidOn: null, notes: '' };
  }

  const m = await findMemberByRegno(Number(row.member_regno));
  if (!m) return bad(res, 'The member account of this request no longer exists.');
  const by = String(req.user.userName || 'admin').slice(0, 120);
  const remark = String(req.body?.remark || '').trim().slice(0, 300);
  const effectiveDays = Number(row.duration_days || 365) + Number(row.bonus_days || 0);

  if (row.area === 'town_franchise') {
    const own = await memberFranchise(Number(row.member_regno));
    const clash = await fval.pincodeClash([row.franchise_pincode], own?.id || 0);
    if (clash) return conflict(res, `${clash}. Reject this request with a reason.`);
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
              amountPaid: pay.amount, commissionBaseAmount: Number(pkg.price || 0),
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
            maxProducts: Number(pkg?.max_products || 25),
            local: pkg ? Boolean(pkg.local_delivery_allowed) : true,
            sr: pkg ? Boolean(pkg.shiprocket_allowed) : true,
            features: JSON.stringify(pkg?.features_json || []),
            listPrice: Number(row.list_price || 0), offerPrice: row.offer_price,
            expected: Number(row.amount || 0), paid: pay.amount, commissionBase: Number(row.list_price || 0),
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
            amountPaid: pay.amount, commissionBaseAmount: Number(row.list_price || 0),
          };
        }
      }

      // Commerzaa's tax invoice (CGPL/26-27/NN) for what was paid, numbered in this same transaction.
      const invoice = await companyInvoice.createPackageInvoice(t, { ...row, pmid: acct.pmid }, m, pay.amount, by);

      return t.queryOne(
        `UPDATE dbo.commerza_member_package_requests
         SET status = 'approved', payment_status = 'paid', pmid = @pmid,
             invoice_id = @invoiceId, invoice_number = @invoiceNumber,
             subscription_id = @subId, prime_payment_id = @payId, franchise_id = @frId,
             collected_mode = @collected, payment_reference = @ref, paid_on = COALESCE(@paidOn::date, CURRENT_DATE),
             payment_notes = @notes, reviewed_by = @by, reviewed_at = NOW(),
             starts_at = NOW(), expires_at = NOW() + (@days::int * INTERVAL '1 day'), updated_at = NOW()
         WHERE id = @id
         RETURNING *`,
        {
          id, pmid: acct.pmid, subId: subscriptionId, payId: primePaymentId, frId: franchiseId,
          collected: pay.mode === 'member_ewallet' ? 'ewallet' : pay.mode, ref: pay.referenceNo, paidOn: pay.paidOn,
          notes: pay.notes || remark, by, days: effectiveDays,
          invoiceId: invoice ? Number(invoice.id) : null, invoiceNumber: invoice?.invoice_number || '',
        }
      );
    });
  } catch (e) {
    if (e && e.code === '23505' && /prime/.test(String(e.constraint || e.message))) {
      return conflict(res, 'Another partner already holds this Prime category in this pincode. Reject this request with a reason.');
    }
    throw e;
  }
  if (!done) return conflict(res, 'This request was already reviewed.');

  let commissionNote = '';
  if (commission) {
    await payReferralCommission(commission);
    const ledger = await db.queryOne(
      DB,
      'SELECT status FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @id',
      { source: commission.source, id: commission.purchaseId }
    );
    if (['failed', 'pending'].includes(String(ledger?.status))) commissionNote = ' Referral commission needs admin attention.';
  }
  res.json({
    status: 'true',
    message: `${done.package_name} (${done.business_type}) approved for ${done.member_login}.${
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
  res.json({ status: 'true', message: `Request rejected.${refundNote}` });
});

router.post('/api/admin/member-package-requests/:id/approve', ...adminGuard, approveRequest);
router.post('/api/admin/member-package-requests/:id/reject', ...adminGuard, rejectRequest);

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
