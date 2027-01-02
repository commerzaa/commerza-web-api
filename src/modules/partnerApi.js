'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const db = require('../db');
const config = require('../config');
const { signToken, auth, optionalAuth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { Encryptword } = require('../utils/crypto');
const { hashStaffPassword, verifyStaffPassword, checkStrongPassword } = require('../lib/staffPassword');
const { requestPasswordReset, resetPasswordWithToken } = require('../lib/partnerPasswordReset');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { normalizeImageUpload } = require('../lib/imageSpecs');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { packageOfferProjection } = require('../lib/packageOffers');
const { payReferralCommission } = require('../lib/referralCommission');
const {
  findAffiliateMember, findMemberByRegno, evaluateMemberEligibility, eligibilityMessage, memberLoginId, ensurePartnerAccount, findPartnerAccount,
  memberRegnoForPartner, memberShops, memberAccountLoginState, passwordUsedFor, passwordUsedMessage,
} = require('../lib/memberAccount');
const DAL_RegistrationOrLogin = require('../lib/member/DAL_RegistrationOrLogin');
const UtilityClass = require('../lib/member/UtilityClass');
const {
  getActivePrimeLevels, getPartnerPrimeApplication,
} = require('../lib/primeMeetings');
const {
  ensureDispatchSchema,
  checkParentReadyForDispatch,
  startOrEscalateLocalDispatch,
  notifyNearbyDeliveryBoys,
  notifyAssignedShopRider,
} = require('../lib/deliveryDispatch');
const { shopOrderStreams, emitShopOrderEvent } = require('../lib/shopEvents');
const fcmPush = require('../lib/fcmPush');
const webPush = require('../lib/webPush');
const { routeOrderToTerritoryFranchise } = require('../lib/franchiseRouting');
const { calculateStoreDeliveryQuotes } = require('../lib/deliveryPricing');
const { ensureBrandSchema } = require('./brands-admin');
const { createSession, rotateSession, revokeSession, ensureRefreshTokenTable } = require('../lib/refreshTokens');
const { parsePagination, buildPagination } = require('../lib/pagination');
const sizeTypes = require('../lib/sizeTypes');
const { authLimiter, refreshLimiter, portalMethodLimiter } = require('../lib/rateLimiters');
const {
  checkText, checkEmail, checkPhone, checkPincode,
  checkNumber, checkPassword, checkOptionalRegex, firstError,
} = require('../lib/validators');
const shiprocket = require('../lib/shiprocket');
const orderSms = require('../lib/orderSms');
const orderEmails = require('../lib/orderEmails');

const { ensureBulkSchema, readListing, insertListing } = require('../lib/bulkListings');
const { readProductFile, suggestCategory } = require('../lib/productFileImport');
const sharePoints = require('../lib/sharePoints');
const { STORE_TYPE, parseSellOnline, sellOnlineOfNew } = require('../lib/storeType');
const gstRates = require('../lib/gstRates');
const { suggestHsn } = require('../lib/hsnSuggest');
const productOffers = require('../lib/productOffers');
const productNotifications = require('../lib/productNotifications');
const orderStock = require('../lib/orderStock');
const priceRequests = require('../lib/productPriceRequests');
const orderInvoice = require('../lib/orderInvoice');
const router = express.Router();
const DB = 'shopping';
// partnerMenuAccess: refuses areas admin hid for this shop type (Partner Menu Access).
const guard = [auth, requireType('merchant'), partnerMenuAccess];
/**
 * ims_subproduct.isverified: 0 pending QC, 1 approved, 2 rejected, 3 deleted by the seller.
 * Deleted products drop out of admin approval, the shop, the storefront and plan usage (all filter on 0 / 1 / 2);
 * only the seller sees them, marked Deleted, in Product Upload History.
 */
const PRODUCT_DELETED = 3;
async function ensureShopOrderReleased(orderId, pmid, res) {
  const result = await db.queryOne(
    DB,
    `SELECT o.id, o.delivery_method, r.routing_status
     FROM dbo.commerza_orders o
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     WHERE o.id = @id AND o.pmid = @pmid`,
    { id: orderId, pmid }
  );
  if (!result) {
    res.status(404).json({ status: 'false', message: 'Order not found' });
    return false;
  }
  // Local delivery orders bypass franchise approval (including older pending local orders)
  if (String(result.delivery_method || '').toLowerCase() === 'local') return true;
  const status = result.routing_status;
  if (!status || ['sent_to_shop', 'shop_accepted'].includes(String(status))) return true;
  res.status(409).json({
    status: 'false',
    code: 'ORDER_NOT_RELEASED_TO_SHOP',
    message: `This order is not actionable by the shop while routing is ${status.replace(/_/g, ' ')}.`,
  });
  return false;
}
router.use('/api/partner', portalMethodLimiter);

// Live per-shop SSE subscribers imported from ../lib/shopEvents

async function getPartnerSubscriptionState(pmid) {
  await ensureCommerzaSchema();
  const latest = await db.queryOne(
    DB,
    `SELECT s.*, pkg.code AS package_code,
            COALESCE(s.max_products, pkg.max_products) AS max_products,
            COALESCE(pkg.can_add_products, TRUE) AS can_add_products,
            COALESCE(s.local_delivery_allowed, pkg.local_delivery_allowed) AS local_delivery_allowed,
            COALESCE(s.shiprocket_allowed, pkg.shiprocket_allowed) AS shiprocket_allowed
     FROM commerza_partner_subscriptions s
     LEFT JOIN commerza_packages pkg ON pkg.id = s.package_id
     WHERE s.pmid = @pmid
     ORDER BY s.id DESC LIMIT 1`,
    { pmid }
  );
  const active = await db.queryOne(
    DB,
    `SELECT s.*, pkg.code AS package_code,
            COALESCE(s.max_products, pkg.max_products) AS max_products,
            COALESCE(pkg.can_add_products, TRUE) AS can_add_products,
            COALESCE(s.local_delivery_allowed, pkg.local_delivery_allowed) AS local_delivery_allowed,
            COALESCE(s.shiprocket_allowed, pkg.shiprocket_allowed) AS shiprocket_allowed
     FROM commerza_partner_subscriptions s
     LEFT JOIN commerza_packages pkg ON pkg.id = s.package_id
     WHERE s.pmid = @pmid
       AND s.status = 'approved'
       AND (s.expires_at IS NULL OR s.expires_at > NOW())
     ORDER BY s.id DESC LIMIT 1`,
    { pmid }
  );
  const usedProducts = await db.scalar(
    DB,
    // Plan limit counts products, not variants: a product with 5 sizes / colours is 1 (any variant not deleted).
    `SELECT COUNT(DISTINCT sp.mprid)::int FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> 3`,
    { pmid }
  );

  let memberPackage = null;
  if (!active) {
    const pl = await db.queryOne(
      DB,
      'SELECT loginid, emailid, phone FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1',
      { pmid }
    );
    if (pl) {
      const mm = await db.queryOne(
        'affiliate',
        `SELECT mm.regno, mm.kid, mm.kitprice, km.pcode, km.title, km.type, km.noofkeywords
         FROM dbo.member_master mm
         LEFT JOIN dbo.kit_master km ON km.kid = mm.kid
         WHERE lower(COALESCE(mm.loginid, '')) = lower(@login)
            OR (@email <> '' AND lower(COALESCE(mm.emailid, '')) = lower(@email))
            OR (@phone <> '' AND COALESCE(mm.mobile, '') = @phone)
         LIMIT 1`,
        {
          login: String(pl.loginid || '').trim(),
          email: String(pl.emailid || '').trim(),
          phone: String(pl.phone || '').trim(),
        }
      ).catch(() => null);

      const kid = Number(mm?.kid || 0);
      if (kid > 0) {
        const priceNum = Number(mm.kitprice || 0);
        const maxProd = Number(mm.noofkeywords || 0) > 0
          ? Number(mm.noofkeywords)
          : (priceNum >= 4999 ? 9999 : priceNum >= 1999 ? 100 : priceNum >= 999 ? 25 : 10);
        memberPackage = {
          source: 'member_package',
          kid,
          package_type: mm.type || 'Seller',
          package_code: mm.pcode || `KIT-${kid}`,
          package_name: mm.title || `Member Package #${kid}`,
          amount_paid: priceNum,
          max_products: maxProd,
          local_delivery_allowed: true,
          shiprocket_allowed: priceNum >= 1999,
          status: 'approved',
        };
      }
    }
  }

  // An approved Prime Seller package also opens the shop (products, orders, delivery, coupons, staff).
  // Checked even when an old member kit exists, so the active plan's "Maximum products" is used, not the kit's.
  let primePlan = null;
  if (!active) {
    const primeApp = await getPartnerPrimeApplication(pmid).catch(() => null);
    if (primeApp?.status === 'approved' && (!primeApp.expiresAt || new Date(primeApp.expiresAt) > new Date())) {
      // Prime packages live in commerza_prime_packages (their own "Maximum products" from Package Plans).
      const pkg = primeApp.packageId
        ? await db.queryOne(DB, 'SELECT code, name, max_products FROM dbo.commerza_prime_packages WHERE id = @id LIMIT 1', { id: primeApp.packageId }).catch(() => null)
        : null;
      primePlan = {
        source: 'prime_seller',
        package_id: primeApp.packageId,
        package_type: 'Prime Seller',
        package_code: pkg?.code || 'PRIME',
        package_name: pkg?.name || primeApp.label || 'Prime Seller',
        max_products: Number(pkg?.max_products || 0) || 25,
        local_delivery_allowed: true,
        shiprocket_allowed: true,
        expires_at: primeApp.expiresAt,
        status: 'approved',
      };
    }
  }

  // An approved, active Town Franchise opens the shop too, with its package's "Maximum products".
  let franchisePlan = null;
  if (!active && !primePlan) {
    const regno = await memberRegnoForPartner(pmid).catch(() => 0);
    const fr = regno ? await db.queryOne(
      DB,
      `SELECT f.package_id, f.expires_at, p.code, p.name, p.max_products, COALESCE(p.can_add_products, TRUE) AS can_add_products
       FROM dbo.commerza_franchises f
       LEFT JOIN dbo.commerza_franchise_packages p ON p.id = f.package_id
       WHERE f.member_regno = @regno
         AND f.approval_status = 'approved' AND upper(COALESCE(f.status, '')) = 'ACTIVE'
         AND (f.expires_at IS NULL OR f.expires_at > NOW())
       ORDER BY f.id DESC LIMIT 1`,
      { regno: Number(regno) }
    ).catch(() => null) : null;
    if (fr) {
      franchisePlan = {
        source: 'town_franchise',
        package_id: fr.package_id == null ? null : Number(fr.package_id),
        package_type: 'Town Franchise',
        package_code: fr.code || 'FRANCHISE',
        package_name: fr.name || 'Town Franchise',
        max_products: Number(fr.max_products || 0) || 25,
        can_add_products: fr.can_add_products !== false,
        local_delivery_allowed: true,
        shiprocket_allowed: true,
        expires_at: fr.expires_at || null,
        status: 'approved',
      };
    }
  }

  // Same KYC rule as the Shop Profile & KYC page (GET /api/partner/kyc), via kycStatusOf.
  const [mmKyc, sdRow] = await Promise.all([
    findLinkedMemberForPartner(pmid),
    db.queryOne(
      DB,
      'SELECT is_profile_completed, kyc_all_status, kyc_remark, pan_number FROM commerza_shop_details WHERE pmid = @pmid LIMIT 1',
      { pmid }
    ).catch(() => null),
  ]);
  const kycRowForState = mmKyc
    ? await db.queryOne(
      'affiliate',
      'SELECT allstatus, idfruntimgremark, panremark, bankremark, photoremark FROM dbo.tbl_member_kyc_details WHERE regno = @r LIMIT 1',
      { r: Number(mmKyc.regno) }
    ).catch(() => null)
    : null;
  const kycStatus = kycStatusOf(mmKyc, kycRowForState, sdRow);
  const kycApproved = kycStatus === 'APPROVED';
  const kycRemark = kycRowForState?.idfruntimgremark || kycRowForState?.panremark || kycRowForState?.bankremark
    || kycRowForState?.photoremark || sdRow?.kyc_remark || '';
  // Registered = the Shop Profile was saved once, or Register Shop already gave the shop its essentials
  // (name, mobile, address, pincode). Only an incomplete shop is asked to finish its registration.
  const shopRow = sdRow?.is_profile_completed ? null : await db.queryOne(
    DB,
    'SELECT companyname, mobileno, address, pincode FROM portal_master WHERE pmid = @pmid LIMIT 1',
    { pmid }
  ).catch(() => null);
  // Fields the Shop Profile still needs (shown to the partner so they know what to fill in).
  const shopMissingFields = sdRow?.is_profile_completed ? [] : [
    ['Shop / Company Name', String(shopRow?.companyname || '').trim() !== ''],
    ['Contact Phone', String(shopRow?.mobileno || '').trim() !== ''],
    ['Shop Address', String(shopRow?.address || '').trim() !== ''],
    ['Pincode (6 digits)', /^[0-9]{6}$/.test(String(shopRow?.pincode || '').trim())],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  const shopCompleted = Boolean(sdRow?.is_profile_completed || (shopRow && shopMissingFields.length === 0));

  const shopTypeRow = await db.queryOne(
    DB,
    `SELECT COALESCE(t.name, b.business_type) AS business_type, t.area, t.menu_keys
     FROM dbo.commerza_partner_business_type b
     LEFT JOIN dbo.commerza_package_types t
       ON t.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(t.name) = lower(b.business_type))
     WHERE b.pmid = @pmid
     LIMIT 1`,
    { pmid }
  ).catch(() => null);
  const { typeAllowsProducts } = require('../lib/partnerMenus');
  const businessType = shopTypeRow?.business_type || '';
  const typeAllows = shopTypeRow ? typeAllowsProducts({ name: businessType, area: shopTypeRow.area, menu_keys: shopTypeRow.menu_keys }) : true;

  const effectivePlan = active || primePlan || franchisePlan || memberPackage;
  const planAllows = effectivePlan
    ? (effectivePlan.can_add_products !== undefined && effectivePlan.can_add_products !== null
      ? Boolean(effectivePlan.can_add_products)
      : typeAllows)
    : false;
  const rawMax = effectivePlan ? Number(effectivePlan.max_products || 0) : 0;
  const maxProducts = effectivePlan && typeAllows && planAllows ? (rawMax > 0 ? rawMax : 25) : 0;
  // Managing existing products (edit, stock, offers) needs the shop + package; adding new ones also needs KYC approval.
  const canManageProducts = Boolean(effectivePlan && shopCompleted && typeAllows && planAllows && maxProducts > 0);
  const canAddProducts = canManageProducts && kycApproved;
  const productPermissionReason = !effectivePlan
    ? (latest?.status === 'pending'
      ? 'Your package payment is pending admin verification. You can add products once approved.'
      : `Please purchase a ${businessType || 'Partner'} package first.`)
    : (!typeAllows || !planAllows || maxProducts <= 0)
      ? `Product catalog is not enabled for ${businessType || effectivePlan.package_type || 'this'} package.`
      : '';

  // The package itself has no products ("Allow adding products" unticked): KYC or shop details cannot change that.
  const productsNotInPackage = Boolean(effectivePlan) && (!typeAllows || !planAllows || maxProducts <= 0);

  // 0 none, 1 online, 2 offline, 3 online & offline (lib/storeType).
  const storeType = Number(await db.scalar(DB, 'SELECT COALESCE(storetypeid, 0) FROM portal_master WHERE pmid = @pmid', { pmid }) || 0);

  return {
    storeType,
    kycApproved,
    kycStatus,
    kycRemark,
    shopCompleted,
    shopMissingFields,
    businessType,
    typeAllowsProducts: typeAllows,
    planAllowsProducts: planAllows,
    productPermissionReason,
    // Adding products needs Shop Registration AND KYC approval; orders, edits and stock need only the shop + package.
    canAddProducts,
    canManageProducts,
    addProductsBlockedReason: productsNotInPackage
      ? productPermissionReason
      : !shopCompleted
        ? `Complete your Shop Registration in Shop Profile & KYC before adding products.${shopMissingFields.length ? ` Missing: ${shopMissingFields.join(', ')}.` : ''}`
        : !kycApproved
          ? (kycStatus === 'PENDING'
            ? 'Your KYC is waiting for admin approval. You can add products once it is approved.'
            : kycStatus === 'REJECTED'
              ? `Your KYC was rejected${kycRemark ? ` (${kycRemark})` : ''}. Update it in Shop Profile & KYC to add products.`
              : 'Submit your KYC in Shop Profile & KYC. You can add products once admin approves it.')
          : productPermissionReason,
    activeSubscription: effectivePlan || null,
    latestSubscription: latest || memberPackage || null,
    usedProducts: Number(usedProducts || 0),
    maxProducts,
    remainingProducts: Math.max(0, maxProducts - Number(usedProducts || 0)),
  };
}

const requireApprovedSubscription = asyncHandler(async (req, res, next) => {
  const pmid = Number(req.user.pmid);
  const state = await getPartnerSubscriptionState(pmid);
  // No KYC check here: products, orders, coupons and delivery settings work without Admin KYC approval.
  if (!state.shopCompleted) {
    return res.status(403).json({
      status: 'false',
      code: 'SHOP_REGISTRATION_REQUIRED',
      message: 'Please complete your Shop Registration in Shop Profile before adding products.',
    });
  }
  if (!state.canManageProducts) {
    const permDenied = Boolean(state.activeSubscription) && (!state.typeAllowsProducts || !state.planAllowsProducts || state.maxProducts <= 0);
    return res.status(403).json({
      status: 'false',
      code: permDenied ? 'PRODUCT_PERMISSION_DENIED' : 'SUBSCRIPTION_REQUIRED',
      message: state.productPermissionReason || (state.latestSubscription?.status === 'pending'
        ? 'Your package payment is pending admin verification. You can add products once approved.'
        : 'Please purchase a Member Package or Partner Plan first.'),
    });
  }
  req.subscriptionState = state;
  next();
});

/** Adding new products (single, file upload, new variant): also needs KYC approval. Run after requireApprovedSubscription. */
const requireKycForNewProducts = (req, res, next) => {
  const state = req.subscriptionState;
  if (state && !state.kycApproved) {
    return res.status(403).json({
      status: 'false',
      code: 'KYC_REQUIRED',
      message: state.addProductsBlockedReason || 'Complete KYC approval before adding products.',
    });
  }
  next();
};

function makeSafeFileName(prefix, ext = 'png') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
}

// ---- Auth: Register & Login ----------------------------------------------------------------
router.post('/api/partner/register', authLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const {
    companyName, ownerName, email, phone, password,
    address = '', pincode = '', areaName = '', description = '', referralCode = '',
  } = req.body || {};

  const validationErr = firstError([
    checkText(companyName, 'Company name', { required: true, min: 2, max: 120 }),
    checkText(ownerName, 'Owner name', { required: false, max: 100 }),
    checkEmail(email, { required: true, max: 120 }),
    checkPhone(phone, { required: true }),
    checkStrongPassword(password, { required: true, requireSpecial: true }),
    checkPincode(pincode, { required: false }),
    checkText(address, 'Address', { required: false, max: 300 }),
    checkText(areaName, 'Area name', { required: false, max: 120 }),
    checkText(description, 'Description', { required: false, max: 500 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }

  const existing = await db.queryOne(
    DB,
    'SELECT plid FROM portal_login WHERE lower(emailid) = lower(@email) OR lower(loginid) = lower(@email) OR phone = @phone LIMIT 1',
    { email, phone }
  );
  if (existing) {
    return res.status(409).json({ status: 'false', message: 'A partner account with this email or phone already exists' });
  }

  // A referral code that matches no partner is refused here, so the account is never created without its
  // referrer (the referrer would silently miss the package referral commission).
  if (String(referralCode || '').trim()) {
    const referrer = await db.queryOne(
      DB,
      'SELECT plid FROM portal_login WHERE upper(referalcode) = upper(@rc) LIMIT 1',
      { rc: String(referralCode).trim() }
    );
    if (!referrer) {
      return res.status(400).json({ status: 'false', message: 'Invalid referral code. Check the code or leave it blank.' });
    }
  }

  const encPassword = Encryptword(password) || password;
  const result = await db.tx(DB, async (t) => {
    const nextPmid = await t.scalar('SELECT COALESCE(MAX(pmid), 0) + 1 FROM portal_master');
    const nextPlid = await t.scalar('SELECT COALESCE(MAX(plid), 0) + 1 FROM portal_login');

    await t.query(
      `INSERT INTO portal_master
        (pmid, companyname, mobileno, address, pincode, active, areaname, companydesc, comemailid, isverified, doc)
       VALUES
        (@pmid, @companyName, @phone, @address, @pincode, true, @areaName, @description, @email, 0, NOW())`,
      { pmid: nextPmid, companyName, phone, address, pincode, areaName, description, email }
    );

    const names = String(ownerName || companyName).trim().split(/\s+/);
    const fname = names[0] || companyName;
    const lname = names.slice(1).join(' ');
    const myRefCode = `CMZ-P${nextPmid}`;

    let introPlid = null;
    let parentPlid = null;
    let communitySide = null;
    let refralId = null;
    if (String(referralCode || '').trim()) {
      const refRow = await t.queryOne(
        'SELECT plid, pmid, referalcode FROM portal_login WHERE upper(referalcode) = upper(@rc) LIMIT 1',
        { rc: String(referralCode).trim() }
      );
      if (refRow) {
        introPlid = Number(refRow.plid);
        refralId = refRow.referalcode;
        const rawSide = String(req.body?.side || '').trim().toLowerCase();
        let targetSideNum = rawSide === 'right' || rawSide === '2' ? 2 : rawSide === 'left' || rawSide === '1' ? 1 : 0;
        if (!targetSideNum) {
          const leftTaken = await t.queryOne(
            'SELECT plid FROM portal_login WHERE parent_plid = @p AND COALESCE(communityside, 1) = 1 LIMIT 1',
            { p: introPlid }
          );
          targetSideNum = leftTaken ? 2 : 1;
        }
        let cursor = introPlid;
        for (let depth = 0; depth < 50; depth++) {
          const child = await t.queryOne(
            'SELECT plid FROM portal_login WHERE parent_plid = @p AND COALESCE(communityside, 1) = @s LIMIT 1',
            { p: cursor, s: targetSideNum }
          );
          if (!child) break;
          cursor = Number(child.plid);
        }
        parentPlid = cursor;
        communitySide = targetSideNum;
      }
    }

    await t.query(
      `INSERT INTO portal_login
        (plid, pmid, loginid, password, active, isactive, username, fname, lname, phone, emailid,
         referalcode, intro_plid, parent_plid, communityside, refral_id, ismerchantpanelaccepted, doc)
       VALUES
        (@plid, @pmid, @email, @password, true, true, @email, @fname, @lname, @phone, @email,
         @myRefCode, @introPlid, @parentPlid, @communitySide, @refralId, 1, NOW())`,
      { plid: nextPlid, pmid: nextPmid, email, password: encPassword, fname, lname, phone, myRefCode, introPlid, parentPlid, communitySide, refralId }
    );

    await t.query(
      `INSERT INTO commerza_shop_delivery_settings (pmid, local_pincodes)
       VALUES (@pmid, @pincode)
       ON CONFLICT (pmid) DO NOTHING`,
      { pmid: nextPmid, pincode }
    );

    return { pmid: Number(nextPmid), plid: Number(nextPlid) };
  });

  const session = await createSession({
    userType: 'merchant',
    subjectId: result.plid,
    subjectKey: email,
    payload: {
      plid: result.plid,
      pmid: result.pmid,
      userName: email,
      companyName,
      userType: 'merchant',
    },
  });

  res.status(201).json({
    status: 'true',
    message: 'Shop registered successfully. Pending admin verification.',
    token: session.token,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresIn,
    partner: {
      plid: result.plid,
      pmid: result.pmid,
      uniqueId: `CMZ-P${result.pmid}`,
      companyName,
      email,
      phone,
      isVerified: 0,
      canAddProducts: false,
    },
    subscription: { canAddProducts: false, activeSubscription: null, latestSubscription: null, usedProducts: 0, maxProducts: 0, remainingProducts: 0 },
  });
}));

const activationOtpStore = new Map();
const MAX_OTP_TRIES = 5;
/** Shows the OTP on the page, for local testing only: set SHOW_DEV_OTP=true in the local .env, never on a server. */
const showDevOtp = () => process.env.SHOW_DEV_OTP === 'true' && config.env !== 'production';

function storeActivationOtp(key, otp) {
  activationOtpStore.set(String(key).toLowerCase(), {
    otp: String(otp),
    expiresAt: Date.now() + 10 * 60 * 1000,
    tries: 0,
  });
}

function verifyActivationOtp(key, otp) {
  const entry = activationOtpStore.get(String(key).toLowerCase());
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    activationOtpStore.delete(String(key).toLowerCase());
    return false;
  }
  if (entry.otp === String(otp).trim()) return true;
  entry.tries += 1;
  if (entry.tries >= MAX_OTP_TRIES) activationOtpStore.delete(String(key).toLowerCase()); // a new OTP is needed
  return false;
}

router.post('/api/partner/search-affiliates', asyncHandler(async (req, res) => {
  const q = String(req.body?.q || '').trim();
  if (q.length < 2) return res.json({ status: 'true', items: [] });
  const rows = await db.query(
    'affiliate',
    `SELECT mm.regno, mm.loginid, mm.username, mm.fname, mm.lname, mm.mobile, mm.emailid
     FROM dbo.member_master mm
     WHERE lower(COALESCE(mm.loginid, '')) LIKE lower(@like)
        OR lower(COALESCE(mm.fname, '')) LIKE lower(@like)
        OR lower(COALESCE(mm.emailid, '')) LIKE lower(@like)
        OR COALESCE(mm.mobile, '') LIKE @like
     ORDER BY mm.regno ASC
     LIMIT 8`,
    { like: `%${q}%` }
  );
  res.json({
    status: 'true',
    items: rows.map((m) => ({
      affiliateId: String(m.loginid || m.username || `CO${m.regno}`).trim(),
      fullName: [m.fname, m.lname].filter(Boolean).join(' ').trim(),
      mobile: String(m.mobile || '').trim(),
      email: String(m.emailid || '').trim(),
    })),
  });
}));

router.post('/api/partner/lookup-affiliate', asyncHandler(async (req, res) => {
  const identifier = String(req.body?.identifier || req.body?.email || req.body?.mobile || req.body?.affiliateId || '').trim();
  if (!identifier) return res.status(400).json({ status: 'false', found: false, message: 'Affiliate ID, Mobile, or Email is required' });
  const m = await findAffiliateMember(identifier);
  if (!m) {
    return res.json({ status: 'false', found: false, message: 'No Member account found for this detail.' });
  }

  const loginId = String(m.loginid || m.username || `CO${m.regno}`).trim();
  const [shops, eligibility, pkg] = await Promise.all([
    memberShops(m),
    evaluateMemberEligibility(m),
    memberShopsWithPackages(m).catch(() => ({ needsActivation: [] })),
  ]);

  res.json({
    status: 'true',
    found: true,
    // Business types whose package is active but that have no shop yet: the signup page offers to switch to one.
    packageTypesToActivate: pkg.needsActivation || [],
    affiliateId: loginId,
    fullName: [m.fname, m.lname].filter(Boolean).join(' ').trim(),
    mobile: String(m.mobile || '').trim(),
    email: String(m.emailid || '').trim(),
    cityName: String(m.cityname || '').trim(),
    stateName: String(m.statename || '').trim(),
    pincode: String(m.pincode || '').trim(),
    // Types this member already has a shop for. hasUntypedShop: an older shop with no recorded type.
    registeredTypes: shops.filter((s) => s.activated && s.businessType).map((s) => s.businessType),
    hasUntypedShop: shops.some((s) => s.activated && !s.businessType),
    ...eligibility,
  });
}));

/**
 * The member's registered shop that blocks registering `businessType`: one shop per type, any number of types.
 * An older shop with no recorded type also blocks, because registering would take it over and replace its password.
 */
async function registeredShopOfType(m, businessType) {
  const shop = await findPartnerAccount(m, null, businessType);
  return shop?.activated ? shop : null;
}

function shopAlreadyRegistered(res, m, shop) {
  const name = shop.businessType || 'Partner';
  return res.status(400).json({
    status: 'false',
    code: 'SHOP_ALREADY_REGISTERED',
    businessType: name,
    message: shop.businessType
      ? `A ${name} shop is already registered for ${memberLoginId(m)}. Sign in to it, or choose another business type.`
      : `A Partner shop is already registered for ${memberLoginId(m)}. Please sign in.`,
  });
}

router.post('/api/partner/send-activation-otp', authLimiter, asyncHandler(async (req, res) => {
  const affiliateId = String(req.body?.affiliateId || '').trim();
  const mobile = String(req.body?.mobile || '').trim();
  const email = String(req.body?.email || '').trim();
  const lookupKey = affiliateId || email || mobile;
  if (!lookupKey) return res.status(400).json({ status: 'false', message: 'Affiliate ID, Email ID, or Mobile No. is required' });

  const m = await findAffiliateMember(lookupKey);
  if (!m) {
    return res.status(400).json({
      status: 'false',
      message: 'Only registered Members can activate a Partner account. Please register as a Member first.',
    });
  }

  const requestedType = String(req.body?.businessType || '').trim();
  const registeredShop = requestedType ? await registeredShopOfType(m, requestedType) : null;
  if (registeredShop) return shopAlreadyRegistered(res, m, registeredShop);

  // Only the member's registered email proves it is them; a typed email is used only when the member has none.
  const registeredEmail = String(m.emailid || '').trim();
  if (registeredEmail && email && email.toLowerCase() !== registeredEmail.toLowerCase()) {
    return res.status(400).json({ status: 'false', message: 'Use the Email ID registered on your Member account. The OTP is sent only to that email.' });
  }
  const targetEmail = registeredEmail || email;
  if (!targetEmail) {
    return res.status(400).json({ status: 'false', message: 'Email ID is required to send Email OTP' });
  }

  const mailer = require('../lib/mailer');
  const devOtpMode = showDevOtp();
  const otp = devOtpMode ? '1234' : String(crypto.randomInt(100000, 1000000));
  const loginId = String(m.loginid || m.username || `CO${m.regno}`).trim();
  storeActivationOtp(loginId, otp); // valid for this member only

  // Sent from the Gmail account in .env (src/lib/mailer.js)
  let emailSent = false;
  if (!devOtpMode && mailer.isConfigured()) {
    try {
      await mailer.sendOtpEmail({ to: targetEmail, otp, name: [m.fname, m.lname].filter(Boolean).join(' ') || loginId, purpose: 'verify', validMinutes: 10 });
      emailSent = true;
    } catch (e) {
      console.error('[partner] activation OTP email failed:', e.message);
    }
  }

  if (!emailSent && !devOtpMode) {
    activationOtpStore.delete(loginId.toLowerCase());
    return res.status(503).json({ status: 'false', message: 'The OTP email could not be sent. Please try again in a few minutes.' });
  }

  res.json({
    status: 'true',
    email: targetEmail,
    emailSent,
    message: emailSent ? `Email OTP sent to ${targetEmail}.` : 'Email could not be sent. Use the test OTP shown here.',
    ...(devOtpMode ? { devOtp: otp } : {}),
  });
}));

router.post('/api/partner/verify-activation-otp', authLimiter, asyncHandler(async (req, res) => {
  const affiliateId = String(req.body?.affiliateId || '').trim();
  const mobile = String(req.body?.mobile || '').trim();
  const email = String(req.body?.email || '').trim();
  const otp = String(req.body?.otp || '').trim();
  if (!otp) return res.status(400).json({ status: 'false', verified: false, message: 'OTP is required' });

  const m = await findAffiliateMember(affiliateId || email || mobile);
  const otpKeyLogin = m ? String(m.loginid || m.username || `CO${m.regno}`).trim() : '';
  const ok = otpKeyLogin && verifyActivationOtp(otpKeyLogin, otp);
  if (!ok) {
    return res.status(400).json({ status: 'false', verified: false, message: 'Invalid or expired OTP' });
  }
  res.json({ status: 'true', verified: true, message: 'Email OTP verified! You can now set your Password.' });
}));

/**
 * Which packages a partner gets. isPrime: signed up as a Prime Seller, who gets only Prime Seller packages
 * (commerza_prime_packages), never partner packages. Otherwise packageType is the commerza_packages.package_type
 * they may buy; null when no type is recorded (accounts from before types were recorded): they see every package.
 */
async function partnerPackageScope(pmid) {
  const row = await db.queryOne(
    DB,
    `SELECT COALESCE(t.name, b.business_type) AS business_type, t.area
     FROM dbo.commerza_partner_business_type b
     LEFT JOIN dbo.commerza_package_types t
       ON t.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(t.name) = lower(b.business_type))
     WHERE b.pmid = @pmid`,
    { pmid }
  );
  if (!row) return { packageType: null, isPrime: false };
  const isPrime = row.area === 'prime_seller';
  return { packageType: row.business_type, isPrime };
}

// Active business types a shop can register as (admin: Package Plans → types), Town Franchise included.
async function signupBusinessTypes() {
  await ensureCommerzaSchema();
  return db.query(
    DB,
    `SELECT id, name, area FROM dbo.commerza_package_types
     WHERE is_active = true
     ORDER BY sort_order, id`
  );
}

router.get('/api/partner/business-types', asyncHandler(async (req, res) => {
  const [types, primeLevels] = await Promise.all([signupBusinessTypes(), getActivePrimeLevels()]);
  res.json({ status: 'true', types, primeLevels });
}));

// Register Shop. A signed-up member (Affiliate ID mandatory) verifies their email OTP, picks the shop's business type and
// sets a partner password (separate from the member password). The package itself is bought in the Member Portal
// (/api/member/business-packages); the partner panel shows its status (not purchased / waiting for admin / active)
// and opens the functionality only once admin approves it.
router.post('/api/partner/activate-merchant', authLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const affiliateId = String(req.body?.affiliateId || '').trim();
  const mobile = String(req.body?.mobile || '').trim();
  const email = String(req.body?.email || '').trim();
  const otp = String(req.body?.otp || '').trim();
  const password = String(req.body?.password || '');
  const confirmPassword = String(req.body?.confirmPassword || '');
  const businessTypeIn = String(req.body?.businessType || '').trim();

  if (!affiliateId) {
    return res.status(400).json({ status: 'false', message: 'Enter your Member Affiliate ID. Register as a member first if you do not have one.' });
  }
  if (!otp || !password) {
    return res.status(400).json({ status: 'false', message: 'OTP and Password are required' });
  }
  const type = (await signupBusinessTypes()).find((t) => t.name.toLowerCase() === businessTypeIn.toLowerCase());
  if (!type) {
    return res.status(400).json({ status: 'false', message: 'Select your business type' });
  }
  if (password.length < 4) {
    return res.status(400).json({ status: 'false', message: 'Password must be at least 4 characters' });
  }
  if (confirmPassword && password !== confirmPassword) {
    return res.status(400).json({ status: 'false', message: 'Password and Confirm Password do not match' });
  }

  const m = await findAffiliateMember(affiliateId);
  if (!m) {
    return res.status(400).json({
      status: 'false',
      message: 'Member account not found. Only verified Members can create a Partner login.',
    });
  }

  const registeredShop = await registeredShopOfType(m, type.name);
  if (registeredShop) return shopAlreadyRegistered(res, m, registeredShop);

  const loginId = memberLoginId(m);
  if (!verifyActivationOtp(loginId, otp)) {
    return res.status(400).json({ status: 'false', message: 'Invalid or expired OTP' });
  }
  // Checked after the OTP (only the owner learns this) and before it is used up, so they can retry with another password.
  const usedFor = await passwordUsedFor(m, password);
  if (usedFor) {
    return res.status(400).json({
      status: 'false',
      code: 'PASSWORD_ALREADY_USED',
      usedFor,
      message: passwordUsedMessage(usedFor),
    });
  }
  activationOtpStore.delete(loginId.toLowerCase());

  const encPw = Encryptword(password) || password;
  const mEmail = email || String(m.emailid || '').trim();
  const mPhone = mobile || String(m.mobile || '').trim();
  const mName = [m.fname, m.lname].filter(Boolean).join(' ').trim() || loginId;
  const mAddress = String(m.address || [m.cityname, m.statename].filter(Boolean).join(', ')).trim();
  const mPincode = String(m.pincode || '').trim();

  const account = await db.tx(DB, async (t) => {
    // The member's shop for this business type (one per type; each has its own password).
    const acct = await ensurePartnerAccount(m, t, type.name);
    await t.query(
      `UPDATE portal_login
       SET password = @pw, phone = @phone, emailid = @email,
           active = true, isactive = true, ismerchantpanelaccepted = 1
       WHERE plid = @plid`,
      { plid: acct.plid, pw: encPw, phone: mPhone, email: mEmail }
    );
    await t.query(
      `UPDATE portal_master
       SET isverified = 1, active = true,
           mobileno = COALESCE(NULLIF(@phone, ''), mobileno),
           comemailid = COALESCE(NULLIF(@email, ''), comemailid)
       WHERE pmid = @pmid`,
      { pmid: acct.pmid, phone: mPhone, email: mEmail }
    );
    return acct;
  });

  const session = await createSession({
    userType: 'merchant',
    subjectId: account.plid,
    subjectKey: loginId,
    payload: {
      plid: account.plid,
      pmid: account.pmid,
      memberRegno: Number(m.regno),
      userName: loginId,
      companyName: mName,
      role: 'owner',
      isStaff: false,
      userType: 'merchant',
    },
  });
  const subState = await getPartnerSubscriptionState(account.pmid);

  res.json({
    status: 'true',
    message: `${type.name} shop registered! Sign in with your Affiliate ID and this partner password.`,
    businessType: type.name,
    token: session.token,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresIn,
    partner: {
      plid: account.plid,
      pmid: account.pmid,
      loginId,
      email: mEmail,
      phone: mPhone,
      ownerName: mName,
      companyName: mName,
      address: mAddress,
      pincode: mPincode,
      areaName: String(m.cityname || ''),
      role: 'owner',
      isVerified: 1,
      canAddProducts: subState.canAddProducts,
    },
    subscription: subState,
  });
}));

/**
 * Business types whose package is active for the member, and the member's activated shops with `packageActive` (that shop's
 * type has an active package), those first: a shop with no package (e.g. a Seller shop of a member who only bought Bulk
 * Marketers) is opened last and is not the default. `needsActivation`: active package types with no activated shop yet.
 */
async function memberShopsWithPackages(member) {
  const { memberRequests } = require('../lib/businessPackages');
  const [all, requests] = await Promise.all([memberShops(member), memberRequests(Number(member.regno)).catch(() => [])]);
  const activeTypes = new Set(requests.filter((r) => r.status === 'approved' && r.active).map((r) => String(r.businessType || '').trim().toLowerCase()));
  const shops = all.filter((shop) => shop.activated && shop.active !== false)
    .map((shop) => ({ ...shop, packageActive: activeTypes.has(String(shop.businessType || '').trim().toLowerCase()) }))
    .sort((a, b) => Number(b.packageActive) - Number(a.packageActive));
  const have = new Set(shops.map((x) => String(x.businessType || '').trim().toLowerCase()));
  const needsActivation = [...activeTypes].filter((t) => t && !have.has(t));
  const displayType = (low) => requests.find((r) => String(r.businessType || '').trim().toLowerCase() === low)?.businessType || low;
  return { shops, needsActivation: needsActivation.map(displayType) };
}

const memberPartnerAccountStatus = asyncHandler(async (req, res) => {
  const regno = Number(req.user?.plid || 0);
  const member = await db.queryOne(
    'affiliate',
    'SELECT regno, loginid, username FROM dbo.member_master WHERE regno = @r LIMIT 1',
    { r: regno }
  );
  if (!member) return res.json({ status: 'true', activated: false, shops: [] });
  const loginId = memberLoginId(member);
  const { shops: ranked, needsActivation } = await memberShopsWithPackages(member);
  const shops = ranked.map((shop) => ({
      plid: shop.plid,
      pmid: shop.pmid,
      loginId: shop.loginId,
      companyName: shop.companyName || '',
      businessType: shop.businessType || 'Partner Shop',
      packageActive: shop.packageActive,
    }));
  const firstShop = shops[0];
  res.json({
    status: 'true',
    activated: shops.length > 0,
    loginId,
    pmid: Number(firstShop?.pmid || 0),
    companyName: firstShop?.companyName || '',
    businessType: firstShop?.businessType || 'Seller',
    shops,
    needsActivation,
  });
});

router.get('/api/member/partner-account-status', auth, requireType('member'), memberPartnerAccountStatus);
router.post('/api/member/partner-account-status', auth, requireType('member'), memberPartnerAccountStatus);

router.post('/api/member/change-partner-password', auth, requireType('member'), asyncHandler(async (req, res) => {
  const regno = Number(req.user?.plid || 0);
  const { currentPassword, newPassword, confirmPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ status: 'false', message: 'New password must be at least 6 characters' });
  }
  if (confirmPassword !== undefined && newPassword !== confirmPassword) {
    return res.status(400).json({ status: 'false', message: 'New password and Confirm password do not match' });
  }

  const m = await db.queryOne('affiliate', 'SELECT regno, loginid, username, mobile, emailid FROM dbo.member_master WHERE regno = @r LIMIT 1', { r: regno });
  if (!m) return res.status(404).json({ status: 'false', message: 'Member not found' });
  const loginId = String(m.loginid || m.username || `CO${m.regno}`).trim();

  const pl = await db.queryOne(
    DB,
    `SELECT pl.plid, pl.pmid, pl.password, pm.isverified
     FROM portal_login pl
     LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     WHERE lower(pl.loginid) = lower(@login)
        OR (@email <> '' AND lower(pl.emailid) = lower(@email))
        OR (@phone <> '' AND pl.phone = @phone)
     LIMIT 1`,
    { login: loginId, email: String(m.emailid || '').trim(), phone: String(m.mobile || '').trim() }
  );
  if (!pl || Number(pl.isverified || 0) !== 1) {
    return res.status(400).json({ status: 'false', message: 'Please activate your Partner Business Account first.' });
  }

  if (currentPassword) {
    const encOld = Encryptword(currentPassword);
    const matches = pl.password === currentPassword || (encOld && pl.password === encOld);
    if (!matches) {
      return res.status(400).json({ status: 'false', message: 'Current partner password is incorrect' });
    }
  }

  const usedFor = await passwordUsedFor(m, newPassword, pl.plid);
  if (usedFor) {
    return res.status(400).json({ status: 'false', code: 'PASSWORD_ALREADY_USED', usedFor, message: passwordUsedMessage(usedFor) });
  }

  const encNew = Encryptword(newPassword) || newPassword;
  await db.exec(DB, 'UPDATE portal_login SET password = @pw WHERE plid = @plid', { pw: encNew, plid: pl.plid });
  res.json({ status: 'true', message: 'Partner account password updated successfully.' });
}));


async function issuePartnerSessionResponse(user, identifier, extra = {}) {
  const session = await createSession({
    userType: 'merchant',
    subjectId: Number(user.plid),
    subjectKey: user.loginid || user.emailid || identifier,
    payload: {
      plid: Number(user.plid),
      pmid: Number(user.pmid || 0),
      memberRegno: Number(user.memberRegno || 0),
      userName: user.loginid || user.emailid,
      companyName: user.companyname || '',
      role: 'owner',
      isStaff: false,
      userType: 'merchant',
    },
  });

  const subState = await getPartnerSubscriptionState(Number(user.pmid || 0));

  return {
    status: 'true',
    loginMode: 'partner',
    token: session.token,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresIn,
    partner: {
      plid: Number(user.plid),
      pmid: Number(user.pmid || 0),
      loginId: user.loginid,
      email: user.emailid,
      phone: user.phone,
      ownerName: [user.fname, user.lname].filter(Boolean).join(' '),
      companyName: user.companyname || '',
      address: user.address || '',
      pincode: user.pincode || '',
      areaName: user.areaname || '',
      role: user.role || 'owner',
      isVerified: Number(user.isverified || 0),
      canAddProducts: subState.canAddProducts,
    },
    subscription: subState,
    ...extra,
  };
}

function issueMemberSessionResponse(member) {
  const regno = Number(member.regno);
  const loginId = memberLoginId(member);
  const name = [member.fname, member.lname].filter(Boolean).join(' ').trim() || loginId;
  return {
    status: 'true',
    token: signToken({
      userType: 'member',
      plid: regno,
      pmid: 0,
      smdid: 0,
      loginid: loginId,
      username: member.username || loginId,
      name,
      cid: 96,
      mobile: member.mobile || '',
      emailid: member.emailid || '',
    }),
    member: {
      Plid: regno,
      Pmid: 0,
      LoginID: loginId,
      UserName: member.username || loginId,
      Name: name,
      MOBILE: member.mobile || '',
      EMAILID: member.emailid || '',
    },
    menu: [],
  };
}

router.post('/api/member/open-partner', auth, requireType('member'), asyncHandler(async (req, res) => {
  const regno = Number(req.user?.plid || 0);
  const member = await findMemberByRegno(regno);
  if (!member) return res.status(404).json({ status: 'false', message: 'Member account not found.' });

  const { shops } = await memberShopsWithPackages(member);
  if (!shops.length) {
    return res.status(403).json({ status: 'false', message: 'No activated Partner account is linked to this member.' });
  }

  if (req.body?.pmid !== undefined && (!Number.isInteger(Number(req.body.pmid)) || Number(req.body.pmid) <= 0)) {
    return res.status(400).json({ status: 'false', message: 'A valid Partner account is required.' });
  }
  const requestedPmid = Number(req.body?.pmid || 0);
  if (!requestedPmid && shops.length > 1) {
    return res.json({
      status: 'true',
      requiresShopSelection: true,
      availableShops: shops.map((shop) => ({
        plid: shop.plid,
        pmid: shop.pmid,
        loginId: shop.loginId,
        companyName: shop.companyName || '',
        businessType: shop.businessType || 'Partner Shop',
      })),
    });
  }

  const shop = requestedPmid ? shops.find((item) => Number(item.pmid) === requestedPmid) : shops[0];
  if (!shop) return res.status(403).json({ status: 'false', message: 'That Partner account is not activated for this member.' });
  const user = await db.queryOne(
    DB,
    `SELECT pl.plid, pl.pmid, pl.loginid, pl.emailid, pl.phone, pl.fname, pl.lname, pl.active,
            pm.companyname, pm.isverified, pm.address, pm.pincode, pm.areaname,
            'owner'::text AS role
     FROM portal_login pl
     JOIN portal_master pm ON pm.pmid = pl.pmid
     WHERE pl.plid = @plid AND pl.pmid = @pmid
       AND COALESCE(pl.active, true) = true AND pm.isverified = 1
     LIMIT 1`,
    { plid: shop.plid, pmid: shop.pmid }
  );
  if (!user) return res.status(403).json({ status: 'false', message: 'This Partner account is no longer active.' });
  user.memberRegno = regno;
  res.json(await issuePartnerSessionResponse(user, user.loginid));
}));

router.post('/api/partner/login', authLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { email, loginId, password } = req.body || {};
  const identifier = String(email || loginId || '').trim();
  if (!identifier || !password) {
    return res.status(400).json({ status: 'false', message: 'Email/Login ID and password are required' });
  }

  const businessType = String(req.body?.businessType || '').trim();
  const userSql = (where) => `SELECT pl.plid, pl.pmid, pl.loginid, pl.password, pl.emailid, pl.phone, pl.fname, pl.lname, pl.active,
            pm.companyname, pm.isverified, pm.address, pm.pincode, pm.areaname, 'owner'::text AS role,
            COALESCE(tt.name, b.business_type) AS business_type
     FROM portal_login pl
     LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
     LEFT JOIN dbo.commerza_package_types tt ON tt.id = b.business_type_id
     WHERE ${where}`;

  const member = await findAffiliateMember(identifier);
  const candidatesByPlid = new Map();

  // Gather all partner accounts linked to this member or matching identifier directly.
  if (member) {
    const shops = await memberShops(member);
    if (shops.length > 0) {
      const plids = shops.map((s) => Number(s.plid)).filter((n) => n > 0);
      if (plids.length > 0) {
        const rows = await db.query(DB, `${userSql('pl.plid = ANY(@plids::bigint[])')} ORDER BY pl.plid ASC`, { plids });
        for (const r of rows) candidatesByPlid.set(Number(r.plid), { ...r, memberRegno: Number(member.regno) });
      }
    }
  }
  const directRows = await db.query(
    DB,
    `${userSql('lower(pl.loginid) = lower(@id) OR lower(pl.emailid) = lower(@id) OR pl.phone = @id')} ORDER BY pl.plid ASC`,
    { id: identifier }
  );
  for (const r of directRows) {
    if (!candidatesByPlid.has(Number(r.plid))) {
      candidatesByPlid.set(Number(r.plid), { ...r, memberRegno: Number(member?.regno || 0) });
    }
  }

  const candidates = Array.from(candidatesByPlid.values());
  const activated = candidates.filter((u) => Number(u.isverified || 0) === 1 && u.active !== false);
  const enc = Encryptword(password);
  const matchesPw = (u) => u.password === password || (enc && u.password === enc);

  let matchingShops = activated.filter(matchesPw);
  if (businessType && matchingShops.length > 1) {
    const exactType = matchingShops.filter((u) => String(u.business_type || '').toLowerCase() === businessType.toLowerCase());
    if (exactType.length > 0) matchingShops = exactType;
  }

  if (matchingShops.length > 0) {
    // Check whether each matched shop has an active approved package (Free vs Package-Purchased member).
    const enriched = await Promise.all(
      matchingShops.map(async (u) => {
        const sub = await getPartnerSubscriptionState(Number(u.pmid)).catch(() => null);
        return {
          ...u,
          hasActivePackage: Boolean(sub?.activeSubscription),
          packageName: sub?.activeSubscription?.package_name || '',
          canAddProducts: Boolean(sub?.canAddProducts),
        };
      })
    );
    const packagedShops = enriched.filter((u) => u.hasActivePackage);
    const isFreeMember = packagedShops.length === 0;
    const chosen = (packagedShops.length > 0 ? packagedShops[0] : enriched[0]);
    const accountState = member ? await memberAccountLoginState(member) : null;
    // Free members or members with only 1 active packaged shop enter directly without "Login as who".
    const shopsForPicker = packagedShops.length > 1 ? packagedShops : [];
    const availableShops = (shopsForPicker.length > 0 ? shopsForPicker : [chosen]).map((u) => ({
      plid: Number(u.plid),
      pmid: Number(u.pmid),
      loginId: u.loginid,
      companyName: u.companyname || '',
      businessType: u.business_type || 'Partner Shop',
      hasActivePackage: Boolean(u.hasActivePackage),
      packageName: u.packageName || '',
      canAddProducts: Boolean(u.canAddProducts),
    }));
    const payload = await issuePartnerSessionResponse(chosen, identifier, {
      accountState,
      isFreeMember,
      availableShops,
      requiresShopSelection: shopsForPicker.length > 1,
    });
    return res.json(payload);
  }

  // Fallback: if no activated partner shop matched, verify Member password so users with
  // pending/approved packages, expired plans, or no plan yet can still sign in and see next steps.
  if (member) {
    let memberLogin = null;
    try {
      const encMemberPw = UtilityClass.Encryptword(password);
      memberLogin = await DAL_RegistrationOrLogin.Login_Check(memberLoginId(member), encMemberPw, req.ip || '');
    } catch {
      memberLogin = null;
    }
    if (memberLogin) {
      const accountState = await memberAccountLoginState(member);
      const memberToken = signToken({
        userType: 'member',
        plid: Number(memberLogin.Plid || member.regno),
        pmid: Number(memberLogin.Pmid || 0),
        smdid: Number(memberLogin.Smdid || 0),
        loginid: memberLogin.LoginID || memberLoginId(member),
        username: memberLogin.UserName || member.username || memberLoginId(member),
        name: memberLogin.Name || [member.fname, member.lname].filter(Boolean).join(' '),
        cid: Number(memberLogin.Cid || 96),
        mobile: memberLogin.MOBILE || member.mobile || '',
        emailid: memberLogin.EMAILID || member.emailid || '',
      });
      return res.json({
        status: 'true',
        loginMode: 'member_fallback',
        memberToken,
        accountState,
      });
    }
  }

  if (candidates.length > 0 && activated.length === 0) {
    return res.status(401).json({
      status: 'false',
      message: 'Invalid password. If you have not set a shop password yet, try your Member password or use Activate Shop.',
    });
  }
  return res.status(401).json({ status: 'false', message: 'Invalid credentials' });
}));

router.get('/api/partner/my-shops', ...guard, asyncHandler(async (req, res) => {
  const regno = await memberRegnoForPartner(req.user.pmid, req.user.memberRegno);
  if (!regno) {
    return res.json({ status: 'true', affiliateId: req.user.userName || '', currentPmid: Number(req.user.pmid), shops: [] });
  }
  const member = await findMemberByRegno(regno);
  if (!member) {
    return res.json({ status: 'true', affiliateId: '', currentPmid: Number(req.user.pmid), shops: [] });
  }
  const shops = (await memberShops(member)).filter((s) => s.activated && s.active !== false);
  const enriched = await Promise.all(
    shops.map(async (s) => {
      const sub = await getPartnerSubscriptionState(Number(s.pmid)).catch(() => null);
      return {
        plid: s.plid,
        pmid: s.pmid,
        loginId: s.loginId,
        companyName: s.companyName,
        businessType: s.businessType || 'Partner Shop',
        hasActivePackage: Boolean(sub?.activeSubscription),
        packageName: sub?.activeSubscription?.package_name || '',
      };
    })
  );
  const packaged = enriched.filter((s) => s.hasActivePackage);
  res.json({
    status: 'true',
    affiliateId: memberLoginId(member),
    currentPmid: Number(req.user.pmid),
    shops: packaged.length > 0 ? packaged : enriched,
  });
}));

router.post('/api/partner/switch-shop', ...guard, asyncHandler(async (req, res) => {
  const targetPmid = Number(req.body?.pmid || 0);
  if (!targetPmid) return res.status(400).json({ status: 'false', message: 'Target shop is required' });
  const regno = await memberRegnoForPartner(req.user.pmid, req.user.memberRegno);
  if (!regno) return res.status(403).json({ status: 'false', message: 'No member linked to switch shops' });
  const member = await findMemberByRegno(regno);
  if (!member) return res.status(404).json({ status: 'false', message: 'Member not found' });
  const shops = await memberShops(member);
  const target = shops.find((s) => Number(s.pmid) === targetPmid && s.activated && s.active !== false);
  if (!target) return res.status(404).json({ status: 'false', message: 'Shop not found or not activated' });

  const user = await db.queryOne(
    DB,
    `SELECT pl.plid, pl.pmid, pl.loginid, pl.password, pl.emailid, pl.phone, pl.fname, pl.lname, pl.active,
            pm.companyname, pm.isverified, pm.address, pm.pincode, pm.areaname, 'owner'::text AS role
     FROM portal_login pl
     LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     WHERE pl.plid = @plid LIMIT 1`,
    { plid: target.plid }
  );
  if (!user) return res.status(404).json({ status: 'false', message: 'Shop login not found' });
  user.memberRegno = regno;
  res.json(await issuePartnerSessionResponse(user, user.loginid));
}));

router.post('/api/partner/open-member', auth, requireType('merchant'), asyncHandler(async (req, res) => {
  const plid = Number(req.user?.plid || 0);
  const pmid = Number(req.user?.pmid || 0);
  if (!plid || !pmid || req.user?.isStaff || (req.user?.role && req.user.role !== 'owner')) {
    return res.status(403).json({ status: 'false', message: 'Only the activated Partner account owner can switch to Member.' });
  }

  const partnerAccount = await db.queryOne(
    DB,
    `SELECT pl.plid
     FROM portal_login pl
     JOIN portal_master pm ON pm.pmid = pl.pmid
     WHERE pl.plid = @plid AND pl.pmid = @pmid
       AND COALESCE(pl.active, true) = true AND pm.isverified = 1
     LIMIT 1`,
    { plid, pmid }
  );
  if (!partnerAccount) {
    return res.status(403).json({ status: 'false', message: 'This Partner account is not active.' });
  }

  const regno = await memberRegnoForPartner(pmid, Number(req.user?.memberRegno || 0));
  const member = regno ? await findMemberByRegno(regno) : null;
  if (!member) return res.status(404).json({ status: 'false', message: 'The linked Member account was not found.' });

  const hasActiveLink = (await memberShops(member)).some(
    (shop) => Number(shop.pmid) === pmid && shop.activated && shop.active !== false
  );
  if (!hasActiveLink) {
    return res.status(403).json({ status: 'false', message: 'No active Partner account is linked to this Member.' });
  }

  res.json(issueMemberSessionResponse(member));
}));

router.post('/api/partner/refresh', refreshLimiter, asyncHandler(async (req, res) => {
  const rawToken = (req.body && (req.body.refreshToken || req.body.RefreshToken)) || '';
  const result = await rotateSession(rawToken, 'merchant', async (t, row) => {
    const p = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : (row.payload_json || {});
    const plid = Number(p.plid || row.subject_id || 0);
    if (!plid) return 'Invalid partner session.';
    if (p.isStaff || (p.role && p.role !== 'owner')) {
      return 'Staff login is disabled. Please sign in with the member account.';
    }
    const owner = await t.queryOne('SELECT active FROM portal_login WHERE plid = @plid LIMIT 1', { plid });
    if (owner && owner.active === false) return 'Account is inactive';
    return null;
  });
  if (result.error) {
    return res.status(401).json({ status: 'false', message: result.error, code: 'REFRESH_INVALID' });
  }
  res.json({
    status: 'true',
    token: result.token,
    refreshToken: result.refreshToken,
    expiresIn: result.expiresIn,
  });
}));

router.post('/api/partner/logout', ...guard, asyncHandler(async (req, res) => {
  await revokeSession(req.user?.sid);
  res.json({ status: 'true', message: 'Signed out' });
}));

// ---- Password recovery (partner owners) -----------------------------------------------------
router.post('/api/partner/forgot-password', authLimiter, asyncHandler(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const err = checkEmail(email, { required: true, max: 120 });
  if (err) return res.status(400).json({ status: 'false', message: err });
  try {
    await requestPasswordReset(email, req.ip);
  } catch (e) {
    console.error('[password-reset] request failed:', e.message);
  }
  // Same answer whether or not the account exists, so the endpoint can't be used to discover partner emails.
  res.json({ status: 'true', message: 'If an account exists for this email, a reset link has been sent.' });
}));

router.post('/api/partner/reset-password', authLimiter, asyncHandler(async (req, res) => {
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  if (!token || token.length > 200) {
    return res.status(400).json({ status: 'false', message: 'This reset link is invalid or has expired.' });
  }
  const pwErr = checkStrongPassword(password, { required: true, requireSpecial: true });
  if (pwErr) return res.status(400).json({ status: 'false', message: pwErr });
  const failure = await resetPasswordWithToken(token, password);
  if (failure) return res.status(400).json({ status: 'false', message: failure });
  res.json({ status: 'true', message: 'Password updated. Please sign in with your new password.' });
}));

async function getWalletBalances(pmid) {
  await ensureCommerzaSchema();
  const [topupIn, topupOut, incIn, incOut, pendingW] = await Promise.all([
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE pmid = @pmid AND wallet_type = 'topup' AND tx_type = 'credit'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE pmid = @pmid AND wallet_type = 'topup' AND tx_type = 'debit'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE pmid = @pmid AND COALESCE(wallet_type, 'income') = 'income' AND tx_type = 'credit'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE pmid = @pmid AND COALESCE(wallet_type, 'income') = 'income' AND tx_type = 'debit'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM commerza_partner_withdrawals WHERE pmid = @pmid AND status = 'pending'", { pmid }),
  ]);
  const topupBalance = Math.max(0, Number((Number(topupIn || 0) - Number(topupOut || 0)).toFixed(2)));
  const totalEarned = Number(incIn || 0);
  const totalWithdrawn = Number(incOut || 0);
  const pendingWithdrawal = Number(pendingW || 0);
  const walletBalance = Math.max(0, Number((totalEarned - totalWithdrawn - pendingWithdrawal).toFixed(2)));
  return { topupBalance, walletBalance, totalEarned, totalWithdrawn, pendingWithdrawal };
}

// ---- Packages & Subscription Purchase ------------------------------------------------------
router.get('/api/partner/packages', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { packageType, isPrime } = await partnerPackageScope(pmid);
  // Prime Seller packages are paid through admin approval (not the wallet), so they are listed to view only.
  const primeApplication = await getPartnerPrimeApplication(pmid);
  const showPrime = isPrime || Boolean(primeApplication);
  const primePackages = showPrime
    ? await db.query(
      DB,
      `SELECT p.id, p.code, p.name, p.description, p.price, p.offer_price, p.offer_ends_at, p.duration_days, p.bonus_days, p.features_json,
              ${packageOfferProjection('p')}
       FROM dbo.commerza_prime_packages p WHERE p.is_active = true ORDER BY p.sort_order, p.id`
    )
    : [];
  const [packages, subState, balances] = await Promise.all([
    showPrime ? [] : db.query(DB, `SELECT p.*, ${packageOfferProjection('p')}
                  FROM commerza_packages p
                  WHERE p.is_active = true AND (@type::text IS NULL OR lower(p.package_type) = lower(@type))
                  ORDER BY p.sort_order ASC, p.id ASC`, { type: packageType }),
    getPartnerSubscriptionState(pmid),
    getWalletBalances(pmid),
  ]);
  const currentPlanPrice = subState.activeSubscription
    ? Number(subState.activeSubscription.amount_expected || subState.activeSubscription.amount_paid || 0)
    : 0;

  const enriched = packages.map((pkg) => {
    const price = Number(pkg.current_price || 0);
    const regularPrice = Number(pkg.price || 0);
    const isCurrent = subState.activeSubscription?.package_id === pkg.id;
    const isUpgrade = Boolean(subState.activeSubscription) && !isCurrent && price > currentPlanPrice;
    const payableAmount = subState.activeSubscription
      ? Math.max(0, Number((price - currentPlanPrice).toFixed(2)))
      : price;
    return { ...pkg, price, regular_price: regularPrice, isCurrent, isUpgrade, currentPlanPrice, payableAmount };
  });

  res.json({
    status: 'true',
    packages: enriched,
    packageType,
    isPrimeSeller: showPrime,
    primePackages,
    primeApplication,
    topupBalance: balances.topupBalance, currentPlanPrice
  });
}));

router.post('/api/partner/packages/purchase-from-wallet', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { packageId } = req.body || {};
  if (!packageId) {
    return res.status(400).json({ status: 'false', message: 'packageId is required' });
  }

  const pkg = await db.queryOne(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')}
     FROM commerza_packages p WHERE p.id = @id AND p.is_active = true`,
    { id: parseInt(packageId, 10) }
  );
  if (!pkg) return res.status(404).json({ status: 'false', message: 'Package not found' });
  const { packageType, isPrime } = await partnerPackageScope(pmid);
  if (isPrime || await getPartnerPrimeApplication(pmid)) {
    return res.status(400).json({ status: 'false', message: 'Prime Sellers use Prime Seller packages, which ZzOON activates when your payment is recorded.' });
  }
  if (packageType && String(pkg.package_type || '').toLowerCase() !== packageType.toLowerCase()) {
    return res.status(400).json({ status: 'false', message: `This package is for ${pkg.package_type} partners. Choose a ${packageType} package.` });
  }

  const [subState, balances] = await Promise.all([
    getPartnerSubscriptionState(pmid),
    getWalletBalances(pmid),
  ]);

  if (subState.activeSubscription?.package_id === pkg.id) {
    return res.status(400).json({ status: 'false', message: 'You are already on this plan.' });
  }

  const currentPlanPrice = subState.activeSubscription
    ? Number(subState.activeSubscription.amount_expected || subState.activeSubscription.amount_paid || 0)
    : 0;
  const currentPlanListPrice = subState.activeSubscription
    ? Number(subState.activeSubscription.list_price || subState.activeSubscription.amount_expected || subState.activeSubscription.amount_paid || 0)
    : 0;
  const packagePrice = Number(pkg.current_price || 0);
  const isUpgrade = Boolean(subState.activeSubscription) && packagePrice > currentPlanPrice;
  const payable = subState.activeSubscription
    ? Math.max(0, Number((packagePrice - currentPlanPrice).toFixed(2)))
    : packagePrice;
  const commissionBaseAmount = isUpgrade
    ? Math.max(0, Number((Number(pkg.price || 0) - currentPlanListPrice).toFixed(2)))
    : Number(pkg.price || 0);

  if (balances.topupBalance < payable) {
    const shortfall = Number((payable - balances.topupBalance).toFixed(2));
    return res.status(400).json({
      status: 'false',
      code: 'INSUFFICIENT_WALLET',
      message: `Insufficient Top-Up Wallet balance. Need ₹${shortfall} more (Payable: ₹${payable}, Balance: ₹${balances.topupBalance}).`,
    });
  }

  if (subState.latestSubscription?.status === 'pending') {
    return res.status(409).json({
      status: 'false',
      message: `Your ${subState.latestSubscription.package_name} request is waiting for admin approval. You can buy another plan once it is approved or rejected.`,
    });
  }

  // The amount is taken from the Top-Up Wallet now and held. The request waits for admin approval: approval
  // activates the plan and pays the referral commission; rejection refunds the amount to the Top-Up Wallet
  // (PATCH /api/admin/subscriptions/:id/review).
  const outcome = await db.tx(DB, async (t) => {
    // One purchase at a time per partner, so two clicks cannot both pass the pending and balance checks.
    await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `partner_pkg_purchase_${pmid}` });
    const pending = await t.scalar(
      "SELECT 1 FROM commerza_partner_subscriptions WHERE pmid = @pmid AND status = 'pending' LIMIT 1",
      { pmid }
    );
    if (pending) return { error: 'You already have a package request waiting for admin approval.' };
    const balance = Number(await t.scalar(
      `SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(12,2)
       FROM commerza_partner_wallet_tx WHERE pmid = @pmid AND wallet_type = 'topup'`,
      { pmid }
    ));
    if (balance < payable) return { error: `Insufficient Top-Up Wallet balance (Payable: ₹${payable}, Balance: ₹${balance}).` };

    if (payable > 0) {
      await t.query(
        `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, status)
         VALUES (@pmid, 'topup', 'debit', 'package_purchase', @amt, @desc, 'completed')`,
        {
          pmid,
          amt: payable,
          desc: isUpgrade
            ? `Upgrade to ${pkg.name} (Plan ₹${packagePrice} - Previous ₹${currentPlanPrice}), awaiting approval`
            : `${pkg.name} purchase, awaiting approval`,
        }
      );
    }

    const row = await t.queryOne(
      `INSERT INTO commerza_partner_subscriptions (
         pmid, package_id, package_name, duration_days, bonus_days, effective_days,
         max_products, local_delivery_allowed, shiprocket_allowed, features_json,
         list_price, offer_price, offer_started_at, offer_ends_at,
         amount_expected, amount_paid, commission_base_amount,
         payment_method, transaction_ref, notes, status
       ) VALUES (
         @pmid, @pkgId, @pkgName, @days, @bonusDays, @effectiveDays,
         @maxProducts, @local, @sr, @features::jsonb,
         @listPrice, @offerPrice, @offerStartedAt, @offerEndsAt,
         @expected, @paid, @commissionBase,
         'topup_wallet', @ref, @notes, 'pending'
       ) RETURNING *`,
      {
        pmid,
        pkgId: pkg.id,
        pkgName: pkg.name,
        days: Number(pkg.duration_days || 365),
        bonusDays: Number(pkg.bonus_days || 0),
        effectiveDays: Number(pkg.duration_days || 365) + Number(pkg.bonus_days || 0),
        maxProducts: pkg.can_add_products === false ? 0 : Number(pkg.max_products || 25), // 0 = "Allow adding products" unticked
        local: Boolean(pkg.local_delivery_allowed),
        sr: Boolean(pkg.shiprocket_allowed),
        features: JSON.stringify(pkg.features_json || []),
        listPrice: Number(pkg.price),
        offerPrice: pkg.offer_active ? Number(pkg.offer_price) : null,
        offerStartedAt: pkg.offer_active ? pkg.offer_starts_at : null,
        offerEndsAt: pkg.offer_active ? pkg.offer_ends_at : null,
        expected: packagePrice,
        paid: payable,
        commissionBase: commissionBaseAmount,
        ref: `WALLET-${Date.now()}`,
        notes: isUpgrade ? `Upgrade from ₹${currentPlanPrice} plan via Top-Up Wallet` : 'Purchased via Top-Up Wallet',
      }
    );
    return { row };
  });
  if (outcome.error) return res.status(409).json({ status: 'false', message: outcome.error });
  const sub = outcome.row;

  const nextBalances = await getWalletBalances(pmid);
  res.status(201).json({
    status: 'true',
    message: `${isUpgrade ? 'Upgrade' : 'Purchase'} request for ${pkg.name} sent for admin approval. ₹${payable} is held from your Top-Up Wallet and refunded if the request is rejected. Remaining balance: ₹${nextBalances.topupBalance}`,
    subscription: sub,
    topupBalance: nextBalances.topupBalance,
  });
}));

router.get('/api/partner/subscription', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const [state, total, history] = await Promise.all([
    getPartnerSubscriptionState(pmid),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_partner_subscriptions WHERE pmid = @pmid', { pmid }),
    db.query(
      DB,
      `SELECT s.*, pkg.code AS package_code,
              COALESCE(s.max_products, pkg.max_products) AS max_products,
              COALESCE(s.features_json, pkg.features_json) AS features_json,
              COALESCE(s.local_delivery_allowed, pkg.local_delivery_allowed) AS local_delivery_allowed,
              COALESCE(s.shiprocket_allowed, pkg.shiprocket_allowed) AS shiprocket_allowed
       FROM commerza_partner_subscriptions s
       LEFT JOIN commerza_packages pkg ON pkg.id = s.package_id
       WHERE s.pmid = @pmid
       ORDER BY s.id DESC
       LIMIT @limit OFFSET @offset`,
      { pmid, limit, offset }
    ),
  ]);
  res.json({ status: 'true', ...state, history, historyPagination: buildPagination(page, limit, total) });
}));

router.get('/api/partner/stats', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const [subState, prodStats, orderStats, shopDetails, delivery, couponCount, userCount, latestOrders, salesTrend, statusBreak, deliveryBreak] = await Promise.all([
    getPartnerSubscriptionState(pmid),
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 1)::int AS approved,
              COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 0)::int AS pending,
              COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 2)::int AS rejected
       FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       WHERE mp.companyid = @pmid`,
      { pmid }
    ),
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE fulfillment_status IN ('pending','accepted','preparing','ready_for_pickup','out_for_delivery','shipped'))::int AS active,
              COUNT(*) FILTER (WHERE fulfillment_status = 'delivered')::int AS delivered,
              COALESCE(SUM(total_amount), 0)::numeric(12,2) AS revenue
       FROM commerza_orders WHERE pmid = @pmid`,
      { pmid }
    ),
    db.queryOne(DB, 'SELECT is_profile_completed, latitude, longitude FROM commerza_shop_details WHERE pmid = @pmid', { pmid }),
    db.queryOne(DB, 'SELECT local_delivery_enabled, shiprocket_enabled FROM commerza_shop_delivery_settings WHERE pmid = @pmid', { pmid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_coupons WHERE pmid = @pmid AND is_active = true', { pmid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_partner_staff WHERE pmid = @pmid AND is_active = true', { pmid }),
    db.query(
      DB,
      `SELECT id, order_number, customer_name, total_amount, delivery_method, fulfillment_status, created_at
       FROM commerza_orders WHERE pmid = @pmid ORDER BY id DESC LIMIT 6`,
      { pmid }
    ),
    db.query(
      DB,
      `SELECT to_char(d::date, 'Mon DD') AS label,
              COALESCE(COUNT(o.id), 0)::int AS orders,
              COALESCE(SUM(o.total_amount), 0)::numeric(12,2) AS revenue
       FROM generate_series(CURRENT_DATE - interval '6 days', CURRENT_DATE, interval '1 day') AS d
       LEFT JOIN commerza_orders o ON o.pmid = @pmid AND o.created_at::date = d::date
       GROUP BY d::date
       ORDER BY d::date ASC`,
      { pmid }
    ),
    db.query(
      DB,
      `SELECT fulfillment_status AS label, COUNT(*)::int AS value
       FROM commerza_orders WHERE pmid = @pmid GROUP BY fulfillment_status`,
      { pmid }
    ),
    db.query(
      DB,
      `SELECT delivery_method AS label, COUNT(*)::int AS value
       FROM commerza_orders WHERE pmid = @pmid GROUP BY delivery_method`,
      { pmid }
    ),
  ]);

  res.json({
    status: 'true',
    stats: {
      subscription: subState,
      products: prodStats || { total: 0, approved: 0, pending: 0, rejected: 0 },
      orders: orderStats || { total: 0, active: 0, delivered: 0, revenue: 0 },
      activeCoupons: Number(couponCount || 0),
      teamUsers: Number(userCount || 0),
      profileCompleted: Boolean(shopDetails?.is_profile_completed),
      hasMapLocation: Boolean(shopDetails?.latitude && shopDetails?.longitude),
      localDeliveryEnabled: Boolean(delivery?.local_delivery_enabled),
      shiprocketEnabled: Boolean(delivery?.shiprocket_enabled),
      latestOrders: latestOrders || [],
      salesTrend: salesTrend || [],
      orderStatusBreakdown: statusBreak || [],
      deliveryBreakdown: deliveryBreak || [],
    },
  });
}));

router.post('/api/partner/packages/purchase', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { packageId, paymentMethod = 'upi', amountPaid, transactionRef = '', paymentProofUrl = '', notes = '' } = req.body || {};

  if (!packageId || !String(transactionRef).trim()) {
    return res.status(400).json({ status: 'false', message: 'packageId and transactionRef (UTR / Payment Reference) are required' });
  }

  const pkg = await db.queryOne(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')}
     FROM commerza_packages p WHERE p.id = @id AND p.is_active = true`,
    { id: parseInt(packageId, 10) }
  );
  if (!pkg) return res.status(404).json({ status: 'false', message: 'Package not found' });

  const pending = await db.queryOne(
    DB,
    "SELECT id FROM commerza_partner_subscriptions WHERE pmid = @pmid AND status = 'pending' LIMIT 1",
    { pmid }
  );
  if (pending) {
    return res.status(409).json({
      status: 'false',
      message: 'You already have a pending package payment awaiting admin verification.',
    });
  }

  const currentPrice = Number(pkg.current_price || 0);
  const paid = amountPaid !== undefined ? Number(amountPaid) : currentPrice;
  const sub = await db.queryOne(
    DB,
    `INSERT INTO commerza_partner_subscriptions (
       pmid, package_id, package_name, duration_days, bonus_days, effective_days,
       max_products, local_delivery_allowed, shiprocket_allowed, features_json,
       list_price, offer_price, offer_started_at, offer_ends_at,
       amount_expected, amount_paid, payment_method, transaction_ref, payment_proof_url, notes, status
     ) VALUES (
       @pmid, @pkgId, @pkgName, @days, @bonusDays, @effectiveDays,
       @maxProducts, @local, @sr, @features::jsonb,
       @listPrice, @offerPrice, @offerStartedAt, @offerEndsAt, @expected, @paid,
       @method, @ref, @proof, @notes, 'pending'
     ) RETURNING *`,
    {
      pmid,
      pkgId: pkg.id,
      pkgName: pkg.name,
      days: Number(pkg.duration_days || 365),
      bonusDays: Number(pkg.bonus_days || 0),
      effectiveDays: Number(pkg.duration_days || 365) + Number(pkg.bonus_days || 0),
      maxProducts: pkg.can_add_products === false ? 0 : Number(pkg.max_products || 25), // 0 = "Allow adding products" unticked
      local: Boolean(pkg.local_delivery_allowed),
      sr: Boolean(pkg.shiprocket_allowed),
      features: JSON.stringify(pkg.features_json || []),
      listPrice: Number(pkg.price),
      offerPrice: pkg.offer_active ? Number(pkg.offer_price) : null,
      offerStartedAt: pkg.offer_active ? pkg.offer_starts_at : null,
      offerEndsAt: pkg.offer_active ? pkg.offer_ends_at : null,
      expected: currentPrice,
      paid,
      method: String(paymentMethod),
      ref: String(transactionRef).trim(),
      proof: String(paymentProofUrl || ''),
      notes: String(notes || ''),
    }
  );

  res.status(201).json({
    status: 'true',
    message: 'Package purchase submitted. Waiting for admin amount verification & approval.',
    subscription: sub,
  });
}));

// ---- Profile & Delivery Settings -----------------------------------------------------------
router.get('/api/partner/profile', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const shop = await db.queryOne(
    DB,
    `SELECT pm.*, ds.local_delivery_enabled, ds.local_pincodes, ds.local_radius_km, ds.local_fee,
            ds.local_eta_text, ds.local_rider_type, ds.shiprocket_enabled, ds.shiprocket_pickup_location,
            ds.default_weight_kg, ds.default_length_cm, ds.default_breadth_cm, ds.default_height_cm, ds.delivery_verified,
            sd.shop_category, sd.gst_number, sd.pan_number, sd.fssai_or_license,
            sd.bank_account_name, sd.bank_account_number, sd.bank_ifsc, sd.upi_id,
            sd.opening_time, sd.closing_time, sd.working_days, sd.city, sd.state,
            sd.landmark, sd.latitude, sd.longitude, sd.map_address,
            sd.shop_logo_url, sd.shop_banner_url, sd.is_profile_completed
     FROM portal_master pm
     LEFT JOIN commerza_shop_delivery_settings ds ON ds.pmid = pm.pmid
     LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
     WHERE pm.pmid = @pmid`,
    { pmid }
  );
  if (!shop) return res.status(404).json({ status: 'false', message: 'Shop not found' });
  res.json({ status: 'true', shop });
}));

router.put('/api/partner/profile', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};

  const validationErr = firstError([
    checkText(b.companyName, 'Company name', { required: false, min: 2, max: 120 }),
    checkPhone(b.mobileno, { required: false }),
    checkEmail(b.comemailid, { required: false, max: 120 }),
    checkPincode(b.pincode, { required: false }),
    checkOptionalRegex(b.gst_number, 'GSTIN', /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/, '15 chars e.g. 22AAAAA0000A1Z5'),
    checkOptionalRegex(b.pan_number, 'PAN', /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/, '10 chars e.g. ABCDE1234F'),
    checkOptionalRegex(b.bank_ifsc, 'IFSC', /^[A-Z]{4}0[A-Z0-9]{6}$/, '11 chars e.g. HDFC0001234'),
    checkNumber(b.latitude, 'Latitude', { required: false, min: -90, max: 90 }),
    checkNumber(b.longitude, 'Longitude', { required: false, min: -180, max: 180 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }
  // Merchant classification, store type and social media links (only sent for packages that can add products).
  const shopLinks = require('../lib/shopLinks').readShopLinks(b);
  if (shopLinks.error) return res.status(400).json({ status: 'false', message: shopLinks.error });
  const linkColumns = Object.keys(shopLinks.values);

  await db.tx(DB, async (t) => {
    if (linkColumns.length) {
      await t.query(`UPDATE portal_master SET ${linkColumns.map((c) => `${c} = @${c}`).join(', ')} WHERE pmid = @pmid`, { pmid, ...shopLinks.values });
    }
    await t.query(
      `UPDATE portal_master
       SET companyname = COALESCE(@companyName, companyname),
           mobileno = COALESCE(@mobileno, mobileno),
           address = COALESCE(@address, address),
           pincode = COALESCE(@pincode, pincode),
           areaname = COALESCE(@areaName, areaname),
           companydesc = COALESCE(@companyDesc, companydesc),
           comemailid = COALESCE(@comemailid, comemailid),
           lankmark = COALESCE(@landmark, lankmark),
           companyimage = COALESCE(@logo, companyimage),
           companyprofileimage = COALESCE(@banner, companyprofileimage)
       WHERE pmid = @pmid`,
      {
        pmid,
        companyName: b.companyName ?? null,
        mobileno: b.mobileno ?? null,
        address: b.address ?? null,
        pincode: b.pincode ?? null,
        areaName: b.areaName ?? null,
        companyDesc: b.companyDesc ?? null,
        comemailid: b.comemailid ?? null,
        landmark: b.landmark ?? null,
        logo: b.shop_logo_url ?? null,
        banner: b.shop_banner_url ?? null,
      }
    );

    const lat = b.latitude !== undefined && b.latitude !== null && b.latitude !== '' ? Number(b.latitude) : null;
    const lng = b.longitude !== undefined && b.longitude !== null && b.longitude !== '' ? Number(b.longitude) : null;

    await t.query(
      `INSERT INTO commerza_shop_details (
         pmid, shop_category, gst_number, pan_number, fssai_or_license,
         bank_account_name, bank_account_number, bank_ifsc, upi_id,
         opening_time, closing_time, working_days, city, state, landmark,
         latitude, longitude, map_address, shop_logo_url, shop_banner_url,
         is_profile_completed, updated_at
       ) VALUES (
         @pmid, @cat, @gst, @pan, @fssai,
         @bankName, @bankAcc, @ifsc, @upi,
         @openTime, @closeTime, @workDays, @city, @state, @landmark,
         @lat, @lng, @mapAddr, @logo, @banner,
         TRUE, NOW()
       )
       ON CONFLICT (pmid) DO UPDATE SET
         shop_category = EXCLUDED.shop_category,
         gst_number = EXCLUDED.gst_number,
         pan_number = EXCLUDED.pan_number,
         fssai_or_license = EXCLUDED.fssai_or_license,
         bank_account_name = EXCLUDED.bank_account_name,
         bank_account_number = EXCLUDED.bank_account_number,
         bank_ifsc = EXCLUDED.bank_ifsc,
         upi_id = EXCLUDED.upi_id,
         opening_time = EXCLUDED.opening_time,
         closing_time = EXCLUDED.closing_time,
         working_days = EXCLUDED.working_days,
         city = EXCLUDED.city,
         state = EXCLUDED.state,
         landmark = EXCLUDED.landmark,
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         map_address = EXCLUDED.map_address,
         shop_logo_url = EXCLUDED.shop_logo_url,
         shop_banner_url = EXCLUDED.shop_banner_url,
         is_profile_completed = TRUE,
         updated_at = NOW()`,
      {
        pmid,
        cat: String(b.shop_category || ''),
        gst: String(b.gst_number || ''),
        pan: String(b.pan_number || ''),
        fssai: String(b.fssai_or_license || ''),
        bankName: String(b.bank_account_name || ''),
        bankAcc: String(b.bank_account_number || ''),
        ifsc: String(b.bank_ifsc || ''),
        upi: String(b.upi_id || ''),
        openTime: String(b.opening_time || '09:00'),
        closeTime: String(b.closing_time || '21:00'),
        workDays: String(b.working_days || 'Mon - Sun'),
        city: String(b.city || ''),
        state: String(b.state || ''),
        landmark: String(b.landmark || ''),
        lat,
        lng,
        mapAddr: String(b.map_address || ''),
        logo: String(b.shop_logo_url || ''),
        banner: String(b.shop_banner_url || ''),
      }
    );
  });

  res.json({ status: 'true', message: 'Shop profile & location saved' });
}));

// ---- Partner Profession / Service Setup & Bookings -------------------------------------------
router.get('/api/partner/service-profile', ...guard, asyncHandler(async (req, res) => {
  const { ensureServiceProfessionalSchema } = require('../lib/serviceProfessionalSchema');
  await ensureServiceProfessionalSchema();
  const pmid = Number(req.user.pmid);

  const row = await db.queryOne(
    DB,
    `SELECT pm.pmid, pm.companyname, pm.mobileno, pm.comemailid, pm.address, pm.pincode, pm.areaname,
            pm.companydesc, pm.city AS pm_city, pm.state AS pm_state,
            COALESCE(pt.name, b.business_type, '') AS business_type,
            sd.shop_category, sd.professional_category_id, sd.service_category_id,
            sd.service_details_json, sd.profile_approval_status, sd.profile_approval_remark,
            sd.profile_reviewed_at, sd.opening_time, sd.closing_time, sd.working_days,
            sd.city, sd.state, sd.landmark, sd.map_address, sd.shop_logo_url, sd.shop_banner_url,
            sd.is_profile_completed
     FROM dbo.portal_master pm
     LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pm.pmid
     LEFT JOIN dbo.commerza_package_types pt
       ON pt.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(pt.name) = lower(b.business_type))
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
     WHERE pm.pmid = @pmid`,
    { pmid }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Partner not found' });

  const lowType = String(row.business_type || '').trim().toLowerCase();
  const kind = lowType === 'service' || lowType === 'services' ? 'service' : 'professional';
  const catTable = kind === 'service' ? 'dbo.commerza_service_categories' : 'dbo.commerza_professional_categories';
  const categories = await db.query(
    DB,
    `SELECT id, name, slug, description, icon_url, image_url
     FROM ${catTable}
     WHERE status = 1
     ORDER BY sort_order ASC, id ASC`
  );

  res.json({
    status: 'true',
    kind,
    businessType: row.business_type || kind,
    categories,
    profile: {
      companyName: row.companyname || '',
      phone: row.mobileno || '',
      email: row.comemailid || '',
      address: row.address || '',
      pincode: row.pincode || '',
      areaName: row.areaname || '',
      bio: row.companydesc || '',
      shopCategory: row.shop_category || '',
      professionalCategoryId: row.professional_category_id ? Number(row.professional_category_id) : null,
      serviceCategoryId: row.service_category_id ? Number(row.service_category_id) : null,
      serviceDetails: row.service_details_json && typeof row.service_details_json === 'object' ? row.service_details_json : {},
      approvalStatus: row.profile_approval_status || 'pending',
      approvalRemark: row.profile_approval_remark || '',
      reviewedAt: row.profile_reviewed_at || null,
      openingTime: row.opening_time || '09:00',
      closingTime: row.closing_time || '20:00',
      workingDays: row.working_days || 'Mon - Sat',
      city: row.city || row.pm_city || '',
      state: row.state || row.pm_state || '',
      landmark: row.landmark || '',
      mapAddress: row.map_address || '',
      logoUrl: row.shop_logo_url || '',
      bannerUrl: row.shop_banner_url || '',
      isProfileCompleted: Boolean(row.is_profile_completed),
    },
  });
}));

router.put('/api/partner/service-profile', ...guard, asyncHandler(async (req, res) => {
  const { ensureServiceProfessionalSchema } = require('../lib/serviceProfessionalSchema');
  await ensureServiceProfessionalSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};

  const bt = await db.queryOne(
    DB,
    `SELECT COALESCE(pt.name, b.business_type, '') AS business_type
     FROM dbo.commerza_partner_business_type b
     LEFT JOIN dbo.commerza_package_types pt
       ON pt.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(pt.name) = lower(b.business_type))
     WHERE b.pmid = @pmid`,
    { pmid }
  );
  const lowType = String(bt?.business_type || '').trim().toLowerCase();
  const kind = lowType === 'service' || lowType === 'services' ? 'service' : 'professional';
  const categoryId = parseInt(b.categoryId || '0', 10) || null;
  if (!categoryId) {
    return res.status(400).json({ status: 'false', message: 'Please select a category.' });
  }

  const catTable = kind === 'service' ? 'dbo.commerza_service_categories' : 'dbo.commerza_professional_categories';
  const catRow = await db.queryOne(DB, `SELECT id, name FROM ${catTable} WHERE id = @categoryId AND status = 1`, { categoryId });
  if (!catRow) {
    return res.status(400).json({ status: 'false', message: 'Selected category was not found or is inactive.' });
  }

  const details = b.serviceDetails && typeof b.serviceDetails === 'object' ? b.serviceDetails : {};
  const detailsJson = JSON.stringify(details);

  await db.tx(DB, async (t) => {
    await t.query(
      `UPDATE dbo.portal_master
       SET companyname = COALESCE(NULLIF(@companyName, ''), companyname),
           mobileno = COALESCE(NULLIF(@phone, ''), mobileno),
           address = COALESCE(NULLIF(@address, ''), address),
           pincode = COALESCE(NULLIF(@pincode, ''), pincode),
           areaname = COALESCE(NULLIF(@areaName, ''), areaname),
           companydesc = COALESCE(@bio, companydesc),
           city = COALESCE(NULLIF(@city, ''), city),
           state = COALESCE(NULLIF(@state, ''), state)
       WHERE pmid = @pmid`,
      {
        pmid,
        companyName: String(b.companyName || '').trim(),
        phone: String(b.phone || '').trim(),
        address: String(b.address || '').trim(),
        pincode: String(b.pincode || '').trim(),
        areaName: String(b.areaName || '').trim(),
        bio: String(b.bio || '').trim(),
        city: String(b.city || '').trim(),
        state: String(b.state || '').trim(),
      }
    );

    await t.query(
      `INSERT INTO dbo.commerza_shop_details (
         pmid, shop_category, professional_category_id, service_category_id,
         service_details_json, profile_approval_status, profile_approval_remark,
         opening_time, closing_time, working_days, city, state, landmark, map_address,
         shop_logo_url, shop_banner_url, is_profile_completed, updated_at
       ) VALUES (
         @pmid, @catName, @profCatId, @svcCatId,
         @detailsJson::jsonb, 'pending', '',
         @openTime, @closeTime, @workDays, @city, @state, @landmark, @mapAddr,
         @logoUrl, @bannerUrl, TRUE, NOW()
       )
       ON CONFLICT (pmid) DO UPDATE SET
         shop_category = EXCLUDED.shop_category,
         professional_category_id = EXCLUDED.professional_category_id,
         service_category_id = EXCLUDED.service_category_id,
         service_details_json = EXCLUDED.service_details_json,
         profile_approval_status = 'pending',
         profile_approval_remark = '',
         opening_time = EXCLUDED.opening_time,
         closing_time = EXCLUDED.closing_time,
         working_days = EXCLUDED.working_days,
         city = EXCLUDED.city,
         state = EXCLUDED.state,
         landmark = EXCLUDED.landmark,
         map_address = EXCLUDED.map_address,
         shop_logo_url = EXCLUDED.shop_logo_url,
         shop_banner_url = EXCLUDED.shop_banner_url,
         is_profile_completed = TRUE,
         updated_at = NOW()`,
      {
        pmid,
        catName: catRow.name,
        profCatId: kind === 'professional' ? catRow.id : null,
        svcCatId: kind === 'service' ? catRow.id : null,
        detailsJson,
        openTime: String(b.openingTime || '09:00'),
        closeTime: String(b.closingTime || '20:00'),
        workDays: String(b.workingDays || 'Mon - Sat'),
        city: String(b.city || ''),
        state: String(b.state || ''),
        landmark: String(b.landmark || ''),
        mapAddr: String(b.mapAddress || ''),
        logoUrl: String(b.logoUrl || ''),
        bannerUrl: String(b.bannerUrl || ''),
      }
    );
  });

  res.json({
    status: 'true',
    message: 'Service / Profession details submitted for admin approval.',
    approvalStatus: 'pending',
  });
}));

router.get('/api/partner/service-bookings', ...guard, asyncHandler(async (req, res) => {
  const { ensureServiceProfessionalSchema } = require('../lib/serviceProfessionalSchema');
  await ensureServiceProfessionalSchema();
  const pmid = Number(req.user.pmid);

  const pm = await db.queryOne(DB, 'SELECT mobileno FROM dbo.portal_master WHERE pmid = @pmid', { pmid });
  const cleanPhone = String(pm?.mobileno || '').replace(/\D/g, '').slice(-10);

  const bookings = await db.query(
    DB,
    `SELECT *
     FROM dbo.commerza_service_bookings
     WHERE assigned_pmid = @pmid
        OR (@cleanPhone <> '' AND right(regexp_replace(COALESCE(provider_phone, ''), '\\D', '', 'g'), 10) = @cleanPhone)
     ORDER BY id DESC
     LIMIT 100`,
    { pmid, cleanPhone }
  );

  res.json({ status: 'true', bookings });
}));

router.patch('/api/partner/service-bookings/:id/status', ...guard, asyncHandler(async (req, res) => {
  const { ensureServiceProfessionalSchema } = require('../lib/serviceProfessionalSchema');
  await ensureServiceProfessionalSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const nextStatus = String(req.body?.status || '').trim().toLowerCase();
  if (!['requested', 'confirmed', 'in_progress', 'completed', 'cancelled'].includes(nextStatus)) {
    return res.status(400).json({ status: 'false', message: 'Invalid booking status.' });
  }

  const pm = await db.queryOne(DB, 'SELECT mobileno FROM dbo.portal_master WHERE pmid = @pmid', { pmid });
  const cleanPhone = String(pm?.mobileno || '').replace(/\D/g, '').slice(-10);

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_service_bookings
     SET status = @nextStatus, updated_at = NOW()
     WHERE id = @id
       AND (assigned_pmid = @pmid
            OR (@cleanPhone <> '' AND right(regexp_replace(COALESCE(provider_phone, ''), '\\D', '', 'g'), 10) = @cleanPhone))
     RETURNING *`,
    { id, pmid, cleanPhone, nextStatus }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Booking not found' });
  res.json({ status: 'true', message: 'Booking status updated', booking: updated });
}));

// ---- Partner <-> Member Shared KYC View & Update ---------------------------------------------
/**
 * KYC status of a partner: 'APPROVED' | 'REJECTED' | 'PENDING' | 'NOT_SUBMITTED'.
 * mm = linked member_master row, kycRow = tbl_member_kyc_details row, sd = commerza_shop_details row.
 * commerza_shop_details.kyc_all_status defaults to 'PENDING' for every shop, so it counts as submitted only
 * when the shop's KYC was really saved (PAN entered).
 */
function kycStatusOf(mm, kycRow, sd) {
  const allSt = Number(kycRow?.allstatus || 0);
  if (mm?.kycstatus === true || allSt === 1 || sd?.kyc_all_status === 'APPROVED') return 'APPROVED';
  if (allSt === 2 || allSt === 3 || sd?.kyc_all_status === 'REJECTED') return 'REJECTED';
  if (kycRow || (String(mm?.panno || '').trim() && String(mm?.kycidnumber || '').trim())) return 'PENDING';
  if (sd?.kyc_all_status === 'PENDING' && String(sd?.pan_number || '').trim()) return 'PENDING';
  return 'NOT_SUBMITTED';
}
async function findLinkedMemberForPartner(pmid) {
  const pl = await db.queryOne(DB, 'SELECT loginid, emailid, phone FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1', { pmid });
  if (!pl) return null;
  return db.queryOne(
    'affiliate',
    `SELECT * FROM dbo.member_master
     WHERE lower(COALESCE(loginid, '')) = lower(@login)
        OR (@email <> '' AND lower(COALESCE(emailid, '')) = lower(@email))
        OR (@phone <> '' AND COALESCE(mobile, '') = @phone)
     LIMIT 1`,
    {
      login: String(pl.loginid || '').trim(),
      email: String(pl.emailid || '').trim(),
      phone: String(pl.phone || '').trim(),
    }
  ).catch(() => null);
}

/** 'YYYY-MM-DD' of a date column (pg returns a Date; String(Date) is not a usable date). */
function isoDay(v) {
  if (!v) return '';
  if (!(v instanceof Date)) return String(v).slice(0, 10);
  if (Number.isNaN(v.getTime())) return '';
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
}

/** Same PAN and bank rules as the Member KYC (member/kyc-check.js InsertKYC). Returns a message, or '' when valid. */
function partnerKycProblem(k) {
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(k.panno)) return 'Enter a valid PAN, e.g. ABCDE1234F.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(k.dob || '') || Number.isNaN(Date.parse(k.dob)) || Date.parse(k.dob) > Date.now()) return 'Enter a valid date of birth.';
  if (!k.accountholdername) return 'Enter the Account Holder Name.';
  if (!/[A-Za-z]/.test(k.accountholdername)) return 'Account Holder Name must be the name on the bank account, not a number.';
  if (!/^\d{9,18}$/.test(k.accountno)) return 'Enter a 9 to 18 digit account number.';
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(k.ifsccode)) return 'Enter a valid IFSC: 4 letters, then 0, then 6 letters or digits (e.g. SBIN0001234).';
  for (const [v, label] of [[k.accountholdername, 'Account Holder Name'], [k.bankname, 'Bank Name'], [k.branchname, 'Branch Name']]) {
    if (!v) return `Enter the ${label}.`;
    if (v.length > 100) return `${label} must be 100 characters or less.`;
  }
  return '';
}

router.get('/api/partner/kyc', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const [mm, sd] = await Promise.all([
    findLinkedMemberForPartner(pmid),
    db.queryOne(DB, 'SELECT * FROM commerza_shop_details WHERE pmid = @pmid LIMIT 1', { pmid }).catch(() => null),
  ]);
  const kycRow = mm
    ? await db.queryOne('affiliate', 'SELECT * FROM dbo.tbl_member_kyc_details WHERE regno = @r LIMIT 1', { r: Number(mm.regno) }).catch(() => null)
    : null;

  const kycStatus = kycStatusOf(mm, kycRow, sd);


  res.json({
    status: 'true',
    linkedMember: mm
      ? {
        regno: Number(mm.regno),
        loginid: mm.loginid || `CG${mm.regno}`,
        fullname: [mm.fname, mm.lname].filter(Boolean).join(' ').trim(),
        mobile: mm.mobile || '',
        emailid: mm.emailid || '',
        address: mm.address || '',
        cityname: mm.cityname || '',
        statename: mm.statename || '',
        pincode: mm.pincode || '',
        dob: mm.dob || null,
      }
      : null,
    kyc: {
      kyc_status: kycStatus,
      remark: kycRow?.idfruntimgremark || kycRow?.panremark || kycRow?.bankremark || sd?.kyc_remark || '',
      panno: mm?.panno || kycRow?.pcidno || sd?.pan_number || '',
      kycidtype: 'Passport',
      kycidnumber: mm?.kycidnumber || kycRow?.idfruntimgno || '',
      dob: isoDay(kycRow?.dob || mm?.dob),
      accountholdername: kycRow?.accountholdername || sd?.bank_account_name || '',
      accountno: kycRow?.accountno || sd?.bank_account_number || '',
      ifsccode: kycRow?.ifsccode || sd?.bank_ifsc || '',
      bankname: kycRow?.bankname || '',
      branchname: kycRow?.branchname || '',
      photoimage: kycRow?.photoimage || '',
      fruntimg: kycRow?.fruntimg || '',
      backimg: kycRow?.backimg || '',
      pancardimg: kycRow?.pancardimg || '',
      bankimg: kycRow?.bankimg || '',
    },
  });
}));

router.put('/api/partner/kyc', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};
  const panno = String(b.panno || '').trim().toUpperCase();
  const dob = b.dob ? String(b.dob).slice(0, 10) : null;
  const accountholdername = String(b.accountholdername || '').trim();
  const accountno = String(b.accountno || '').trim();
  const ifsccode = String(b.ifsccode || '').trim().toUpperCase();
  const bankname = String(b.bankname || '').trim();
  const branchname = String(b.branchname || '').trim();
  const photoimage = String(b.photoimage || '').trim();
  const pancardimg = String(b.pancardimg || '').trim();
  const bankimg = String(b.bankimg || '').trim();

  const problem = partnerKycProblem({ panno, dob, accountholdername, accountno, ifsccode, bankname, branchname });
  if (problem) return res.status(400).json({ status: 'false', message: problem });

  const mm = await findLinkedMemberForPartner(pmid);
  if (mm) {
    const regno = Number(mm.regno);
    const used = await db.queryOne(
      'affiliate',
      `SELECT EXISTS (SELECT 1 FROM dbo.tbl_member_kyc_details WHERE upper(trim(pcidno)) = @panno AND regno <> @regno) AS other,
              EXISTS (SELECT 1 FROM dbo.tbl_member_kyc_details WHERE upper(trim(pcidno)) = @panno AND regno = @regno) AS own`,
      { panno, regno }
    );
    if (used?.other && !used.own) return res.status(400).json({ status: 'false', message: 'This PAN is already used by another member.' });
    await db.exec(
      'affiliate',
      `UPDATE dbo.member_master
       SET panno = @panno,
           dob = COALESCE(@dob::date, dob),
           address = COALESCE(NULLIF(@addr, ''), address),
           cityname = COALESCE(NULLIF(@city, ''), cityname),
           statename = COALESCE(NULLIF(@state, ''), statename),
           pincode = COALESCE(NULLIF(@pin, ''), pincode),
           kycstatus = false
       WHERE regno = @regno`,
      {
        panno,
        dob,
        addr: String(b.address || '').trim(),
        city: String(b.cityname || '').trim(),
        state: String(b.statename || '').trim(),
        pin: String(b.pincode || '').trim(),
        regno,
      }
    );

    const existingKyc = await db.queryOne('affiliate', 'SELECT mkdid FROM dbo.tbl_member_kyc_details WHERE regno = @regno LIMIT 1', { regno }).catch(() => null);
    if (existingKyc) {
      await db.exec(
        'affiliate',
        `UPDATE dbo.tbl_member_kyc_details
         SET pcidtype = 1,
             pcidno = @panno,
             dob = COALESCE(@dob::date, dob),
             accountholdername = @accountholdername,
             accountno = @accountno,
             ifsccode = @ifsccode,
             bankname = @bankname,
             branchname = @branchname,
             photoimage = COALESCE(NULLIF(@photoimage, ''), photoimage),
             pancardimg = COALESCE(NULLIF(@pancardimg, ''), pancardimg),
             bankimg = COALESCE(NULLIF(@bankimg, ''), bankimg),
             photostatus = 0,
             idfruntimgstatus = 0,
             panstatus = 0,
             bankstatus = 0,
             allstatus = 0,
             idfruntimgremark = 'Updated via Partner Portal - awaiting Admin approval',
             updateddate = NOW()
         WHERE regno = @regno`,
        {
          regno,
          panno,
          dob,
          accountholdername,
          accountno,
          ifsccode,
          bankname,
          branchname,
          photoimage,
          pancardimg,
          bankimg,
        }
      );
    } else {
      const nextMkd = await db.scalar('affiliate', 'SELECT COALESCE(MAX(mkdid), 0) + 1 FROM dbo.tbl_member_kyc_details').catch(() => 1);
      await db.exec(
        'affiliate',
        `INSERT INTO dbo.tbl_member_kyc_details
           (mkdid, regno, pcidtype, pcidno, dob, accountholdername, accountno, ifsccode, bankname, branchname, photoimage, pancardimg, bankimg, photostatus, idfruntimgstatus, panstatus, bankstatus, allstatus, idfruntimgremark, createdate, updateddate)
         VALUES
           (@mkdid, @regno, 1, @panno, @dob::date, @accountholdername, @accountno, @ifsccode, @bankname, @branchname, @photoimage, @pancardimg, @bankimg, 0, 0, 0, 0, 0, 'Submitted via Partner Portal - awaiting Admin approval', NOW(), NOW())`,
        {
          mkdid: Number(nextMkd || 1),
          regno,
          panno,
          dob,
          accountholdername,
          accountno,
          ifsccode,
          bankname,
          branchname,
          photoimage,
          pancardimg,
          bankimg,
        }
      );
    }
  }

  await db.exec(
    DB,
    `INSERT INTO commerza_shop_details (pmid, pan_number, bank_account_name, bank_account_number, bank_ifsc, kyc_all_status, kyc_remark, updated_at)
     VALUES (@pmid, @panno, @accountholdername, @accountno, @ifsccode, 'PENDING', 'Updated via Partner Portal', NOW())
     ON CONFLICT (pmid) DO UPDATE SET
       pan_number = EXCLUDED.pan_number,
       bank_account_name = EXCLUDED.bank_account_name,
       bank_account_number = EXCLUDED.bank_account_number,
       bank_ifsc = EXCLUDED.bank_ifsc,
       kyc_all_status = 'PENDING',
       kyc_remark = 'Updated via Partner Portal',
       updated_at = NOW()`,
    { pmid, panno, accountholdername, accountno, ifsccode }
  );

  res.json({ status: 'true', kyc_status: 'PENDING', message: 'KYC details saved and sent for Admin approval.' });
}));

router.get('/api/partner/warehouses', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const warehouses = await db.query(
    DB,
    `SELECT w.*,
            (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.warehouse_id = w.id) AS referenced_order_count
     FROM dbo.commerza_warehouses w
     WHERE w.pmid = @pmid
     ORDER BY w.is_primary DESC, w.is_active DESC, w.id ASC`,
    { pmid }
  );
  res.json({ status: 'true', warehouses });
}));

router.get('/api/partner/warehouses/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const warehouse = await db.queryOne(
    DB,
    'SELECT * FROM dbo.commerza_warehouses WHERE id = @id AND pmid = @pmid',
    { id: parseInt(req.params.id, 10), pmid: Number(req.user.pmid) }
  );
  if (!warehouse) return res.status(404).json({ status: 'false', message: 'Warehouse not found' });
  res.json({ status: 'true', warehouse });
}));

router.post('/api/partner/warehouses', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};
  const error = firstError([
    checkText(b.name, 'Warehouse name', { required: true, max: 150 }),
    checkText(b.address, 'Warehouse address', { required: true, max: 2000 }),
    checkPincode(b.pincode, { required: true }),
    checkText(b.city, 'City', { required: false, max: 100 }),
    checkText(b.state, 'State', { required: false, max: 100 }),
    checkText(b.contact_name, 'Contact name', { required: false, max: 150 }),
    checkPhone(b.contact_phone, { required: false }),
    checkNumber(b.latitude, 'Latitude', { required: false, min: -90, max: 90 }),
    checkNumber(b.longitude, 'Longitude', { required: false, min: -180, max: 180 }),
    checkNumber(b.default_weight_kg, 'Default weight (kg)', { required: false, min: 0.05, max: 500 }),
  ]);
  if (error) return res.status(400).json({ status: 'false', message: error });
  const warehouseCode = String(b.warehouse_code || `WH-${pmid}-${Date.now()}`).trim().slice(0, 40);
  const dupCode = await db.scalar(
    DB,
    'SELECT 1 FROM dbo.commerza_warehouses WHERE pmid = @pmid AND lower(warehouse_code) = lower(@code) LIMIT 1',
    { pmid, code: warehouseCode }
  );
  if (dupCode) {
    return res.status(400).json({ status: 'false', message: `Warehouse code "${warehouseCode}" already exists for this shop.` });
  }
  const hasLegacyCodeCol = Boolean(await db.scalar(
    DB,
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'dbo' AND table_name = 'commerza_warehouses' AND column_name = 'code' LIMIT 1"
  ));
  const isPrimary = Boolean(b.is_primary)
    || !await db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_warehouses WHERE pmid = @pmid AND is_active = TRUE', { pmid });
  const warehouse = await db.tx(DB, async (t) => {
    if (isPrimary) await t.exec('UPDATE dbo.commerza_warehouses SET is_primary = FALSE WHERE pmid = @pmid', { pmid });
    return t.queryOne(
      `INSERT INTO dbo.commerza_warehouses (
         pmid, warehouse_code${hasLegacyCodeCol ? ', code' : ''}, name, is_primary, is_active, contact_name, contact_phone,
         address, landmark, city, state, pincode, latitude, longitude, pickup_instructions,
         local_rider_pickup_enabled, customer_pickup_enabled, shiprocket_pickup_location_id,
         shiprocket_pickup_location_name, default_weight_kg, default_length_cm, default_breadth_cm,
         default_height_cm, return_address
       ) VALUES (
         @pmid, @code${hasLegacyCodeCol ? ', @code' : ''}, @name, @primary, TRUE, @contactName, @contactPhone,
         @address, @landmark, @city, @state, @pin, @lat, @lng, @instructions,
         @localPickup, @customerPickup, '', '', @weight, @length,
         @breadth, @height, @returnAddress
       ) RETURNING *`,
      {
        pmid,
        code: warehouseCode,
        name: String(b.name).trim(),
        primary: isPrimary,
        contactName: String(b.contact_name || '').trim(),
        contactPhone: String(b.contact_phone || '').trim(),
        address: String(b.address).trim(),
        landmark: String(b.landmark || '').trim().slice(0, 200),
        city: String(b.city || '').trim(),
        state: String(b.state || '').trim(),
        pin: String(b.pincode).trim(),
        lat: b.latitude === undefined || b.latitude === '' ? null : Number(b.latitude),
        lng: b.longitude === undefined || b.longitude === '' ? null : Number(b.longitude),
        instructions: String(b.pickup_instructions || '').trim(),
        localPickup: b.local_rider_pickup_enabled !== false,
        customerPickup: b.customer_pickup_enabled !== false,
        weight: Number(b.default_weight_kg ?? 0.5),
        length: Number(b.default_length_cm ?? 15),
        breadth: Number(b.default_breadth_cm ?? 15),
        height: Number(b.default_height_cm ?? 10),
        returnAddress: String(b.return_address || '').trim(),
      }
    );
  });
  let finalWarehouse = warehouse;
  if (shiprocket.isConfigured()) {
    try {
      const shopInfo = await db.queryOne(
        DB,
        'SELECT pmid, companyname, comemailid, mobileno, seller_contactno FROM dbo.portal_master WHERE pmid = @pmid',
        { pmid }
      );
      const srLocation = await shiprocket.ensurePickupLocationForWarehouse({
        warehouse: finalWarehouse,
        shop: shopInfo,
      });
      if (srLocation?.id) {
        finalWarehouse = await db.queryOne(
          DB,
          `UPDATE dbo.commerza_warehouses
           SET shiprocket_pickup_location_id = @srId,
               shiprocket_pickup_location_name = @srName,
               shiprocket_verified = TRUE,
               updated_at = NOW()
           WHERE id = @id AND pmid = @pmid
           RETURNING *`,
          { id: finalWarehouse.id, pmid, srId: srLocation.id, srName: srLocation.name }
        );
        await db.query(
          DB,
          `INSERT INTO dbo.commerza_shop_delivery_settings (pmid, shiprocket_enabled, shiprocket_pickup_location, updated_at)
           VALUES (@pmid, TRUE, @srName, NOW())
           ON CONFLICT (pmid) DO UPDATE SET
             shiprocket_enabled = TRUE,
             shiprocket_pickup_location = EXCLUDED.shiprocket_pickup_location,
             updated_at = NOW()`,
          { pmid, srName: srLocation.name }
        );
      }
    } catch (err) {
      console.warn('[partnerApi] Auto Shiprocket pickup setup skipped:', err.message);
    }
  }
  res.status(201).json({ status: 'true', warehouse: finalWarehouse });
}));

router.put('/api/partner/warehouses/:id', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  const existing = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_warehouses WHERE id = @id AND pmid = @pmid', { id, pmid });
  if (!existing) return res.status(404).json({ status: 'false', message: 'Warehouse not found' });
  const merged = {
    ...existing,
    ...b,
  };
  const error = firstError([
    checkText(merged.name, 'Warehouse name', { required: true, max: 150 }),
    checkText(merged.address, 'Warehouse address', { required: true, max: 2000 }),
    checkPincode(merged.pincode, { required: true }),
    checkNumber(merged.latitude, 'Latitude', { required: false, min: -90, max: 90 }),
    checkNumber(merged.longitude, 'Longitude', { required: false, min: -180, max: 180 }),
  ]);
  if (error) return res.status(400).json({ status: 'false', message: error });
  if (merged.is_active === false && existing.is_primary) {
    const activeCount = Number(await db.scalar(
      DB,
      'SELECT COUNT(*)::int FROM dbo.commerza_warehouses WHERE pmid = @pmid AND is_active = TRUE AND id <> @id',
      { pmid, id }
    ) || 0);
    if (activeCount === 0) return res.status(409).json({ status: 'false', message: 'A shop must keep at least one active warehouse' });
  }
  const warehouse = await db.tx(DB, async (t) => {
    if (merged.is_active === false && existing.is_primary) {
      await t.exec('UPDATE dbo.commerza_warehouses SET is_primary = FALSE WHERE id = @id AND pmid = @pmid', { id, pmid });
      const replacement = await t.queryOne(
        `SELECT id FROM dbo.commerza_warehouses
         WHERE pmid = @pmid AND is_active = TRUE AND id <> @id
         ORDER BY id ASC LIMIT 1 FOR UPDATE`,
        { id, pmid }
      );
      if (replacement) {
        await t.exec(
          'UPDATE dbo.commerza_warehouses SET is_primary = TRUE, updated_at = NOW() WHERE id = @replacementId AND pmid = @pmid',
          { replacementId: replacement.id, pmid }
        );
      }
    }
    return t.queryOne(
      `UPDATE dbo.commerza_warehouses SET
         name = @name, is_active = @active, contact_name = @contactName, contact_phone = @contactPhone,
         address = @address, landmark = @landmark, city = @city, state = @state, pincode = @pin,
         latitude = @lat, longitude = @lng, pickup_instructions = @instructions,
         local_rider_pickup_enabled = @localPickup, customer_pickup_enabled = @customerPickup,
         shiprocket_pickup_location_id = CASE WHEN @locationChanged THEN '' ELSE shiprocket_pickup_location_id END,
         shiprocket_pickup_location_name = CASE WHEN @locationChanged THEN '' ELSE shiprocket_pickup_location_name END,
         shiprocket_verified = CASE WHEN @locationChanged THEN FALSE ELSE shiprocket_verified END,
         default_weight_kg = @weight, default_length_cm = @length, default_breadth_cm = @breadth,
         default_height_cm = @height, return_address = @returnAddress,
         location_verified = CASE WHEN @locationChanged THEN FALSE ELSE location_verified END,
         location_verified_at = CASE WHEN @locationChanged THEN NULL ELSE location_verified_at END,
         updated_at = NOW()
       WHERE id = @id AND pmid = @pmid RETURNING *`,
      {
        id, pmid,
        name: String(merged.name).trim(),
        active: merged.is_active !== false,
        contactName: String(merged.contact_name || '').trim(),
        contactPhone: String(merged.contact_phone || '').trim(),
        address: String(merged.address).trim(),
        landmark: String(merged.landmark || '').trim(),
        city: String(merged.city || '').trim(),
        state: String(merged.state || '').trim(),
        pin: String(merged.pincode).trim(),
        lat: merged.latitude === undefined || merged.latitude === '' ? null : Number(merged.latitude),
        lng: merged.longitude === undefined || merged.longitude === '' ? null : Number(merged.longitude),
        instructions: String(merged.pickup_instructions || '').trim(),
        localPickup: merged.local_rider_pickup_enabled !== false,
        customerPickup: merged.customer_pickup_enabled !== false,
        weight: Number(merged.default_weight_kg || 0.5),
        length: Number(merged.default_length_cm || 15),
        breadth: Number(merged.default_breadth_cm || 15),
        height: Number(merged.default_height_cm || 10),
        returnAddress: String(merged.return_address || '').trim(),
        locationChanged: Number(merged.latitude) !== Number(existing.latitude)
          || Number(merged.longitude) !== Number(existing.longitude)
          || String(merged.pincode) !== String(existing.pincode)
          || String(merged.address || '') !== String(existing.address || '')
          || String(merged.city || '') !== String(existing.city || '')
          || String(merged.state || '') !== String(existing.state || ''),
      }
    );
  });
  res.json({ status: 'true', warehouse });
}));

router.post('/api/partner/warehouses/:id/make-primary', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const warehouse = await db.tx(DB, async (t) => {
    const selected = await t.queryOne(
      'SELECT id FROM dbo.commerza_warehouses WHERE id = @id AND pmid = @pmid AND is_active = TRUE FOR UPDATE',
      { id, pmid }
    );
    if (!selected) return null;
    await t.exec('UPDATE dbo.commerza_warehouses SET is_primary = FALSE WHERE pmid = @pmid', { pmid });
    return t.queryOne(
      'UPDATE dbo.commerza_warehouses SET is_primary = TRUE, updated_at = NOW() WHERE id = @id AND pmid = @pmid RETURNING *',
      { id, pmid }
    );
  });
  if (!warehouse) return res.status(404).json({ status: 'false', message: 'Active warehouse not found' });
  res.json({ status: 'true', warehouse });
}));

router.post('/api/partner/warehouses/:id/sync-shiprocket', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const warehouse = await db.queryOne(
    DB,
    'SELECT * FROM dbo.commerza_warehouses WHERE id = @id AND pmid = @pmid AND is_active = TRUE',
    { id, pmid }
  );
  if (!warehouse) return res.status(404).json({ status: 'false', message: 'Active warehouse not found' });
  if (!shiprocket.isConfigured()) {
    return res.status(503).json({ status: 'false', message: 'Shiprocket is not configured in the backend' });
  }
  const providerLocations = await shiprocket.listPickupLocations();
  const warehousePin = String(warehouse.pincode || '').replace(/\D/g, '');
  const locations = providerLocations.map((location) => ({
    id: String(location.pickup_location_id ?? location.id ?? ''),
    name: String(location.pickup_location ?? location.pickup_location_name ?? location.name ?? ''),
    pincode: String(location.pin_code ?? location.pincode ?? location.pinCode ?? location.postcode ?? '').replace(/\D/g, ''),
  })).filter((location) => location.id && location.name && location.pincode === warehousePin);
  const pickupLocationId = String(req.body?.pickupLocationId || '').trim();
  if (!pickupLocationId) {
    if (locations.length === 0) {
      const shop = await db.queryOne(DB, 'SELECT companyname, comemailid, mobileno FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid });
      const ensured = await shiprocket.ensurePickupLocationForWarehouse({ warehouse, shop });
      if (ensured?.id && ensured?.name) {
        const updated = await db.queryOne(
          DB,
          `UPDATE dbo.commerza_warehouses
           SET shiprocket_pickup_location_id = @pickupLocationId,
               shiprocket_pickup_location_name = @pickupLocationName,
               shiprocket_verified = TRUE, updated_at = NOW()
           WHERE id = @id AND pmid = @pmid AND is_active = TRUE
           RETURNING *`,
          { id, pmid, pickupLocationId: String(ensured.id), pickupLocationName: String(ensured.name) }
        );
        return res.json({
          status: 'true',
          locations: [{ id: String(ensured.id), name: String(ensured.name), pincode: warehousePin }],
          warehouse: updated,
          warehousePincode: warehousePin,
          message: 'Shiprocket pickup location registered and linked to this warehouse.',
        });
      }
    }
    return res.json({ status: 'true', locations, warehousePincode: warehousePin });
  }
  const selected = locations.find((location) => location.id === pickupLocationId);
  if (!selected) {
    return res.status(409).json({
      status: 'false',
      message: 'The selected Shiprocket pickup location is not registered at this warehouse pincode. Refresh the list and choose a matching location.',
      warehousePincode: warehousePin,
    });
  }
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_warehouses
     SET shiprocket_pickup_location_id = @pickupLocationId,
         shiprocket_pickup_location_name = @pickupLocationName,
         shiprocket_verified = TRUE, updated_at = NOW()
     WHERE id = @id AND pmid = @pmid AND is_active = TRUE
     RETURNING *`,
    { id, pmid, pickupLocationId: selected.id, pickupLocationName: selected.name }
  );
  res.json({ status: 'true', warehouse: updated, message: 'Shiprocket pickup location verified and linked to this warehouse.' });
}));

router.post('/api/partner/warehouses/:id/verify-location', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const warehouse = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_warehouses
     SET location_verified = TRUE, location_verified_at = NOW(), updated_at = NOW()
     WHERE id = @id AND pmid = @pmid AND is_active = TRUE
       AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
       AND pincode ~ '^[1-9][0-9]{5}$'
     RETURNING *`,
    { id, pmid }
  );
  if (!warehouse) return res.status(400).json({ status: 'false', message: 'Set valid warehouse coordinates and a six-digit pincode before verifying its location' });
  res.json({ status: 'true', warehouse });
}));

router.get('/api/partner/delivery-settings', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  let row = await db.queryOne(DB, 'SELECT * FROM commerza_shop_delivery_settings WHERE pmid = @pmid', { pmid });
  if (!row) {
    await db.query(DB, 'INSERT INTO commerza_shop_delivery_settings (pmid) VALUES (@pmid) ON CONFLICT DO NOTHING', { pmid });
    row = await db.queryOne(DB, 'SELECT * FROM commerza_shop_delivery_settings WHERE pmid = @pmid', { pmid });
  }
  res.json({ status: 'true', settings: row });
}));

router.put('/api/partner/delivery-settings', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};
  const validationErr = firstError([
    checkNumber(b.local_radius_km, 'Local radius (km)', { required: false, min: 0.5, max: 200 }),
    checkNumber(b.included_distance_km, 'Included local distance (km)', { required: false, min: 0, max: 100 }),
    checkNumber(b.local_fee, 'Local delivery fee', { required: false, min: 0, max: 10000 }),
    checkNumber(b.per_km_fee, 'Per-km delivery fee', { required: false, min: 0, max: 1000 }),
    checkNumber(b.default_weight_kg, 'Default weight (kg)', { required: false, min: 0.05, max: 500 }),
    checkNumber(b.default_length_cm, 'Length (cm)', { required: false, min: 1, max: 500 }),
    checkNumber(b.default_breadth_cm, 'Breadth (cm)', { required: false, min: 1, max: 500 }),
    checkNumber(b.default_height_cm, 'Height (cm)', { required: false, min: 1, max: 500 }),
    checkText(b.local_pincodes, 'Serviceable pincodes', { required: false, max: 500 }),
    checkText(b.local_eta_text, 'Estimated delivery time', { required: false, max: 80 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }
  await db.query(
    DB,
    `INSERT INTO commerza_shop_delivery_settings (
       pmid, local_delivery_enabled, local_pincodes, local_radius_km, local_fee, per_km_fee, included_distance_km, local_eta_text,
       local_rider_type, shiprocket_enabled, shiprocket_pickup_location,
       default_weight_kg, default_length_cm, default_breadth_cm, default_height_cm, delivery_verified, updated_at
     ) VALUES (
       @pmid, @localEnabled, @localPincodes, @localRadius, @localFee, @perKmFee, @includedDistance, @localEta,
       @riderType, @srEnabled, @srPickup,
       @w, @l, @br, @h, true, NOW()
     )
     ON CONFLICT (pmid) DO UPDATE SET
       local_delivery_enabled = EXCLUDED.local_delivery_enabled,
       local_pincodes = EXCLUDED.local_pincodes,
       local_radius_km = EXCLUDED.local_radius_km,
       local_fee = EXCLUDED.local_fee,
       per_km_fee = EXCLUDED.per_km_fee,
       included_distance_km = EXCLUDED.included_distance_km,
       local_eta_text = EXCLUDED.local_eta_text,
       local_rider_type = EXCLUDED.local_rider_type,
       shiprocket_enabled = EXCLUDED.shiprocket_enabled,
       shiprocket_pickup_location = EXCLUDED.shiprocket_pickup_location,
       default_weight_kg = EXCLUDED.default_weight_kg,
       default_length_cm = EXCLUDED.default_length_cm,
       default_breadth_cm = EXCLUDED.default_breadth_cm,
       default_height_cm = EXCLUDED.default_height_cm,
       delivery_verified = true,
       updated_at = NOW()`,
    {
      pmid,
      localEnabled: b.local_delivery_enabled !== undefined ? Boolean(b.local_delivery_enabled) : true,
      localPincodes: String(b.local_pincodes ?? ''),
      localRadius: Number(b.local_radius_km ?? 10),
      localFee: Number(b.local_fee ?? 20),
      perKmFee: Number(b.per_km_fee ?? 30),
      includedDistance: Number(b.included_distance_km ?? 2),
      localEta: String(b.local_eta_text ?? '45-60 mins'),
      riderType: String(b.local_rider_type ?? 'self'),
      srEnabled: Boolean(b.shiprocket_enabled),
      srPickup: String(b.shiprocket_pickup_location ?? ''),
      w: Number(b.default_weight_kg ?? 0.5),
      l: Number(b.default_length_cm ?? 15),
      br: Number(b.default_breadth_cm ?? 15),
      h: Number(b.default_height_cm ?? 10),
    }
  );
  const settings = await db.queryOne(DB, 'SELECT * FROM commerza_shop_delivery_settings WHERE pmid = @pmid', { pmid });
  res.json({ status: 'true', message: 'Delivery settings saved', settings });
}));

// ---- Categories & Image Upload -------------------------------------------------------------
router.get('/api/partner/categories', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const [groups, categories, subcategories] = await Promise.all([
    db.query(DB, 'SELECT gmid, groupname FROM tbl_categorygroupmaster WHERE COALESCE(status, 1) = 1 ORDER BY groupname ASC'),
    db.query(DB, "SELECT catid, catname, gmid, COALESCE(NULLIF(LOWER(TRIM(card_style)), ''), 'normal') AS card_style FROM product_category WHERE COALESCE(catactive, true) = true ORDER BY catname ASC"),
    db.query(DB, 'SELECT scatid, scatname, catid FROM product_subcategory WHERE COALESCE(scatactive, true) = true ORDER BY scatname ASC'),
  ]);
  res.json({ status: 'true', groups, categories, subcategories });
}));

router.post('/api/partner/upload-image', ...guard, asyncHandler(async (req, res) => {
  const { dataUrl, fileName, purpose = 'card', cardStyle = 'normal' } = req.body || {};
  const p = String(purpose || 'card').toLowerCase();
  const cs = String(cardStyle || 'normal').toLowerCase();
  // Gallery: up to 1200px, own proportions. Long card: 800x1066 (3:4). Normal card: 800x800 (1:1).
  const specKey = p === 'web' || p === 'gallery' ? 'web' : p === 'long' || cs === 'long' ? 'long' : 'card';
  const { buffer: webpBuf, width, height } = await normalizeImageUpload(dataUrl, specKey);
  const info = { width, height };

  const dir = path.join(config.uploadDir, 'products');
  fs.mkdirSync(dir, { recursive: true });
  const safeName = makeSafeFileName(`p${req.user.pmid || req.user.plid}`, 'webp');
  fs.writeFileSync(path.join(dir, safeName), webpBuf);

  let s3Key = null;
  const storage = require('../lib/storage');
  if (storage.enabled()) {
    s3Key = await storage.putBuffer(`products/${safeName}`, webpBuf, 'image/webp');
  }
  res.json({
    status: 'true',
    url: `/uploads/products/${safeName}`,
    s3Key,
    format: 'webp',
    width: info.width,
    height: info.height,
    size: webpBuf.length,
    fileName: fileName || safeName,
  });
}));

// ---- Products & Variants CRUD --------------------------------------------------------------
function buildImagesString(thumbnailUrl, galleryImages, fallbackString) {
  const list = [];
  if (thumbnailUrl && String(thumbnailUrl).trim()) list.push(String(thumbnailUrl).trim());
  if (Array.isArray(galleryImages)) {
    for (const img of galleryImages) {
      const s = String(img || '').trim();
      if (s && !list.includes(s)) list.push(s);
    }
  }
  if (list.length > 0) return list.join('^');
  return String(fallbackString || '');
}

async function getCatalogMetaForCategory(catid) {
  const cid = parseInt(catid || 0, 10) || 0;
  const mappedUnits = cid > 0
    ? await db.query(
      DB,
      `SELECT u.*, cu.is_default
         FROM commerza_category_units cu
         JOIN commerza_units u ON u.id = cu.unit_id
         WHERE cu.catid = @cid AND u.is_active = true
         ORDER BY cu.is_default DESC, u.sort_order ASC, u.id ASC`,
      { cid }
    )
    : [];

  const units = mappedUnits.length > 0
    ? mappedUnits
    : await db.query(
      DB,
      `SELECT *, (code = 'pcs') AS is_default
         FROM commerza_units
         WHERE is_active = true
         ORDER BY sort_order ASC, id ASC`
    );

  const defaultUnitCode = (units.find((u) => u.is_default) || units[0])?.code || 'pcs';

  const mappedSizes = cid > 0
    ? await db.query(
      DB,
      `SELECT s.*, cs.is_default
         FROM commerza_category_sizes cs
         JOIN commerza_sizes s ON s.id = cs.size_id
         WHERE cs.catid = @cid AND s.is_active = true
         ORDER BY cs.is_default DESC, s.sort_order ASC, s.id ASC`,
      { cid }
    )
    : [];

  const sizes = mappedSizes.length > 0
    ? mappedSizes
    : await db.query(
      DB,
      `SELECT *, (code = 'Standard') AS is_default
         FROM commerza_sizes
         WHERE is_active = true
         ORDER BY sort_order ASC, id ASC`
    );

  const defaultSizeCode = (sizes.find((s) => s.is_default) || sizes[0])?.code || '';

  const [attributes, brands] = await Promise.all([
    db.query(
      DB,
      `SELECT * FROM commerza_category_attributes
       WHERE is_active = true AND (catid = 0 OR catid = @cid)
       ORDER BY CASE WHEN catid = @cid THEN 0 ELSE 1 END, sort_order ASC, id ASC`,
      { cid }
    ),
    db.query(
      DB,
      `SELECT id, catid, name, slug, logo_url
       FROM dbo.commerza_brands
       WHERE is_active = true AND (catid = 0 OR catid = @cid)
       ORDER BY CASE WHEN catid = @cid THEN 0 ELSE 1 END, name ASC`,
      { cid }
    ),
  ]);

  return {
    units,
    defaultUnitCode,
    sizes,
    defaultSizeCode,
    attributes,
    brands,
    restrictedToCategory: mappedUnits.length > 0,
    sizesRestrictedToCategory: mappedSizes.length > 0,
  };
}

async function resolveValidUnit(catid, rawUnit) {
  const meta = await getCatalogMetaForCategory(catid);
  const val = String(rawUnit || meta.defaultUnitCode || 'pcs').trim();
  const matched = meta.units.find(
    (u) => u.code.toLowerCase() === val.toLowerCase() || u.symbol.toLowerCase() === val.toLowerCase()
  );
  if (!matched) {
    const allowedList = meta.units.map((u) => u.code).join(', ');
    const err = new Error(`Invalid unit '${val}'. Allowed backend units${meta.restrictedToCategory ? ' for this category' : ''}: ${allowedList}`);
    err.status = 400;
    throw err;
  }
  return matched.code;
}

/** Pack units a pack size may use, spelled the way it is saved. */
const PACK_UNITS = [
  [/^(g|gm|gms|gram|grams)$/i, 'g'], [/^(kg|kgs|kilo|kilogram|kilograms)$/i, 'kg'], [/^(mg)$/i, 'mg'],
  [/^(ml|mls)$/i, 'ml'], [/^(l|ltr|ltrs|litre|litres|liter|liters)$/i, 'L'],
  [/^(pc|pcs|piece|pieces|nos)$/i, 'pcs'], [/^(tab|tabs|tablet|tablets)$/i, 'tablets'],
  [/^(cap|caps|capsule|capsules)$/i, 'capsules'], [/^(sachet|sachets)$/i, 'sachets'],
];

/** A pack size such as "50 g", "200ML", "1.5 ltr", "30 tabs" as saved ("50g", "200ml", "1.5L", "30 tablets"); '' when it is not one. */
function packSize(val) {
  const m = /^(\d{1,6}(?:\.\d{1,3})?)\s*([a-z]+)$/i.exec(String(val || '').trim());
  if (!m || !(Number(m[1]) > 0)) return '';
  const unit = PACK_UNITS.find(([re]) => re.test(m[2]));
  if (!unit) return '';
  return unit[1].length > 2 ? `${Number(m[1])} ${unit[1]}` : `${Number(m[1])}${unit[1]}`; // 50g, 1L, 10 pcs, 30 tablets
}

/** A kids' age size such as "4-5 yrs", "0 - 3 months", "2 Y" as saved ("4-5 Years", "0-3 Months", "2 Years"); '' when it is not one. */
function ageSize(val) {
  const m = /^(\d{1,2})(?:\s*(?:-|–|to)\s*(\d{1,2}))?\s*(years?|yrs?|y|months?|mths?|mos?)$/i.exec(String(val || '').trim());
  if (!m) return '';
  const from = Number(m[1]);
  const to = m[2] !== undefined ? Number(m[2]) : null;
  if (to !== null && to <= from) return '';
  const months = /^m/i.test(m[3]);
  if ((months ? 36 : 18) < (to ?? from)) return '';
  return `${from}${to !== null ? `-${to}` : ''} ${months ? 'Months' : 'Years'}`;
}

async function resolveValidSize(catid, rawSize) {
  const val = String(rawSize || '').trim();
  if (!val) return '';
  const meta = await getCatalogMetaForCategory(catid);
  const matched = meta.sizes.find(
    (s) => s.code.toLowerCase() === val.toLowerCase() || s.name.toLowerCase() === val.toLowerCase()
  );
  // Not in the size list: a pack size (cream 50g, oil 200ml, 30 tablets) or a kids' age size (4-5 Years) is also fine.
  const pack = matched ? '' : packSize(val) || ageSize(val);
  if (pack) return meta.sizes.find((s) => s.code.toLowerCase() === pack.toLowerCase())?.code || pack;
  if (!matched) {
    const allowedList = meta.sizes.map((s) => s.code).join(', ');
    const err = new Error(`Invalid size '${val}'. Use a pack size such as 50g, 200ml or 1L, an age such as 4-5 Years, or one of the sizes${meta.sizesRestrictedToCategory ? ' for this category' : ''}: ${allowedList}`);
    err.status = 400;
    throw err;
  }
  return matched.code;
}

/**
 * GST from an HSN code. With ?hsn= (and optional &price=, GST-inclusive selling price per piece) it returns the rate
 * and breakup; without it, the whole HSN → GST table so the panel can show the rate as the seller types.
 */
/** Suggested HSN code for the Add Product form, from the category path and product title (only a suggestion). */
router.get('/api/partner/suggest-hsn', ...guard, asyncHandler(async (req, res) => {
  const name = String(req.query.name || '').slice(0, 300);
  const category = String(req.query.category || '').slice(0, 300);
  const hsn = (name || category) ? (suggestHsn(name, category) || '') : '';
  res.json({ status: 'true', hsn });
}));

router.get('/api/partner/gst', ...guard, asyncHandler(async (req, res) => {
  if (req.query.hsn === undefined) {
    return res.json({ status: 'true', rules: gstRates.rulesForClient(), lastHeadings: gstRates.lastHeadingsForClient(), apparel: gstRates.APPAREL });
  }
  const out = gstRates.gstForHsn(req.query.hsn, req.query.price);
  if (out.error) return res.status(400).json({ status: 'false', message: out.error });
  res.json({ status: 'true', ...out });
}));

router.get('/api/partner/catalog-meta', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.query.catid || 0, 10) || 0;
  const meta = await getCatalogMetaForCategory(catid);
  // Sizes admin hid in Product Sizes: the Add Product size table leaves them out of its built-in standard sizes too.
  const hiddenSizes = (await db.query(DB, 'SELECT code FROM commerza_sizes WHERE is_active = false')).map((r) => r.code);
  res.json({
    status: 'true',
    catid,
    ...meta,
    sizes: (meta.sizes || []).map((sz) => ({ ...sz, size_type: sizeTypes.typeOf(sz.size_group) })),
    sizeTypes: sizeTypes.TYPES,
    hiddenSizes,
  });
}));

router.get('/api/partner/brands', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.query.catid || 0, 10) || 0;
  const brands = await db.query(
    DB,
    `SELECT id, catid, name, slug, logo_url
     FROM dbo.commerza_brands
     WHERE is_active = true AND (@catid = 0 OR catid = 0 OR catid = @catid)
     ORDER BY CASE WHEN catid = @catid THEN 0 ELSE 1 END, name ASC`,
    { catid }
  );
  res.json({ status: 'true', brands });
}));

router.post('/api/partner/brands', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.body?.catid || 0, 10) || 0;
  const name = String(req.body?.name || '').trim();
  const logoUrl = String(req.body?.logoUrl || '').trim();
  if (!name || name.length < 2) {
    return res.status(400).json({ status: 'false', message: 'Brand name (min 2 chars) is required' });
  }
  const existing = await db.queryOne(
    DB,
    'SELECT id, catid, name, slug, logo_url FROM dbo.commerza_brands WHERE catid = @catid AND lower(name) = lower(@name) LIMIT 1',
    { catid, name }
  );
  if (existing) {
    return res.json({ status: 'true', brand: existing, message: 'Brand already exists under this category' });
  }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const brand = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_brands (catid, name, slug, logo_url)
     VALUES (@catid, @name, @slug, @logoUrl)
     RETURNING id, catid, name, slug, logo_url`,
    { catid, name, slug, logoUrl }
  );
  res.status(201).json({ status: 'true', brand, message: `Added brand "${name}"` });
}));

router.get('/api/partner/products', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const statusFilter = req.query.status; // 'all' | 'approved' | 'pending' | 'rejected' | 'deleted'
  // Deleted products (isverified = 3) only show in the seller's Upload History (status=deleted, or includeDeleted=1).
  const includeDeleted = String(req.query.includeDeleted || '') === '1';
  // Products of one uploaded file (File Upload Product), e.g. Product List → Uploaded File filter.
  const uploadId = parseInt(req.query.uploadId || 0, 10) || 0;
  // source=file: only products imported through File Upload Product (Product Upload History shows just these).
  const fileOnly = String(req.query.source || '').toLowerCase() === 'file';
  if (uploadId > 0 || fileOnly) await ensureFileUploadSchema();
  const FILE_SCOPE = ' AND sp.sprid IN (SELECT sprid FROM commerza_product_meta WHERE upload_id IS NOT NULL)';
  const search = String(req.query.search || '').trim();
  const gmid = parseInt(req.query.gmid || 0, 10) || 0;
  const catid = parseInt(req.query.catid || 0, 10) || 0;
  const subcatid = parseInt(req.query.subcatid || 0, 10) || 0;
  const mprid = parseInt(req.query.mprid || 0, 10) || 0;
  const brandid = parseInt(req.query.brandid || 0, 10) || 0;
  const stockStatus = String(req.query.stockStatus || 'all').toLowerCase();
  const createdFrom = String(req.query.createdFrom || '').trim();
  const createdTo = String(req.query.createdTo || '').trim();

  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || 25, 10) || 25));
  const offset = (page - 1) * limit;
  // groupBy=product (Product List): page and count products; each comes with all its matching variants.
  const byProduct = String(req.query.groupBy || '') === 'product';

  let where = 'mp.companyid = @pmid';
  if (statusFilter === 'approved') where += ' AND COALESCE(sp.isverified, 0) = 1';
  else if (statusFilter === 'pending') where += ' AND COALESCE(sp.isverified, 0) = 0';
  else if (statusFilter === 'rejected') where += ' AND COALESCE(sp.isverified, 0) = 2';
  else if (statusFilter === 'deleted') where += ` AND COALESCE(sp.isverified, 0) = ${PRODUCT_DELETED}`;
  else if (!includeDeleted) where += ` AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}`;

  if (mprid > 0) where += ' AND mp.mprid = @mprid';
  if (brandid > 0) where += ' AND mp.brandid = @brandid';
  if (uploadId > 0) where += ' AND sp.sprid IN (SELECT sprid FROM commerza_product_meta WHERE upload_id = @uploadId)';
  if (fileOnly) where += FILE_SCOPE;
  if (gmid > 0) where += ' AND pc.gmid = @gmid';
  if (catid > 0) where += ' AND mp.catid = @catid';
  if (subcatid > 0) where += ' AND mp.subcategoryid = @subcatid';

  if (stockStatus === 'in_stock') where += ' AND COALESCE(sp.stocknet, sp.qty, 0) > 0';
  else if (stockStatus === 'low_stock') where += ' AND COALESCE(sp.stocknet, sp.qty, 0) > 0 AND COALESCE(sp.stocknet, sp.qty, 0) <= 10';
  else if (stockStatus === 'out_of_stock') where += ' AND COALESCE(sp.stocknet, sp.qty, 0) <= 0';

  if (createdFrom) where += ' AND mp.createddate::date >= @createdFrom::date';
  if (createdTo) where += ' AND mp.createddate::date <= @createdTo::date';

  if (search) {
    where += ` AND (
      mp.producttitle ILIKE @q OR sp.subprcode ILIKE @q OR mp.productcode ILIKE @q
      OR sp.prskucode ILIKE @q OR sp.color ILIKE @q OR sp.size ILIKE @q
      OR pc.catname ILIKE @q OR sc.scatname ILIKE @q OR br.name ILIKE @q
    )`;
  }

  const params = {
    pmid,
    mprid,
    brandid,
    uploadId,
    gmid,
    catid,
    subcatid,
    createdFrom: createdFrom || null,
    createdTo: createdTo || null,
    q: `%${search}%`,
    limit,
    offset,
  };

  const FILTER_FROM = `FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     LEFT JOIN product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid`;
  let listWhere = where;
  let listPaging = 'LIMIT @limit OFFSET @offset';
  if (byProduct) {
    const pageMprids = (await db.query(
      DB,
      `SELECT sp.mprid ${FILTER_FROM} WHERE ${where} GROUP BY sp.mprid ORDER BY sp.mprid DESC LIMIT @limit OFFSET @offset`,
      params
    )).map((r) => Number(r.mprid));
    params.pageMprids = pageMprids;
    listWhere = `${where} AND sp.mprid = ANY(@pageMprids::bigint[])`;
    listPaging = 'LIMIT 5000';
  }

  const total = Number(await db.scalar(
    DB,
    `SELECT ${byProduct ? 'COUNT(DISTINCT sp.mprid)' : 'COUNT(*)'}::int
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     LEFT JOIN product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid
     WHERE ${where}`,
    params
  ) || 0);

  const products = await db.query(
    DB,
    `SELECT sp.sprid, sp.subprcode, sp.prskucode, sp.mprid, mp.producttitle, mp.productcode,
            mp.catid, mp.subcategoryid, mp.brandid, COALESCE(br.name, '') AS brandname, pc.gmid, gm.groupname, pc.catname, sc.scatname,
            mp.shotdescription, mp.fulldescription, mp.keyfeatures,
            mp.minorderqty, mp.maxorderqty, mp.createddate, mp.modifydate,
            sp.qty, sp.unit, sp.color, sp.color_hex, sp.size, sp.stockin, sp.stockout, sp.stocknet,
            sp.isoutofstock, sp.productimages, sp.actualprice, sp.sellmrp, sp.dap,
            sp.discountpercentage, sp.isallowcoupon, sp.cashondelivery, sp.shippingcharges, sp.replacementday,
            sp.procurementsla, sp.specification, sp.manufacturerdetails,
            sp.isactive, sp.seller_off, sp.isverified,
            -- Offer (lib/productOffers): Edit Product shows and changes it.
            sp.offer_type, sp.offer_value::float AS offer_value, sp.offer_start_at, sp.offer_end_at,
            to_char(sp.offer_daily_start, 'HH24:MI') AS offer_daily_start, to_char(sp.offer_daily_end, 'HH24:MI') AS offer_daily_end,
            -- Names the panel's list pages read (Upload History, Stock Management, Affiliate Products).
            COALESCE(NULLIF(sp.dap, 0), NULLIF(sp.actualprice, 0), sp.sellmrp, 0) AS sellingprice,
            COALESCE(NULLIF(sp.prskucode, ''), sp.subprcode) AS skucode,
            COALESCE(sp.stocknet, 0) AS stock,
            COALESCE(sp.weight_kg, pm_meta.weight_kg) AS weight_kg,
            COALESCE(sp.length_cms, pm_meta.length_cm) AS length_cm,
            COALESCE(sp.breadth_cms, pm_meta.breadth_cm) AS breadth_cm,
            COALESCE(sp.height_cms, pm_meta.height_cm) AS height_cm,
            COALESCE(NULLIF(sp.hsn, ''), pm_meta.hsn_code) AS hsn_code,
            COALESCE(pm_meta.discount_type, 'percentage') AS discount_type,
            COALESCE(pm_meta.discount_value, sp.discountpercentage, 0) AS discount_value,
            COALESCE(pm_meta.manufacture_date, '') AS manufacture_date,
            COALESCE(pm_meta.expiry_date, '') AS expiry_date,
            COALESCE(pm_meta.batch_no, '') AS batch_no,
            COALESCE(pm_meta.shelf_life, '') AS shelf_life,
            COALESCE(pm_meta.country_of_origin, '') AS country_of_origin,
            COALESCE(pm_meta.warranty_period, '') AS warranty_period,
            COALESCE(pm_meta.variant_name, '') AS variant_name,
            COALESCE(pm_meta.model_name, '') AS model_name,
            COALESCE(pm_meta.model_number, '') AS model_number,
            COALESCE(pm_meta.whats_in_box, '') AS whats_in_box,
            COALESCE(pm_meta.cashback_points, 0)::float AS cashback_points,
            pm_meta.gst_rate::float AS gst_rate,
            COALESCE(pm_meta.sell_online, true) AS sell_online,
            COALESCE(NULLIF(sp.rejectremark, ''), pm_meta.reject_remark) AS reject_remark
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     LEFT JOIN tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
     LEFT JOIN product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid
     LEFT JOIN commerza_product_meta pm_meta ON pm_meta.sprid = sp.sprid
     WHERE ${listWhere}
     ORDER BY mp.mprid DESC, sp.sprid DESC
     ${listPaging}`,
    params
  );

  const sprids = products.map((p) => p.sprid);
  let attrsBySprid = {};
  if (sprids.length > 0) {
    const attrs = await db.query(
      DB,
      'SELECT sprid, title, value FROM ims_masterproductattribute WHERE sprid = ANY(@sprids::bigint[]) ORDER BY position ASC, mpaid ASC',
      { sprids }
    );
    for (const a of attrs) {
      if (!attrsBySprid[a.sprid]) attrsBySprid[a.sprid] = [];
      attrsBySprid[a.sprid].push({ title: a.title, value: a.value });
    }
  }

  const enriched = products.map((p) => {
    const imgs = String(p.productimages || '').split('^').filter(Boolean);
    return {
      ...p,
      stock: Number(p.stocknet ?? p.qty ?? 0),
      thumbnail: imgs[0] || '',
      gallery: imgs,
      attributes: attrsBySprid[p.sprid] || [],
    };
  });

  const countRow = await db.queryOne(
    DB,
    `SELECT COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED})::int AS all,
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 1)::int AS approved,
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 0)::int AS pending,
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 2)::int AS rejected,
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = ${PRODUCT_DELETED})::int AS deleted,
            -- Main On / Off switch: approved variants on the website, and those the seller turned off.
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 1 AND COALESCE(sp.isactive, true))::int AS live,
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = 1 AND NOT COALESCE(sp.isactive, true) AND sp.seller_off)::int AS seller_off
     FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE mp.companyid = @pmid${fileOnly ? FILE_SCOPE : ''}`,
    { pmid }
  );

  // Price / offer changes still waiting for admin (the live price stays until then).
  const pending = await priceRequests.pendingBySprid(enriched.map((p) => Number(p.sprid))).catch(() => new Map());
  for (const p of enriched) {
    const w = pending.get(Number(p.sprid));
    p.pending_price_change = w?.price || null;
    p.pending_offer_change = w?.offer || null;
  }

  res.json({
    status: 'true',
    products: enriched,
    statusCounts: countRow || { all: 0, approved: 0, pending: 0, rejected: 0, deleted: 0 },
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
    groupedBy: byProduct ? 'product' : undefined,
  });
}));


/**
 * Text fields of a product and the most the database columns hold (ims_masterproduct, ims_subproduct,
 * commerza_product_meta, ims_masterproductattribute). Checked before saving, so the seller is told which field is too
 * long instead of the database's "value too long for type character varying(300)".
 */
const MASTER_TEXT_LIMITS = [
  ['productTitle', 'Product title', 300],
  ['shortDescription', 'Short description', 2000],
  ['keyFeatures', 'Key features', 2000],
];
const VARIANT_TEXT_LIMITS = [
  ['variantName', 'Variant name', 120],
  ['color', 'Colour name', 50],
  ['colorHex', 'Colour code', 20],
  ['size', 'Size', 50],
  ['unit', 'Unit', 50],
  ['skuCode', 'SKU', 50],
  ['hsnCode', 'HSN code', 40],
  ['manufacturerDetails', 'Manufacturer details', 200],
  ['manufactureDate', 'Manufacture date', 30],
  ['expiryDate', 'Expiry date', 30],
  ['batchNo', 'Batch number', 80],
  ['shelfLife', 'Shelf life', 80],
  ['countryOfOrigin', 'Country of origin', 80],
  ['warrantyPeriod', 'Warranty period', 80],
  ['modelName', 'Model name', 120],
  ['modelNumber', 'Model number', 120],
];
/** '' or what to fix, e.g. "Variant 2 (Blue · M): Colour name is too long: 63 characters (at most 50)." */
function textLengthProblem(obj, limits, where = '') {
  if (!obj || typeof obj !== 'object') return '';
  for (const [key, label, max] of limits) {
    const v = obj[key];
    if (v === undefined || v === null) continue;
    const n = String(v).trim().length;
    if (n > max) return `${where ? `${where}: ` : ''}${label} is too long: ${n} characters (at most ${max}). Please shorten it.`;
  }
  return '';
}
function attributesLengthProblem(attrs, where = '') {
  if (!Array.isArray(attrs)) return '';
  for (const a of attrs) {
    const t = String(a?.title ?? '').trim();
    const val = String(a?.value ?? '').trim();
    if (t.length > 200) return `${where ? `${where}: ` : ''}Attribute name "${t.slice(0, 30)}…" is too long: ${t.length} characters (at most 200).`;
    if (val.length > 200) return `${where ? `${where}: ` : ''}Value of "${t || 'attribute'}" is too long: ${val.length} characters (at most 200).`;
  }
  return '';
}
const variantWhere = (v, i) => `Variant ${i + 1}${[v?.color, v?.size].filter(Boolean).length ? ` (${[v.color, v.size].filter(Boolean).join(' · ')})` : ''}`;

async function insertVariantTx(t, { mprid, pmid, productCode, catid, subcatid, v, index }) {
  // These tables take MAX(id) + 1 (no sequence): hold one lock for the rest of the transaction so two shops adding or
  // importing products at the same time cannot get the same new id (the lock is re-entrant inside a transaction).
  await t.exec("SELECT pg_advisory_xact_lock(hashtext('ims_product_ids'))");
  const nextSprid = await t.scalar('SELECT COALESCE(MAX(sprid), 0) + 1 FROM ims_subproduct');
  const subPrCode = v.skuCode || `${productCode}-V${index + 1}`;
  const stock = Math.max(0, parseInt(v.stock ?? 0, 10) || 0);
  const mrp = Number(v.sellMrp);
  const discountType = v.discountType === 'fixed' ? 'fixed' : 'percentage';
  let discountValue = Number(v.discountValue ?? 0);
  let price = v.sellingPrice !== undefined && v.sellingPrice !== '' ? Number(v.sellingPrice) : mrp;
  if (discountValue > 0 && (v.sellingPrice === undefined || v.sellingPrice === '' || v.sellingPrice === null)) {
    price = discountType === 'fixed'
      ? Math.max(0, Number((mrp - discountValue).toFixed(2)))
      : Math.max(0, Number((mrp * (1 - discountValue / 100)).toFixed(2)));
  } else if (mrp > 0 && price <= mrp && !discountValue) {
    discountValue = Number((((mrp - price) / mrp) * 100).toFixed(2));
  }
  const discountPct = mrp > 0 && price <= mrp ? Number((((mrp - price) / mrp) * 100).toFixed(2)) : 0;
  const imagesStr = buildImagesString(v.thumbnailUrl, v.galleryImages, v.productImages);
  // Optional, 0 when left empty; must be a number when given.
  const cashbackPoints = sharePoints.parseCashbackPoints(v.cashbackPoints, {
    label: `Variant ${index + 1}: cashback points`,
  });
  // HSN is required; the GST rate comes from it (never from the request).
  const gst = gstRates.resolveGst(v.hsnCode, price);

  await t.query(
    `INSERT INTO ims_subproduct (
       sprid, subprcode, prskucode, mprid, qty, unit, color, color_hex, size,
       stockin, stockout, stocknet, isoutofstock, productimages,
       actualprice, sellmrp, dap, discountpercentage, isallowcoupon,
       cashondelivery, shippingcharges, replacementday, procurementsla,
       weight_kg, length_cms, breadth_cms, height_cms, hsn,
       specification, manufacturerdetails, createddate, modifydate,
       isactive, isverified
     ) VALUES (
       @sprid, @subPrCode, @subPrCode, @mprid, @stock, @unit, @color, @colorHex, @size,
       @stock, 0, @stock, @outOfStock, @images,
       @sellingPrice, @sellMrp, @sellingPrice, @discountPct, @allowCoupon,
       @cod, @shipping, @replacementDay, @sla,
       @w, @l, @br, @h, @hsn,
       @spec, @mfg, NOW(), NOW(),
       false, 0
     )`,
    {
      sprid: nextSprid,
      subPrCode,
      mprid,
      stock,
      unit: String(v.unit || 'pcs'),
      color: String(v.color || ''),
      colorHex: String(v.colorHex || v.color_hex || ''),
      size: String(v.size || ''),
      outOfStock: stock <= 0,
      images: imagesStr,
      sellingPrice: price,
      sellMrp: mrp,
      discountPct,
      allowCoupon: v.isAllowCoupon !== undefined ? Boolean(v.isAllowCoupon) : true,
      cod: v.cashOnDelivery !== undefined ? Boolean(v.cashOnDelivery) : true,
      shipping: Number(v.shippingCharges ?? 0),
      replacementDay: parseInt(v.replacementDay ?? 7, 10),
      sla: parseInt(v.procurementSla ?? 2, 10),
      w: Number(v.weightKg ?? 0.5),
      l: Number(v.lengthCm ?? 15),
      br: Number(v.breadthCm ?? 15),
      h: Number(v.heightCm ?? 10),
      hsn: gst.hsn,
      spec: String(v.specification || ''),
      mfg: String(v.manufacturerDetails || ''),
    }
  );

  await t.query(
    `INSERT INTO commerza_product_meta (
       sprid, pmid, weight_kg, length_cm, breadth_cm, height_cm, hsn_code, discount_type, discount_value,
       manufacture_date, expiry_date, batch_no, shelf_life, country_of_origin, warranty_period, model_name, model_number, whats_in_box,
       cashback_points, gst_rate, variant_name, sell_online
     )
     VALUES (@sprid, @pmid, @w, @l, @br, @h, @hsn, @dType, @dVal, @mfgDate, @expDate, @batchNo, @shelfLife, @origin, @warranty, @modelName, @modelNo, @box,
       @cashbackPoints, @gstRate, @variantName, @sellOnline)`,
    {
      sprid: nextSprid,
      pmid,
      w: Number(v.weightKg ?? 0.5),
      l: Number(v.lengthCm ?? 15),
      br: Number(v.breadthCm ?? 15),
      h: Number(v.heightCm ?? 10),
      hsn: gst.hsn,
      gstRate: gst.rate,
      dType: discountType,
      dVal: discountValue,
      mfgDate: String(v.manufactureDate || ''),
      expDate: String(v.expiryDate || ''),
      batchNo: String(v.batchNo || ''),
      shelfLife: String(v.shelfLife || ''),
      origin: String(v.countryOfOrigin || ''),
      warranty: String(v.warrantyPeriod || ''),
      modelName: String(v.modelName || ''),
      modelNo: String(v.modelNumber || ''),
      box: String(v.whatsInBox || ''),
      variantName: String(v.variantName || '').trim(),
      sellOnline: v.sellOnline !== false,
      cashbackPoints,
    }
  );

  if (Array.isArray(v.attributes)) {
    let pos = 1;
    for (const attr of v.attributes) {
      if (!attr?.title || !attr?.value) continue;
      const nextMpaid = await t.scalar('SELECT COALESCE(MAX(mpaid), 0) + 1 FROM ims_masterproductattribute');
      await t.query(
        `INSERT INTO ims_masterproductattribute (mpaid, sprid, title, value, showongrid, position, isactive, catid, subcatid)
         VALUES (@mpaid, @sprid, @title, @value, true, @pos, true, @catid, @subcatid)`,
        {
          mpaid: nextMpaid,
          sprid: nextSprid,
          title: String(attr.title).trim(),
          value: String(attr.value).trim(),
          pos: pos++,
          catid,
          subcatid,
        }
      );
    }
  }

  return Number(nextSprid);
}

/** Inserts the ims_masterproduct row (Add Product and File Upload Product). */
async function insertMasterProductTx(t, { pmid, plid, b }) {
  // These tables take MAX(id) + 1 (no sequence): hold one lock for the rest of the transaction so two shops adding or
  // importing products at the same time cannot get the same new id (the lock is re-entrant inside a transaction).
  await t.exec("SELECT pg_advisory_xact_lock(hashtext('ims_product_ids'))");
  const mprid = await t.scalar('SELECT COALESCE(MAX(mprid), 0) + 1 FROM ims_masterproduct');
  const productCode = b.productCode || `CMZ-${pmid}-${mprid}`;
  const catid = parseInt(b.catid || 1, 10);
  const subcatid = parseInt(b.subcatid || 0, 10);
  const brandid = parseInt(b.brandid || 0, 10) || 0;

  await t.query(
    `INSERT INTO ims_masterproduct (
       mprid, productcode, maincategoryid, subcategoryid, brandid, producttitle,
       shotdescription, fulldescription, minorderqty, maxorderqty, paymode,
       companyid, branchid, createddate, modifydate, catid, keyfeatures
     ) VALUES (
       @mprid, @productCode, @catid, @subcatid, @brandid, @title,
       @shortDesc, @fullDesc, @minQty, @maxQty, 'ALL',
       @pmid, @plid, NOW(), NOW(), @catid, @keyFeatures
     )`,
    {
      mprid,
      productCode,
      catid,
      subcatid,
      brandid,
      title: String(b.productTitle).trim(),
      shortDesc: String(b.shortDescription || ''),
      fullDesc: String(b.fullDescription || ''),
      minQty: parseInt(b.minOrderQty || 1, 10),
      maxQty: parseInt(b.maxOrderQty || 50, 10),
      pmid,
      plid,
      keyFeatures: String(b.keyFeatures || ''),
    }
  );
  return { mprid: Number(mprid), productCode, catid, subcatid };
}

/** Online / offline is chosen for the whole product: every variant gets the same. */
async function setSellOnlineTx(t, { mprid, pmid, sellOnline }) {
  await t.query(
    `INSERT INTO commerza_product_meta (sprid, pmid, sell_online)
     SELECT sprid, @pmid, @sellOnline FROM ims_subproduct WHERE mprid = @mprid
     ON CONFLICT (sprid) DO UPDATE SET sell_online = EXCLUDED.sell_online`,
    { mprid, pmid, sellOnline }
  );
}

router.post('/api/partner/products', ...guard, requireApprovedSubscription, requireKycForNewProducts, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const plid = Number(req.user.plid);
  const b = req.body || {};

  const variantsInput = Array.isArray(b.variants) && b.variants.length > 0 ? b.variants : [b];

  const tooLong = textLengthProblem(b, MASTER_TEXT_LIMITS)
    || textLengthProblem(b, VARIANT_TEXT_LIMITS)
    || attributesLengthProblem(b.attributes)
    || variantsInput.map((v, i) => textLengthProblem(v, VARIANT_TEXT_LIMITS, variantWhere(v, i)) || attributesLengthProblem(v?.attributes, variantWhere(v, i))).find(Boolean);
  if (tooLong) return res.status(400).json({ status: 'false', code: 'TEXT_TOO_LONG', message: tooLong });

  // Saving the Add Product form twice (double click, or Submit again after it was saved) made the same product twice.
  const sameTitle = String(b.productTitle || '').trim();
  if (sameTitle && b.allowDuplicate !== true) {
    const twin = await db.queryOne(
      DB,
      `SELECT mp.mprid FROM ims_masterproduct mp
       WHERE mp.companyid = @pmid AND lower(trim(mp.producttitle)) = lower(@title)
         AND mp.createddate > NOW() - INTERVAL '10 minutes'
         AND EXISTS (SELECT 1 FROM ims_subproduct sp WHERE sp.mprid = mp.mprid AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED})
       LIMIT 1`,
      { pmid, title: sameTitle }
    );
    if (twin) {
      return res.status(409).json({
        status: 'false', code: 'DUPLICATE_PRODUCT', mprid: Number(twin.mprid),
        message: `"${sameTitle}" was already added a few minutes ago. Open it from Product List to change it, or add a new variant there.`,
      });
    }
  }

  // One product, however many variants it has.
  if (req.subscriptionState.usedProducts + 1 > req.subscriptionState.maxProducts) {
    return res.status(403).json({
      status: 'false',
      code: 'PLAN_LIMIT_REACHED',
      message: `Your current plan allows up to ${req.subscriptionState.maxProducts} products. Upgrade your plan to add more.`,
    });
  }

  if (!b.productTitle || variantsInput.some((v) => v.sellMrp === undefined || (v.sellingPrice === undefined && v.discountValue === undefined))) {
    return res.status(400).json({ status: 'false', message: 'productTitle and variant sellMrp / sellingPrice (or discountValue) are required' });
  }
  const invalidReturn = variantsInput.some((v) => {
    const rd = v.replacementDay ?? b.replacementDay;
    return rd !== undefined && rd !== null && rd !== '' && (parseInt(rd, 10) || 0) < 7;
  });
  if (invalidReturn) {
    return res.status(400).json({ status: 'false', message: 'Return / Replacement days must be at least 7 days' });
  }
  // Cashback points are optional; refuse anything that is not a number before saving.
  try {
    variantsInput.forEach((v, i) => {
      const cp = sharePoints.parseCashbackPoints(v.cashbackPoints, { label: `Variant ${i + 1}: cashback points` });
      sharePoints.assertCashbackWithinMrp(cp, v.sellMrp, `Variant ${i + 1}: cashback points`);
      gstRates.resolveGst(v.hsnCode ?? b.hsnCode, v.sellingPrice ?? v.sellMrp, variantsInput.length > 1 ? `Variant ${i + 1}: HSN code` : 'HSN code');
    });
  } catch (e) {
    return res.status(400).json({ status: 'false', message: e.message });
  }

  const { storeType } = req.subscriptionState;
  const sell = sellOnlineOfNew(storeType, b.sellOnline);
  if (sell.error) return res.status(400).json({ status: 'false', code: 'SELL_ONLINE_REQUIRED', message: sell.error });

  // Section 4 "Offer" (optional): % or ₹ off for a number of days, optionally a daily time window. Checked here,
  // applied to every variant once they are saved.
  let offer = null;
  if (b.offer) {
    const read = productOffers.readOffer(b.offer);
    if (read.error) return res.status(400).json({ status: 'false', message: `Offer: ${read.error}` });
    if (read.values.type === 'fixed') return res.status(400).json({ status: 'false', message: 'Offer: choose percentage or amount' });
    offer = read.values;
  }
  // A variant can have its own offer (variants[i].offer); it replaces the product offer for that variant.
  const variantOffers = [];
  for (let i = 0; i < variantsInput.length; i++) {
    const own = variantsInput[i]?.offer;
    if (!own) { variantOffers.push(null); continue; }
    const read = productOffers.readOffer(own);
    if (read.error) return res.status(400).json({ status: 'false', message: `Variant ${i + 1} offer: ${read.error}` });
    if (read.values.type === 'fixed') return res.status(400).json({ status: 'false', message: `Variant ${i + 1} offer: choose percentage or amount` });
    variantOffers.push(read.values);
  }

  // Section 3 "Bulk Details" (any seller): checked before anything is saved, then stored with the product as a
  // Bulk Seller Request for admin: b.bulk = one for the product; variants[i].bulk = that size's own (one request each,
  // named with its colour / size, each approved by admin with its own commission split).
  let bulkRegno = 0;
  const variantBulkName = (v) => [b.productTitle, v?.color, v?.size].map((x) => String(x || '').trim()).filter(Boolean).join(' · ');
  const hasVariantBulk = variantsInput.some((v) => v && v.bulk);
  if (b.bulk || hasVariantBulk) {
    await ensureBulkSchema();
    bulkRegno = await memberRegnoForPartner(pmid, Number(req.user.memberRegno || 0));
  }
  if (b.bulk) {
    const check = await readListing({ ...b.bulk, productName: b.productTitle, sprid: null }, pmid);
    if (check.error) return res.status(400).json({ status: 'false', message: `Bulk details: ${check.error}` });
  }
  for (let i = 0; i < variantsInput.length; i++) {
    const v = variantsInput[i];
    if (!v || !v.bulk) continue;
    const check = await readListing({ ...v.bulk, productName: variantBulkName(v), sprid: null }, pmid);
    if (check.error) return res.status(400).json({ status: 'false', message: `${variantWhere(v, i)} bulk details: ${check.error}` });
  }

  const created = await db.tx(DB, async (t) => {
    const { mprid: nextMprid, productCode, catid, subcatid } = await insertMasterProductTx(t, { pmid, plid, b });

    const sprids = [];
    for (let i = 0; i < variantsInput.length; i++) {
      const validUnit = await resolveValidUnit(catid, variantsInput[i].unit);
      const validSize = await resolveValidSize(catid, variantsInput[i].size);
      const v = {
        ...variantsInput[i],
        unit: validUnit,
        size: validSize,
        hsnCode: variantsInput[i].hsnCode ?? b.hsnCode,
        specification: variantsInput[i].specification ?? b.specification,
        manufacturerDetails: variantsInput[i].manufacturerDetails ?? b.manufacturerDetails,
        cashOnDelivery: variantsInput[i].cashOnDelivery ?? b.cashOnDelivery,
        shippingCharges: variantsInput[i].shippingCharges ?? b.shippingCharges,
        replacementDay: variantsInput[i].replacementDay ?? b.replacementDay,
        procurementSla: variantsInput[i].procurementSla ?? b.procurementSla,
        attributes: variantsInput[i].attributes ?? b.attributes,
        sellOnline: sell.online,
      };
      const sprid = await insertVariantTx(t, { mprid: nextMprid, pmid, productCode, catid, subcatid, v, index: i });
      sprids.push(sprid);
    }

    let bulkListingId = null;
    if (b.bulk) {
      const { error, values } = await readListing({
        ...b.bulk,
        productName: b.productTitle,
        description: b.bulk.description || b.shortDescription || '',
        imageUrl: variantsInput[0].thumbnailUrl || '',
        sprid: sprids[0],
      }, pmid, t);
      if (error) throw Object.assign(new Error(`Bulk details: ${error}`), { status: 400 });
      bulkListingId = Number((await insertListing(values, { pmid, regno: bulkRegno }, t)).id);
    }
    const variantBulkIds = [];
    for (let i = 0; i < variantsInput.length; i++) {
      const v = variantsInput[i];
      if (!v || !v.bulk) continue;
      const { error, values } = await readListing({
        ...v.bulk,
        productName: variantBulkName(v),
        description: v.bulk.description || b.shortDescription || '',
        imageUrl: v.thumbnailUrl || variantsInput[0].thumbnailUrl || '',
        sprid: sprids[i],
      }, pmid, t);
      if (error) throw Object.assign(new Error(`${variantWhere(v, i)} bulk details: ${error}`), { status: 400 });
      variantBulkIds.push(Number((await insertListing(values, { pmid, regno: bulkRegno }, t)).id));
    }

    const productWide = sprids.filter((_, i) => !variantOffers[i]);
    if (offer && productWide.length) await productOffers.applyOffer(t, productWide, offer);
    for (let i = 0; i < sprids.length; i++) {
      if (variantOffers[i]) await productOffers.applyOffer(t, [sprids[i]], variantOffers[i]);
    }

    return { mprid: Number(nextMprid), sprid: sprids[0], sprids, bulkListingId, variantBulkIds };
  });
  productNotifications.productSubmitted({ mprid: created.mprid });
  // One notification for the product, whichever of its sizes have bulk details.
  const bulkId = created.bulkListingId || created.variantBulkIds[0];
  if (bulkId) productNotifications.bulkRequested({ id: bulkId });

  const offerNote = offer
    ? ` Offer: ${offer.type === 'percent' ? `${offer.value}%` : `₹${offer.value}`} off for ${offer.days} day${offer.days === 1 ? '' : 's'} from ${offer.startDate}${offer.dailyStart ? `, ${productOffers.timeLabel(offer.dailyStart)} to ${productOffers.timeLabel(offer.dailyEnd)} each day` : ''}.`
    : '';
  res.status(201).json({
    status: 'true',
    message: (created.bulkListingId || created.variantBulkIds.length
      ? `Product with ${created.sprids.length} variant(s) and ${created.variantBulkIds.length ? `bulk details for ${created.variantBulkIds.length} size(s)` : 'its bulk details'} submitted for admin approval.`
      : `Product with ${created.sprids.length} variant(s) submitted for admin approval.`) + offerNote
      + (sell.online ? '' : storeType === STORE_TYPE.OFFLINE
        ? ' Your store type is Offline Store, so it will not show on the website.'
        : ' Saved as offline: it will not show on the website.'),
    ...created,
  });
}));

// ---- File Upload Product (Excel price list) ---------------------------------------
// 1. preview: the file is read into product rows (nothing saved) for the seller to check and edit.
// 2. import:  the rows the seller kept are saved like Add Product: one product per row, pending admin approval.
const FILE_IMPORT_MAX = 500;

/** One row per uploaded file; commerza_product_meta.upload_id links its products (src/lib/productFileUploads.js). */
const { ensureFileUploadSchema } = require('../lib/productFileUploads');

/**
 * Seller delete: marks the shop's products deleted (isverified = 3, inactive) and withdraws bulk listings made from
 * them. By sprids, or every product of one uploaded file (uploadId). Returns how many products were deleted.
 */
async function softDeleteProducts(pmid, opts = {}) {
  const ids = (opts.sprids || []).map((x) => parseInt(x, 10)).filter((n) => n > 0);
  if (!ids.length && !opts.uploadId) return 0;
  await Promise.all([ensureBulkSchema(), opts.uploadId ? ensureFileUploadSchema() : null]);
  return db.tx(DB, (t) => softDeleteProductsTx(t, pmid, opts));
}

/** Same as softDeleteProducts, inside the caller's transaction (schemas must be ready). */
async function softDeleteProductsTx(t, pmid, { sprids = [], uploadId = 0 } = {}) {
  const ids = sprids.map((x) => parseInt(x, 10)).filter((n) => n > 0);
  const rows = await t.query(
    `UPDATE ims_subproduct sp
     SET isverified = ${PRODUCT_DELETED}, isactive = false, modifydate = NOW()
     FROM ims_masterproduct mp
     WHERE sp.mprid = mp.mprid AND mp.companyid = @pmid
       AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}
       AND (sp.sprid = ANY(@ids::bigint[])
            OR (@uploadId > 0 AND sp.sprid IN (SELECT sprid FROM commerza_product_meta WHERE upload_id = @uploadId)))
     RETURNING sp.sprid`,
    { pmid, ids, uploadId: Number(uploadId) || 0 }
  );
  const deleted = rows.map((r) => Number(r.sprid));
  if (deleted.length) {
    await t.query('DELETE FROM dbo.commerza_bulk_listings WHERE pmid = @pmid AND sprid = ANY(@deleted::bigint[])', { pmid, deleted });
  }
  return deleted.length;
}

/** The shop's latest upload that is still live (not deleted / replaced), with how many of its products are live. */
async function lastLiveUpload(pmid, runner = null) {
  const sql = `SELECT u.id, u.file_name, u.created_at,
                      (SELECT COUNT(DISTINCT sp.mprid)::int FROM commerza_product_meta m JOIN ims_subproduct sp ON sp.sprid = m.sprid
                        WHERE m.upload_id = u.id AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}) AS live
               FROM dbo.commerza_product_file_uploads u
               WHERE u.pmid = @pmid AND u.deleted_at IS NULL
               ORDER BY u.id DESC LIMIT 1`;
  return runner ? runner.queryOne(sql, { pmid }) : db.queryOne(DB, sql, { pmid });
}

const receiveProductFile = (req, res, next) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
}).single('file')(req, res, (err) => {
  if (!err) return next();
  const message = err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 10 MB' : (err.message || 'Upload failed');
  return res.status(400).json({ status: 'false', message });
});

/** "Aloe Vera Face Wash" + "100 ml" → "Aloe Vera Face Wash 100 ml" (pack left out when the name already has it). */
function titleWithPack(name, pack) {
  const n = String(name || '').trim();
  const p = String(pack || '').trim();
  if (!p || n.toLowerCase().replace(/\s+/g, '').includes(p.toLowerCase().replace(/\s+/g, ''))) return n;
  return `${n} ${p}`;
}

async function activeCategories() {
  const [categories, subcategories] = await Promise.all([
    db.query(DB, 'SELECT catid, catname FROM product_category WHERE COALESCE(catactive, true) = true'),
    db.query(DB, 'SELECT scatid, scatname, catid FROM product_subcategory WHERE COALESCE(scatactive, true) = true'),
  ]);
  return { categories, subcategories };
}

router.post('/api/partner/products/file-upload/preview', ...guard, requireApprovedSubscription, requireKycForNewProducts, receiveProductFile, asyncHandler(async (req, res) => {
  if (!req.file || !req.file.buffer?.length) {
    return res.status(400).json({ status: 'false', message: 'Choose an Excel file (.xlsx or .xls)' });
  }
  await Promise.all([ensureCommerzaSchema(), ensureFileUploadSchema()]);
  const { kind, rows } = await readProductFile(req.file.originalname, req.file.buffer);
  const last = await lastLiveUpload(Number(req.user.pmid));
  const { categories, subcategories } = await activeCategories();
  const sizes = await db.query(DB, 'SELECT code, name FROM commerza_sizes WHERE is_active = true');
  const sizeCode = (s) => {
    const k = String(s || '').toLowerCase().replace(/\s+/g, '');
    return k ? (sizes.find((x) => [x.code, x.name].some((v) => String(v).toLowerCase().replace(/\s+/g, '') === k))?.code || '') : '';
  };

  const products = rows.map((r) => {
    const cat = suggestCategory(r.categoryText, categories, subcategories);
    const text = String(r.categoryText || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    // No HSN in the file: suggest one from the product name / category (the seller can change it).
    const fileHsn = String(r.hsn || '').trim();
    const autoHsn = fileHsn ? '' : suggestHsn(r.name, r.categoryText);
    return {
      ...r,
      hsn: fileHsn || autoHsn,
      hsnAuto: Boolean(autoHsn),
      title: titleWithPack(r.name, r.pack),
      size: sizeCode(r.size),
      catid: cat?.catid || 0,
      subcatid: cat?.subcatid || 0,
      // No matching subcategory: the file's category can be added as a new subcategory of the chosen category.
      newSubcategory: !cat?.subcatid && text.length >= 2 ? text : '',
      cashbackPoints: 0,
    };
  });

  res.json({
    status: 'true',
    storeType: req.subscriptionState.storeType,
    fileName: req.file.originalname,
    kind,
    products,
    message: products.length
      ? `Found ${products.length} product${products.length === 1 ? '' : 's'} in ${req.file.originalname}`
      : 'No product rows found. The file needs a table with a product name column and an MRP or price column.',
    maxRows: FILE_IMPORT_MAX,
    // The seller may choose to delete this file's products when uploading the new one (replaceLast).
    lastUpload: last ? { id: Number(last.id), fileName: last.file_name, createdAt: last.created_at, liveProducts: Number(last.live) } : null,
    remainingProducts: req.subscriptionState.remainingProducts,
    maxProducts: req.subscriptionState.maxProducts,
  });
}));

router.post('/api/partner/products/file-upload/import', ...guard, requireApprovedSubscription, requireKycForNewProducts, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const plid = Number(req.user.plid);
  const input = Array.isArray(req.body?.products) ? req.body.products : [];
  // Only when the seller ticks "Delete my last uploaded file": its products are deleted, then the new rows added.
  const replaceLast = req.body?.replaceLast === true;
  if (!input.length) return res.status(400).json({ status: 'false', message: 'Select at least one product to upload' });
  await Promise.all([ensureFileUploadSchema(), ensureBulkSchema()]);
  const last = replaceLast ? await lastLiveUpload(pmid) : null;
  if (input.length > FILE_IMPORT_MAX) {
    return res.status(400).json({ status: 'false', message: `Upload at most ${FILE_IMPORT_MAX} products at a time` });
  }
  const { maxProducts, storeType } = req.subscriptionState;
  // Products of the replaced file are deleted first, so they free plan room.
  const remainingProducts = req.subscriptionState.remainingProducts + (last ? Number(last.live) : 0);
  if (input.length > remainingProducts) {
    return res.status(403).json({
      status: 'false',
      code: 'PLAN_LIMIT_REACHED',
      message: `Your plan allows ${maxProducts} products and ${remainingProducts} are left. Untick some rows or upgrade your plan.`,
    });
  }

  const { categories, subcategories } = await activeCategories();
  const catIds = new Set(categories.map((c) => Number(c.catid)));
  const [units, sizes] = await Promise.all([
    db.query(DB, 'SELECT code, symbol FROM commerza_units WHERE is_active = true'),
    db.query(DB, 'SELECT code, name FROM commerza_sizes WHERE is_active = true'),
  ]);
  const unitCode = (u) => {
    const k = String(u || '').trim().toLowerCase();
    if (!k) return 'pcs';
    return units.find((x) => x.code.toLowerCase() === k || String(x.symbol).toLowerCase() === k)?.code || null;
  };
  const sizeCode = (s) => {
    const k = String(s || '').toLowerCase().replace(/\s+/g, '');
    return k ? (sizes.find((x) => [x.code, x.name].some((v) => String(v).toLowerCase().replace(/\s+/g, '') === k))?.code || '') : '';
  };
  const num = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));

  const errors = [];
  const rows = input.map((p, index) => {
    const row = p || {};
    const fail = (message) => { errors.push({ index, line: row.line ?? index + 1, message }); return null; };
    const title = String(row.title || row.name || '').replace(/\s+/g, ' ').trim();
    const catid = parseInt(row.catid, 10) || 0;
    const subcatid = parseInt(row.subcatid, 10) || 0;
    // A category from the file that is not in our list: added as a new subcategory of the chosen category.
    const newSubcategory = subcatid ? '' : String(row.newSubcategory || '').replace(/\s+/g, ' ').trim();
    const mrp = num(row.mrp);
    const price = num(row.sellingPrice);
    const stockMissing = row.stock === '' || row.stock === null || row.stock === undefined || String(row.stock).trim() === '';
    const stock = stockMissing ? NaN : Number(row.stock);
    const unit = unitCode(row.unit);
    if (title.length < 2 || title.length > 200) return fail('Product name must be 2 to 200 characters');
    if (!catIds.has(catid)) return fail('Choose a category');
    if (subcatid && !subcategories.some((s) => Number(s.scatid) === subcatid && Number(s.catid) === catid)) {
      return fail('The sub category does not belong to the chosen category');
    }
    if (newSubcategory && (newSubcategory.length < 2 || newSubcategory.length > 100)) {
      return fail('New subcategory name must be 2 to 100 characters');
    }
    if (!(mrp > 0)) return fail('MRP must be more than 0');
    if (!(price > 0)) return fail('Selling price must be more than 0');
    if (price > mrp) return fail('Selling price cannot be more than MRP');
    let cashbackPoints;
    try {
      cashbackPoints = sharePoints.parseCashbackPoints(row.cashbackPoints, { label: 'CP points' }); // empty = 0
      sharePoints.assertCashbackWithinMrp(cashbackPoints, mrp, 'CP points');
    } catch (e) {
      return fail(e.message);
    }
    if (stockMissing) return fail('Enter the stock');
    if (!Number.isInteger(stock) || stock < 1) return fail('Stock must be a whole number, 1 or more');
    if (!unit) return fail(`Unknown unit '${row.unit}'. Use one of: ${units.map((u) => u.code).join(', ')}`);
    const hsnCheck = gstRates.checkHsn(row.hsn);
    if (hsnCheck.error) return fail(hsnCheck.error);
    const sell = sellOnlineOfNew(storeType, row.sellOnline);
    if (sell.error) return fail('Choose Online: Y or N');
    // Optional offer: % off the selling price from a start date to an end date, optionally between two times each day.
    let offer = null;
    if (row.offer && String(row.offer.offerValue ?? '').trim() !== '') {
      if (!row.offer.endDate) return fail('Offer: choose the end date');
      const read = productOffers.readOffer({ ...row.offer, offerType: 'percent' });
      if (read.error) return fail(`Offer: ${read.error}`);
      offer = read.values;
    }
    return {
      offer,
      sellOnline: sell.online,
      title,
      catid,
      subcatid,
      newSubcategory,
      cashbackPoints,
      mrp: Number(mrp.toFixed(2)),
      price: Number(price.toFixed(2)),
      stock,
      unit,
      size: sizeCode(row.size),
      pack: String(row.pack || '').trim().slice(0, 100),
      sku: String(row.code || '').trim().slice(0, 50),
      brand: String(row.brand || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      description: String(row.description || '').trim().slice(0, 2000),
      hsn: hsnCheck.hsn,
    };
  });
  if (errors.length) {
    return res.status(400).json({
      status: 'false',
      message: `${errors.length} row${errors.length === 1 ? '' : 's'} need fixing before upload`,
      errors,
    });
  }

  const fileName = String(req.body?.fileName || '').trim().slice(0, 255) || 'Uploaded file';
  await ensureBrandSchema(); // created_by_pmid on brands this file creates
  const created = await db.tx(DB, async (t) => {
    const upload = await t.queryOne(
      'INSERT INTO dbo.commerza_product_file_uploads (pmid, file_name, product_count) VALUES (@pmid, @fileName, @n) RETURNING id',
      { pmid, fileName, n: rows.length }
    );
    const uploadId = Number(upload.id);

    let replaced = null;
    if (last) {
      // Locked so two uploads at once cannot both replace the same file.
      const still = await t.queryOne(
        'SELECT id FROM dbo.commerza_product_file_uploads WHERE id = @id AND deleted_at IS NULL FOR UPDATE',
        { id: last.id }
      );
      if (still) {
        const n = await softDeleteProductsTx(t, pmid, { uploadId: Number(last.id) });
        await t.query(
          'UPDATE dbo.commerza_product_file_uploads SET deleted_at = NOW(), replaced_by = @uploadId WHERE id = @id',
          { id: last.id, uploadId }
        );
        replaced = { id: Number(last.id), fileName: last.file_name, deletedProducts: n };
      }
    }
    const brandIds = new Map();
    const brandId = async (name, catid) => {
      if (name.length < 2) return 0;
      const key = `${catid}|${name.toLowerCase()}`;
      if (brandIds.has(key)) return brandIds.get(key);
      let brand = await t.queryOne(
        `SELECT id FROM dbo.commerza_brands
         WHERE lower(name) = lower(@name) AND (catid = @catid OR catid = 0)
         ORDER BY CASE WHEN catid = @catid THEN 0 ELSE 1 END LIMIT 1`,
        { name, catid }
      );
      if (!brand) {
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        brand = await t.queryOne(
          // A new brand from a seller's file waits for admin review (Admin → Brands) before the storefront lists it.
          `INSERT INTO dbo.commerza_brands (catid, name, slug, logo_url, is_active, created_by_pmid)
           VALUES (@catid, @name, @slug, '', false, @pmid) RETURNING id`,
          { catid, name, slug, pmid }
        );
      }
      brandIds.set(key, Number(brand.id));
      return Number(brand.id);
    };

    // New subcategories from the file: reused when the name already exists under the category (any case).
    const subIds = new Map();
    const newSubs = [];
    const subcategoryId = async (catid, name) => {
      const key = `${catid}|${name.toLowerCase()}`;
      if (subIds.has(key)) return subIds.get(key);
      let sub = await t.queryOne(
        'SELECT scatid FROM product_subcategory WHERE catid = @catid AND lower(trim(scatname)) = lower(@name) AND COALESCE(scatactive, true) = true ORDER BY scatid LIMIT 1',
        { catid, name }
      );
      if (!sub) {
        await t.exec("SELECT pg_advisory_xact_lock(hashtext('product_subcategory_ids'))");
        sub = await t.queryOne(
          `INSERT INTO product_subcategory (scatid, scatname, scatactive, catid)
           VALUES ((SELECT COALESCE(MAX(scatid), 0) + 1 FROM product_subcategory), @name, true, @catid) RETURNING scatid`,
          { catid, name }
        );
        newSubs.push(name);
      }
      subIds.set(key, Number(sub.scatid));
      return Number(sub.scatid);
    };

    const out = [];
    for (const r of rows) {
      if (!r.subcatid && r.newSubcategory) r.subcatid = await subcategoryId(r.catid, r.newSubcategory);
      const b = {
        productTitle: r.title,
        catid: r.catid,
        subcatid: r.subcatid,
        brandid: await brandId(r.brand, r.catid),
        shortDescription: r.description,
      };
      const { mprid, productCode } = await insertMasterProductTx(t, { pmid, plid, b });
      const sprid = await insertVariantTx(t, {
        mprid,
        pmid,
        productCode,
        catid: r.catid,
        subcatid: r.subcatid,
        index: 0,
        v: {
          sellMrp: r.mrp,
          sellingPrice: r.price,
          stock: r.stock,
          unit: r.unit,
          size: r.size,
          skuCode: r.sku,
          hsnCode: r.hsn,
          cashbackPoints: r.cashbackPoints,
          sellOnline: r.sellOnline,
          attributes: r.pack ? [{ title: 'Pack Size', value: r.pack }] : [],
        },
      });
      await t.query('UPDATE commerza_product_meta SET upload_id = @uploadId WHERE sprid = @sprid', { uploadId, sprid });
      // Products from an Excel upload need no admin approval: approved and live at once (Add Product still waits).
      await t.query('UPDATE ims_subproduct SET isverified = 1, isactive = true WHERE sprid = @sprid', { sprid });
      if (r.offer) await productOffers.applyOffer(t, [sprid], r.offer);
      out.push({ mprid, sprid, title: r.title, sellOnline: r.sellOnline });
    }
    return { uploadId, products: out, replaced, newSubcategories: newSubs, offers: rows.filter((r) => r.offer).length };
  });
  productNotifications.productsImported({ pmid, uploadId: created.uploadId, count: created.products.length });
  // Live at once, so customers are told about the new products and their offers. Not new when the file replaces an earlier upload.
  await require('../lib/offerNotifications').announceOffers(
    created.products.filter((p) => p.sellOnline).map((p) => p.sprid),
    { newProducts: !created.replaced }
  );
  const offlineCount = created.products.filter((p) => !p.sellOnline).length;
  const uploaded = `${created.products.length} product${created.products.length === 1 ? '' : 's'} uploaded`;

  res.status(201).json({
    status: 'true',
    message: (!offlineCount ? `${uploaded} and live in your shop`
      : storeType === STORE_TYPE.OFFLINE ? `${uploaded}. Your store type is Offline Store, so they do not show on the website`
        : `${uploaded}: ${created.products.length - offlineCount} online (on the website), ${offlineCount} offline (not on the website)`)
      + (created.offers ? `. Offer set on ${created.offers} product${created.offers === 1 ? '' : 's'}` : '')
      + (created.newSubcategories.length ? `. New subcategor${created.newSubcategories.length === 1 ? 'y' : 'ies'} added: ${created.newSubcategories.join(', ')}` : '')
      + (created.replaced ? `. Replaced ${created.replaced.fileName}: its ${created.replaced.deletedProducts} product${created.replaced.deletedProducts === 1 ? '' : 's'} deleted` : ''),
    replaced: created.replaced,
    newSubcategories: created.newSubcategories,
    count: created.products.length,
    uploadId: created.uploadId,
    products: created.products,
  });
}));

/** The shop's uploaded files, newest first, with the QC status of their products. */
router.get('/api/partner/products/file-upload/history', ...guard, asyncHandler(async (req, res) => {
  await ensureFileUploadSchema();
  const pmid = Number(req.user.pmid);
  const uploads = await db.query(
    DB,
    `SELECT u.id, u.file_name, u.product_count, u.created_at, u.deleted_at, u.replaced_by,
            COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 0)::int AS pending,
            COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 1)::int AS approved,
            COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 2)::int AS rejected,
            COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = ${PRODUCT_DELETED})::int AS deleted
     FROM dbo.commerza_product_file_uploads u
     LEFT JOIN commerza_product_meta m ON m.upload_id = u.id
     LEFT JOIN ims_subproduct sp ON sp.sprid = m.sprid
     WHERE u.pmid = @pmid
     GROUP BY u.id
     ORDER BY u.id DESC
     LIMIT 100`,
    { pmid }
  );
  res.json({ status: 'true', uploads });
}));

/** Deletes an uploaded file: every product from it is marked deleted (gone from admin approval and the shop). */
router.delete('/api/partner/products/file-upload/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureFileUploadSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10) || 0;
  const upload = await db.queryOne(DB, 'SELECT id, deleted_at FROM dbo.commerza_product_file_uploads WHERE id = @id AND pmid = @pmid', { id, pmid });
  if (!upload) return res.status(404).json({ status: 'false', message: 'Uploaded file not found' });
  if (upload.deleted_at) return res.status(400).json({ status: 'false', message: 'This file is already deleted' });
  const n = await softDeleteProducts(pmid, { uploadId: id });
  await db.exec(DB, 'UPDATE dbo.commerza_product_file_uploads SET deleted_at = NOW() WHERE id = @id', { id });
  res.json({ status: 'true', message: `File deleted with its ${n} product${n === 1 ? '' : 's'}`, deleted: n });
}));

/** Online / offline sent when a product is changed: { online: true | false | null (keep) } or { error }. Only for Online & Offline shops. */
function sellOnlineChange(storeType, value) {
  if (storeType !== STORE_TYPE.BOTH || value === undefined || value === null) return { online: null };
  const online = parseSellOnline(value);
  return online === null ? { error: 'Choose Online or Offline for this product' } : { online };
}

router.post('/api/partner/products/:mprid/variants', ...guard, requireApprovedSubscription, requireKycForNewProducts, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const mprid = parseInt(req.params.mprid, 10);
  const v = req.body || {};
  const tooLong = textLengthProblem(v, VARIANT_TEXT_LIMITS) || attributesLengthProblem(v.attributes);
  if (tooLong) return res.status(400).json({ status: 'false', code: 'TEXT_TOO_LONG', message: tooLong });

  // A variant of a product already counted does not use plan room.

  try {
    sharePoints.assertCashbackWithinMrp(sharePoints.parseCashbackPoints(v.cashbackPoints), v.sellMrp);
  } catch (e) {
    return res.status(400).json({ status: 'false', message: e.message });
  }

  const master = await db.queryOne(DB, 'SELECT * FROM ims_masterproduct WHERE mprid = @mprid AND companyid = @pmid', { mprid, pmid });
  if (!master) return res.status(404).json({ status: 'false', message: 'Master product not found' });

  const existingCount = await db.scalar(DB, 'SELECT COUNT(*)::int FROM ims_subproduct WHERE mprid = @mprid', { mprid });
  // No HSN sent: use the one the product's other variants have.
  const hsnCode = String(v.hsnCode ?? '').trim()
    || await db.scalar(DB, "SELECT hsn FROM ims_subproduct WHERE mprid = @mprid AND COALESCE(hsn, '') <> '' ORDER BY sprid LIMIT 1", { mprid })
    || '';
  try {
    gstRates.resolveGst(hsnCode, v.sellingPrice ?? v.sellMrp);
  } catch (e) {
    return res.status(400).json({ status: 'false', message: e.message });
  }
  const validUnit = await resolveValidUnit(master.catid || 1, v.unit);
  const validSize = await resolveValidSize(master.catid || 1, v.size);
  const sell = sellOnlineChange(req.subscriptionState.storeType, v.sellOnline);
  if (sell.error) return res.status(400).json({ status: 'false', message: sell.error });
  // Not chosen now: the same as the product's other variants.
  const sellOnline = sell.online ?? await db.scalar(
    DB,
    `SELECT COALESCE(bool_or(COALESCE(m.sell_online, true)), true) FROM ims_subproduct sp
     LEFT JOIN commerza_product_meta m ON m.sprid = sp.sprid
     WHERE sp.mprid = @mprid AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}`,
    { mprid }
  );

  const sprid = await db.tx(DB, async (t) => {
    if (sell.online !== null) await setSellOnlineTx(t, { mprid, pmid, sellOnline });
    return insertVariantTx(t, {
      mprid,
      pmid,
      productCode: master.productcode,
      catid: master.catid || 1,
      subcatid: master.subcategoryid || 0,
      v: { ...v, hsnCode, unit: validUnit, size: validSize, sellOnline },
      index: Number(existingCount || 0),
    });
  });

  productNotifications.productSubmitted({ mprid });
  res.status(201).json({ status: 'true', message: 'Variant added and submitted for approval', mprid, sprid });
}));

router.put('/api/partner/products/:sprid', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await Promise.all([ensureCommerzaSchema(), priceRequests.ensurePriceRequestSchema()]);
  const pmid = Number(req.user.pmid);
  const sprid = parseInt(req.params.sprid, 10);
  const b = req.body || {};
  const tooLong = textLengthProblem(b, MASTER_TEXT_LIMITS) || textLengthProblem(b, VARIANT_TEXT_LIMITS) || attributesLengthProblem(b.attributes);
  if (tooLong) return res.status(400).json({ status: 'false', code: 'TEXT_TOO_LONG', message: tooLong });

  const existing = await db.queryOne(
    DB,
    `SELECT sp.sprid, sp.mprid, mp.catid, sp.sellmrp, sp.dap, sp.actualprice, COALESCE(sp.stocknet, sp.qty, 0) AS current_stock, COALESCE(sp.isverified, 0) AS isverified, COALESCE(NULLIF(sp.hsn, ''), m.hsn_code, '') AS hsn
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN commerza_product_meta m ON m.sprid = sp.sprid
     WHERE sp.sprid = @sprid AND mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}`,
    { sprid, pmid }
  );
  if (!existing) return res.status(404).json({ status: 'false', message: 'Product not found' });

  if (b.replacementDay !== undefined && b.replacementDay !== null && b.replacementDay !== '' && (parseInt(b.replacementDay, 10) || 0) < 7) {
    return res.status(400).json({ status: 'false', message: 'Return / Replacement days must be at least 7 days' });
  }
  // Not sent (or empty) keeps the stored cashback points.
  let cashbackPoints;
  try {
    cashbackPoints = sharePoints.parseCashbackPoints(b.cashbackPoints, { emptyAs: null });
    if (cashbackPoints !== null) {
      sharePoints.assertCashbackWithinMrp(cashbackPoints, b.sellMrp !== undefined ? b.sellMrp : existing.sellmrp);
    }
  } catch (e) {
    return res.status(400).json({ status: 'false', message: e.message });
  }

  // HSN: a sent one must be valid (it cannot be cleared). The GST rate is worked out again on every save, since
  // a new price can move apparel / footwear between slabs. Old products without an HSN keep no rate until one is set.
  let gst = null;
  const hsnIn = b.hsnCode !== undefined ? b.hsnCode : existing.hsn;
  if (b.hsnCode !== undefined || gstRates.checkHsn(existing.hsn).hsn) {
    try {
      gst = gstRates.resolveGst(hsnIn, b.sellingPrice ?? existing.dap ?? b.sellMrp ?? existing.sellmrp);
    } catch (e) {
      return res.status(400).json({ status: 'false', message: e.message });
    }
  }

  const validUnit = b.unit !== undefined ? await resolveValidUnit(b.catid ?? existing.catid, b.unit) : null;
  const validSize = b.size !== undefined ? await resolveValidSize(b.catid ?? existing.catid, b.size) : null;

  // A live (approved) variant keeps its price while a new MRP / selling price waits for admin (lib/productPriceRequests).
  // Everything else saves now. Not approved yet: the price is saved directly (admin sees it with the product).
  const wasApproved = Number(existing.isverified) === 1;
  const oldMrp = Number(existing.sellmrp || 0);
  const oldPrice = Number(Number(existing.actualprice) > 0 ? existing.actualprice : (existing.dap || existing.sellmrp || 0));
  const newMrp = b.sellMrp !== undefined && b.sellMrp !== null && b.sellMrp !== '' ? Number(b.sellMrp) : oldMrp;
  const newPrice = b.sellingPrice !== undefined && b.sellingPrice !== null && b.sellingPrice !== '' ? Number(b.sellingPrice) : oldPrice;
  const differs = (a, c) => Math.abs(Number(a) - Number(c)) >= 0.005;
  const priceChanged = differs(newMrp, oldMrp) || differs(newPrice, oldPrice);
  if (priceChanged && (!(newMrp > 0) || !(newPrice > 0) || newPrice > newMrp)) {
    return res.status(400).json({ status: 'false', message: 'Selling price must be more than 0 and not above the MRP' });
  }
  const holdPrice = wasApproved && priceChanged;
  const sell = sellOnlineChange(req.subscriptionState.storeType, b.sellOnline);
  if (sell.error) return res.status(400).json({ status: 'false', message: sell.error });
  const stockVal = b.stock !== undefined ? Math.max(0, parseInt(b.stock, 10) || 0) : null;

  await db.tx(DB, async (t) => {
    await t.query(
      `UPDATE ims_masterproduct
       SET producttitle = COALESCE(@title, producttitle),
           catid = COALESCE(@catid, catid),
           maincategoryid = COALESCE(@catid, maincategoryid),
           subcategoryid = COALESCE(@subcatid, subcategoryid),
           brandid = COALESCE(@brandid, brandid),
           shotdescription = COALESCE(@shortDesc, shotdescription),
           fulldescription = COALESCE(@fullDesc, fulldescription),
           keyfeatures = COALESCE(@keyFeatures, keyfeatures),
           modifydate = NOW()
       WHERE mprid = @mprid`,
      {
        mprid: existing.mprid,
        title: b.productTitle ?? null,
        catid: b.catid !== undefined ? parseInt(b.catid, 10) : null,
        subcatid: b.subcatid !== undefined ? parseInt(b.subcatid, 10) : null,
        brandid: b.brandid !== undefined ? (parseInt(b.brandid, 10) || 0) : null,
        shortDesc: b.shortDescription ?? null,
        fullDesc: b.fullDescription ?? null,
        keyFeatures: b.keyFeatures ?? null,
      }
    );

    const imagesStr = (b.thumbnailUrl !== undefined || Array.isArray(b.galleryImages))
      ? buildImagesString(b.thumbnailUrl, b.galleryImages, b.productImages)
      : (b.productImages ?? null);

    await t.query(
      `UPDATE ims_subproduct
       SET sellmrp = COALESCE(@sellMrp, sellmrp),
           -- A running % / ₹ offer is re-priced from the new selling price instead of being wiped.
           dap = CASE
                   WHEN @sellingPrice::numeric IS NULL THEN dap
                   WHEN offer_type = 'percent' AND offer_value > 0
                     THEN GREATEST(1, ROUND(@sellingPrice::numeric * (1 - offer_value / 100), 2))
                   WHEN offer_type = 'amount' AND offer_value > 0
                     THEN GREATEST(1, ROUND(@sellingPrice::numeric - offer_value, 2))
                   WHEN offer_type = 'fixed' THEN dap
                   ELSE @sellingPrice::numeric
                 END,
           actualprice = COALESCE(@sellingPrice, actualprice),
           unit = COALESCE(@unit, unit),
           color = COALESCE(@color, color),
           color_hex = COALESCE(@colorHex, color_hex),
           size = COALESCE(@size, size),
           productimages = COALESCE(@images, productimages),
           qty = COALESCE(@stock, qty),
           stocknet = COALESCE(@stock, stocknet),
           isoutofstock = CASE WHEN @stock IS NOT NULL THEN (@stock <= 0) ELSE isoutofstock END,
           cashondelivery = COALESCE(@cod, cashondelivery),
           shippingcharges = COALESCE(@shipping, shippingcharges),
           replacementday = COALESCE(@replacementDay, replacementday),
           procurementsla = COALESCE(@sla, procurementsla),
           specification = COALESCE(@spec, specification),
           hsn = COALESCE(@hsn, hsn),
           weight_kg = COALESCE(@w, weight_kg),
           length_cms = COALESCE(@l, length_cms),
           breadth_cms = COALESCE(@br, breadth_cms),
           height_cms = COALESCE(@h, height_cms),
           modifydate = NOW(),
           isverified = CASE WHEN COALESCE(isverified, 0) = 1 THEN 1 ELSE 0 END
       WHERE sprid = @sprid`,
      {
        sprid,
        // Held for admin: the live price stays as it is.
        sellMrp: !holdPrice && b.sellMrp !== undefined ? Number(b.sellMrp) : null,
        sellingPrice: !holdPrice && b.sellingPrice !== undefined ? Number(b.sellingPrice) : null,
        allowCoupon: b.isAllowCoupon !== undefined ? Boolean(b.isAllowCoupon) : null,
        unit: validUnit,
        color: b.color ?? null,
        colorHex: b.colorHex ?? b.color_hex ?? null,
        size: validSize,
        images: imagesStr,
        stock: stockVal,
        cod: b.cashOnDelivery !== undefined ? Boolean(b.cashOnDelivery) : null,
        shipping: b.shippingCharges !== undefined ? Number(b.shippingCharges) : null,
        replacementDay: b.replacementDay !== undefined ? parseInt(b.replacementDay, 10) : null,
        sla: b.procurementSla !== undefined ? parseInt(b.procurementSla, 10) : null,
        spec: b.specification ?? null,
        hsn: gst ? gst.hsn : null,
        w: b.weightKg !== undefined ? Number(b.weightKg) : null,
        l: b.lengthCm !== undefined ? Number(b.lengthCm) : null,
        br: b.breadthCm !== undefined ? Number(b.breadthCm) : null,
        h: b.heightCm !== undefined ? Number(b.heightCm) : null,
      }
    );

    if (Array.isArray(b.attributes)) {
      await t.query('DELETE FROM ims_masterproductattribute WHERE sprid = @sprid', { sprid });
      await t.exec("SELECT pg_advisory_xact_lock(hashtext('ims_product_ids'))"); // MAX(mpaid) + 1 below
      let pos = 1;
      for (const attr of b.attributes) {
        if (!attr?.title || !attr?.value) continue;
        const nextMpaid = await t.scalar('SELECT COALESCE(MAX(mpaid), 0) + 1 FROM ims_masterproductattribute');
        await t.query(
          `INSERT INTO ims_masterproductattribute (mpaid, sprid, title, value, showongrid, position, isactive, catid, subcatid)
           VALUES (@mpaid, @sprid, @title, @value, true, @pos, true, @catid, 0)`,
          { mpaid: nextMpaid, sprid, title: String(attr.title).trim(), value: String(attr.value).trim(), pos: pos++, catid: parseInt(b.catid || 1, 10) }
        );
      }
    }

    await t.query(
      `INSERT INTO commerza_product_meta (
         sprid, pmid, weight_kg, length_cm, breadth_cm, height_cm, hsn_code, reject_remark,
         manufacture_date, expiry_date, batch_no, shelf_life, country_of_origin, warranty_period, model_name, model_number, whats_in_box,
         cashback_points, gst_rate, variant_name, updated_at
       )
       VALUES (@sprid, @pmid, @w, @l, @br, @h, COALESCE(@hsn, ''), '',
         COALESCE(@mfgDate::text, ''), COALESCE(@expDate::text, ''), COALESCE(@batchNo::text, ''), COALESCE(@shelfLife::text, ''),
         COALESCE(@origin::text, ''), COALESCE(@warranty::text, ''), COALESCE(@modelName::text, ''), COALESCE(@modelNo::text, ''), COALESCE(@box::text, ''),
         COALESCE(@cashbackPoints::numeric, 0), @gstRate::numeric, COALESCE(@variantName::text, ''), NOW())
       ON CONFLICT (sprid) DO UPDATE SET
         weight_kg = COALESCE(@w, commerza_product_meta.weight_kg),
         length_cm = COALESCE(@l, commerza_product_meta.length_cm),
         breadth_cm = COALESCE(@br, commerza_product_meta.breadth_cm),
         height_cm = COALESCE(@h, commerza_product_meta.height_cm),
         manufacture_date = COALESCE(@mfgDate::text, commerza_product_meta.manufacture_date),
         expiry_date = COALESCE(@expDate::text, commerza_product_meta.expiry_date),
         batch_no = COALESCE(@batchNo::text, commerza_product_meta.batch_no),
         shelf_life = COALESCE(@shelfLife::text, commerza_product_meta.shelf_life),
         country_of_origin = COALESCE(@origin::text, commerza_product_meta.country_of_origin),
         warranty_period = COALESCE(@warranty::text, commerza_product_meta.warranty_period),
         model_name = COALESCE(@modelName::text, commerza_product_meta.model_name),
         model_number = COALESCE(@modelNo::text, commerza_product_meta.model_number),
         whats_in_box = COALESCE(@box::text, commerza_product_meta.whats_in_box),
         variant_name = COALESCE(@variantName::text, commerza_product_meta.variant_name),
         hsn_code = COALESCE(@hsn, commerza_product_meta.hsn_code),
         gst_rate = COALESCE(@gstRate::numeric, commerza_product_meta.gst_rate),
         cashback_points = COALESCE(@cashbackPoints::numeric, commerza_product_meta.cashback_points),
         reject_remark = '',
         updated_at = NOW()`,
      {
        sprid,
        pmid,
        w: b.weightKg !== undefined ? Number(b.weightKg) : 0.5,
        l: b.lengthCm !== undefined ? Number(b.lengthCm) : 15,
        br: b.breadthCm !== undefined ? Number(b.breadthCm) : 15,
        h: b.heightCm !== undefined ? Number(b.heightCm) : 10,
        hsn: gst ? gst.hsn : null,
        gstRate: gst ? gst.rate : null,
        // Not sent (null) = keep what is saved; an empty text clears it. Edit Product does not send all of these.
        mfgDate: b.manufactureDate ?? null,
        expDate: b.expiryDate ?? null,
        batchNo: b.batchNo ?? null,
        shelfLife: b.shelfLife ?? null,
        origin: b.countryOfOrigin ?? null,
        warranty: b.warrantyPeriod ?? null,
        modelName: b.modelName ?? null,
        modelNo: b.modelNumber ?? null,
        box: b.whatsInBox ?? null,
        variantName: b.variantName == null ? null : String(b.variantName).trim(),
        cashbackPoints,
      }
    );

    if (sell.online !== null) await setSellOnlineTx(t, { mprid: Number(existing.mprid), pmid, sellOnline: sell.online });

    if (holdPrice) {
      await priceRequests.submitPrice(t, { sprid, mprid: Number(existing.mprid), pmid, oldMrp, oldPrice, newMrp, newPrice });
    } else if (wasApproved) {
      // Back to the live price: a waiting price change is no longer wanted.
      await priceRequests.cancelPending(t, [sprid], 'price');
    }
  });

  if (stockVal !== null) productNotifications.stockChanged({ sprid, before: existing.current_stock, after: stockVal });
  // A rejected product that was edited waits for admin again.
  if (Number(existing.isverified) === 2) productNotifications.productSubmitted({ mprid: Number(existing.mprid) });

  res.json({
    status: 'true',
    priceChangePending: holdPrice,
    message: holdPrice
      ? `Product updated. The price change (MRP ₹${newMrp}, selling price ₹${newPrice}) is sent to admin; the current price stays live until admin approves it.`
      : wasApproved ? 'Product updated successfully' : 'Product updated and submitted for approval',
  });
}));

router.patch('/api/partner/products/:sprid/stock', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const sprid = parseInt(req.params.sprid, 10);
  const existing = await db.queryOne(
    DB,
    `SELECT sp.sprid, sp.mprid, COALESCE(sp.stocknet, sp.qty, 0) AS current_stock
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE sp.sprid = @sprid AND mp.companyid = @pmid
       AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}`,
    { sprid, pmid }
  );
  if (!existing) return res.status(404).json({ status: 'false', message: 'Product not found' });

  // Read again under lock: an order can sell some between loading the page and saving.
  const { currentStock, nextStock } = await db.tx(DB, async (t) => {
    const locked = await t.queryOne('SELECT COALESCE(stocknet, qty, 0) AS current_stock FROM ims_subproduct WHERE sprid = @sprid FOR UPDATE', { sprid });
    const currentStock = Number(locked.current_stock || 0);
    const hasDelta = req.body?.delta !== undefined && req.body?.delta !== null && req.body?.delta !== '';
    const deltaRaw = hasDelta ? parseInt(req.body.delta, 10) || 0 : null;
    const nextStock = deltaRaw !== null
      ? Math.max(0, currentStock + deltaRaw)
      : Math.max(0, parseInt(req.body?.stock ?? 0, 10) || 0);
    const diff = nextStock - currentStock;
    const addIn = diff > 0 ? diff : 0;
    const addOut = diff < 0 ? Math.abs(diff) : 0;
    await t.query(
      `UPDATE ims_subproduct
       SET qty = @nextStock,
           stocknet = @nextStock,
           stockin = COALESCE(stockin, 0) + @addIn,
           stockout = COALESCE(stockout, 0) + @addOut,
           isoutofstock = (@nextStock <= 0)
       WHERE sprid = @sprid`,
      { sprid, nextStock, addIn, addOut }
    );
    await t.query(
      'UPDATE ims_masterproduct SET modifydate = NOW() WHERE mprid = @mprid',
      { mprid: Number(existing.mprid) }
    );
    return { currentStock, nextStock };
  });
  productNotifications.stockChanged({ sprid, before: currentStock, after: nextStock });
  res.json({ status: 'true', message: 'Stock updated', stock: nextStock });
}));

/** Product List Online / Offline choice: { mprid, sellOnline }, for the whole product. Only for Online & Offline shops. */
router.patch('/api/partner/products/sell-online', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const mprid = parseInt(req.body?.mprid, 10) || 0;
  if (req.subscriptionState.storeType !== STORE_TYPE.BOTH) {
    return res.status(400).json({ status: 'false', message: 'Only an Online & Offline Store can choose this for each product. Change your store type in Shop Profile.' });
  }
  const online = parseSellOnline(req.body?.sellOnline);
  if (online === null) return res.status(400).json({ status: 'false', message: 'Choose Online or Offline for this product' });
  const own = await db.scalar(
    DB,
    `SELECT COUNT(*)::int FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE mp.mprid = @mprid AND mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}`,
    { mprid, pmid }
  );
  if (!Number(own)) return res.status(404).json({ status: 'false', message: 'Product not found' });
  await db.tx(DB, (t) => setSellOnlineTx(t, { mprid, pmid, sellOnline: online }));
  require('../lib/live').publishToShop(pmid, 'products.changed', {});
  res.json({ status: 'true', sellOnline: online, message: online ? 'Product is now online' : 'Product is now offline: sold only at your shop' });
}));

/**
 * Product List On / Off switch: { sprids, active }, or { all: true, active } for every product of the shop (main
 * switch). Off takes approved products off the website (list, search, product
 * page, offers, cart, checkout); they stay approved, so On puts them back without a new approval. Only what the seller
 * turned off can be turned on again: a product admin deactivated (seller_off = false) stays off.
 */
router.patch('/api/partner/products/active', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { active } = req.body || {};
  if (typeof active !== 'boolean') return res.status(400).json({ status: 'false', message: 'active must be true or false' });
  if (req.body.all === true) {
    const n = await db.exec(
      DB,
      `UPDATE ims_subproduct sp
       SET isactive = @active, seller_off = NOT @active
       FROM ims_masterproduct mp
       WHERE sp.mprid = mp.mprid AND mp.companyid = @pmid
         AND COALESCE(sp.isverified, 0) = 1
         AND COALESCE(sp.isactive, true) <> @active
         AND (NOT @active OR sp.seller_off)`,
      { pmid, active }
    );
    if (n) require('../lib/live').publishToShop(pmid, 'products.changed', {});
    return res.json({
      status: 'true',
      changed: n,
      message: active ? 'All your approved products are now shown on the website' : 'All your products are now hidden from the website',
    });
  }
  const sprids = [...new Set((Array.isArray(req.body.sprids) ? req.body.sprids : [])
    .map((x) => parseInt(x, 10)).filter((n) => n > 0))];
  if (!sprids.length) return res.status(400).json({ status: 'false', message: 'Select at least one product' });
  if (sprids.length > 500) return res.status(400).json({ status: 'false', message: 'Change at most 500 products at a time' });

  const changed = await db.query(
    DB,
    `UPDATE ims_subproduct sp
     SET isactive = @active, seller_off = NOT @active
     FROM ims_masterproduct mp
     WHERE sp.mprid = mp.mprid AND mp.companyid = @pmid
       AND sp.sprid = ANY(@sprids::bigint[])
       AND COALESCE(sp.isverified, 0) = 1
       AND COALESCE(sp.isactive, true) <> @active
       AND (NOT @active OR sp.seller_off)
     RETURNING sp.sprid`,
    { pmid, sprids, active }
  );
  // How many are now as asked (some may have been already); the rest are not approved, blocked by admin or not this shop's.
  const ok = Number(await db.scalar(
    DB,
    `SELECT COUNT(*)::int FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE mp.companyid = @pmid AND sp.sprid = ANY(@sprids::bigint[])
       AND COALESCE(sp.isverified, 0) = 1 AND COALESCE(sp.isactive, true) = @active`,
    { pmid, sprids, active }
  ) || 0);
  if (!ok) {
    return res.status(409).json({
      status: 'false',
      message: active ? 'Cannot turn on: not approved yet, or turned off by admin' : 'Only approved products can be turned off',
    });
  }
  if (changed.length) require('../lib/live').publishToShop(pmid, 'products.changed', {});
  const skipped = sprids.length - ok;
  res.json({
    status: 'true',
    changed: changed.length,
    skipped,
    message: `${ok} item${ok === 1 ? ' is' : 's are'} now ${active ? 'on: shown on the website' : 'off: hidden from the website'}`
      + (skipped ? `. ${skipped} not changed (not approved, or turned off by admin)` : ''),
  });
}));

/** Deletes several products in one go (Product List → tick rows → Delete selected). Soft delete, like one product. */
router.post('/api/partner/products/bulk-delete', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const sprids = (Array.isArray(req.body?.sprids) ? req.body.sprids : [])
    .map((x) => parseInt(x, 10)).filter((n) => n > 0);
  if (!sprids.length) return res.status(400).json({ status: 'false', message: 'Select at least one product to delete' });
  if (sprids.length > 500) return res.status(400).json({ status: 'false', message: 'Delete at most 500 products at a time' });
  const n = await softDeleteProducts(pmid, { sprids });
  if (!n) return res.status(404).json({ status: 'false', message: 'No matching products found (already deleted?)' });
  res.json({ status: 'true', message: `${n} product${n === 1 ? '' : 's'} deleted`, deleted: n });
}));

router.delete('/api/partner/products/:sprid', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const sprid = parseInt(req.params.sprid, 10);
  const n = await softDeleteProducts(pmid, { sprids: [sprid] });
  if (!n) return res.status(404).json({ status: 'false', message: 'Product not found or already deleted' });
  res.json({ status: 'true', message: 'Product deleted' });
}));

// ---- Partner Special Offer Products --------------------------------------------------------
// Seller's share code for product links (Product List share icon) and the cashback points earned through them.
router.get('/api/partner/share-points', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const points = await sharePoints.partnerSharePoints(pmid, { limit: req.query.limit });
  res.json({ status: 'true', shareCode: sharePoints.makePartnerShareCode(pmid), storefrontUrl: sharePoints.storefrontBaseUrl(), ...points });
}));

router.get('/api/partner/affiliate-bonus', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await sharePoints.revokeExpiredAffiliateBonuses();
  const pmid = Number(req.user.pmid);
  const search = String(req.query.search || '').trim();
  const statusFilter = String(req.query.status || '').trim().toUpperCase();
  const where = [
    'mp.companyid = @pmid',
    'COALESCE(sp.isactive, true) = true',
    'COALESCE(sp.isverified, 0) = 1',
  ];
  const params = { pmid };
  if (search) {
    where.push('(mp.producttitle ILIKE @like OR COALESCE(mp.productcode, \'\') ILIKE @like)');
    params.like = `%${search}%`;
  }
  const rows = await db.query(
    DB,
    `SELECT sp.sprid, mp.producttitle, mp.productcode, pc.catname,
            COALESCE(sp.actualprice, sp.sellmrp, 0) AS sale_price,
            sp.stocknet,
            ab.abpid, ab.bonus_type, ab.bonus_value, ab.redeem_after_days,
            UPPER(TRIM(COALESCE(ab.status, ''))) AS aff_status,
            COALESCE(ab.is_active, false) AS aff_active,
            COALESCE(ab.member_share_percent, 50) AS member_share_percent,
            COALESCE(ab.generation_share_percent, 40) AS generation_share_percent,
            ab.starts_on,
            ab.expires_on,
            COALESCE(ab.submitted_by_name, '') AS submitted_by_name,
            COALESCE(ab.submitted_by_login, '') AS submitted_by_login,
            COALESCE(ab.submitted_by_role, '') AS submitted_by_role,
            COALESCE(ab.remark, '') AS remark,
            ab.created_on, ab.updated_on,
            COALESCE(clk.clicks_count, 0) AS clicks_count,
            COALESCE(shp.shared_orders, 0) AS shared_orders,
            COALESCE(shp.sold_qty, 0) AS sold_qty,
            COALESCE(shp.total_offered, 0) AS total_offered,
            COALESCE(shp.pending_cp, 0) AS pending_cp,
            COALESCE(shp.credited_cp, 0) AS credited_cp
       FROM dbo.ims_subproduct sp
       JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN dbo.product_category pc ON pc.catid = mp.catid
       LEFT JOIN LATERAL (
         SELECT * FROM dbo.affiliate_bonus_on_product a
         WHERE a.sprid = sp.sprid
         ORDER BY a.abpid DESC LIMIT 1
       ) ab ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS clicks_count
         FROM dbo.commerza_share_clicks c
         WHERE c.sprid = sp.sprid
       ) clk ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS shared_orders,
                COALESCE(SUM(p.quantity), 0)::int AS sold_qty,
                COALESCE(SUM(p.seller_offered_amount), 0)::float AS total_offered,
                COALESCE(SUM(p.seller_offered_amount) FILTER (WHERE p.status = 'pending'), 0)::float AS pending_cp,
                COALESCE(SUM(p.seller_offered_amount) FILTER (WHERE p.status = 'credited'), 0)::float AS credited_cp
         FROM dbo.commerza_share_points p
         WHERE p.sprid = sp.sprid AND p.status <> 'reversed'
       ) shp ON TRUE
      WHERE ${where.join(' AND ')}
      ORDER BY ab.updated_on DESC NULLS LAST, sp.sprid DESC
      LIMIT 300`,
    params
  );

  const nowMs = Date.now();
  const mapped = rows.map((r) => {
    const rawStatus = r.aff_status || 'NONE';
    const isExpired = Boolean(rawStatus === 'A' && r.expires_on && new Date(r.expires_on).getTime() <= nowMs);
    const isScheduled = Boolean(rawStatus === 'A' && !isExpired && r.starts_on && new Date(r.starts_on).getTime() > nowMs);
    const effectiveStatus = isExpired ? 'E' : rawStatus;
    const memberSharePercent = Number(r.member_share_percent ?? 50);
    const generationSharePercent = 0;
    const adminSharePercent = Math.round(Math.max(0, 100 - memberSharePercent) * 100) / 100;
    return {
      sprid: Number(r.sprid),
      productTitle: r.producttitle || '',
      productCode: r.productcode || '',
      category: r.catname || '',
      salePrice: Number(r.sale_price || 0),
      stockNet: Number(r.stocknet || 0),
      abpid: r.abpid ? Number(r.abpid) : null,
      bonusType: r.bonus_type ? String(r.bonus_type).toUpperCase() : '',
      bonusValue: Number(r.bonus_value || 0),
      redeemDays: Number(r.redeem_after_days || 0),
      status: effectiveStatus,
      isActive: Boolean(r.aff_active) && !isExpired && !isScheduled,
      isExpired,
      isScheduled,
      startsOn: r.starts_on || null,
      expiresOn: r.expires_on || null,
      memberSharePercent,
      generationSharePercent,
      adminSharePercent,
      submittedByName: r.submitted_by_name || '',
      submittedByLogin: r.submitted_by_login || '',
      submittedByRole: r.submitted_by_role || '',
      remark: isExpired ? 'Affiliate offer expired' : (r.remark || ''),
      createdOn: r.created_on || null,
      updatedOn: r.updated_on || null,
      clicksCount: Number(r.clicks_count || 0),
      sharedOrders: Number(r.shared_orders || 0),
      soldQty: Number(r.sold_qty || 0),
      totalOffered: Number(r.total_offered || 0),
      pendingCp: Number(r.pending_cp || 0),
      creditedCp: Number(r.credited_cp || 0),
    };
  });

  const filtered = statusFilter
    ? mapped.filter((r) => r.status === statusFilter)
    : mapped;

  res.json({
    status: 'true',
    items: filtered,
  });
}));

router.post('/api/partner/affiliate-bonus', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};
  const rawIds = Array.isArray(b.sprids) ? b.sprids : [b.sprid];
  const sprids = Array.from(new Set(rawIds.map((v) => parseInt(String(v || 0), 10) || 0).filter((v) => v > 0)));
  const bonusType = String(b.bonusType || '').trim().toUpperCase();
  const bonusValue = Number(b.bonusValue);
  const redeemDays = Math.max(0, Math.min(365, parseInt(String(b.redeemDays ?? 15), 10) || 0));
  const rawStarts = String(b.startsOn || '').trim();
  const rawExpires = String(b.expiresOn || '').trim();
  let startsOn = null;
  let expiresOn = null;
  if (rawStarts) {
    const normStart = /^\d{4}-\d{2}-\d{2}$/.test(rawStarts) ? `${rawStarts}T00:00:00` : rawStarts;
    const sd = new Date(normStart);
    if (Number.isNaN(sd.getTime())) return res.status(400).json({ status: 'false', message: 'Invalid Start Date' });
    startsOn = sd.toISOString();
  }
  if (rawExpires) {
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(rawExpires) ? `${rawExpires}T23:59:59` : rawExpires;
    const d = new Date(normalized);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ status: 'false', message: 'Invalid End Date' });
    if (d.getTime() <= Date.now()) return res.status(400).json({ status: 'false', message: 'End Date must be in the future' });
    expiresOn = d.toISOString();
  }
  if (startsOn && expiresOn && new Date(expiresOn).getTime() <= new Date(startsOn).getTime()) {
    return res.status(400).json({ status: 'false', message: 'End Date must be after Start Date' });
  }

  if (!sprids.length) return res.status(400).json({ status: 'false', message: 'Select at least one product' });
  if (!['F', 'P'].includes(bonusType)) return res.status(400).json({ status: 'false', message: "Bonus Type must be 'F' (Fixed ₹) or 'P' (Percentage %)" });
  if (!Number.isFinite(bonusValue) || bonusValue <= 0) return res.status(400).json({ status: 'false', message: 'Bonus Value must be greater than 0' });
  if (bonusType === 'P' && bonusValue > 100) return res.status(400).json({ status: 'false', message: 'Percentage bonus cannot exceed 100%' });

  const prods = await db.query(
    DB,
    `SELECT sp.sprid, mp.producttitle, COALESCE(sp.actualprice, sp.sellmrp, 0) AS sale_price
     FROM dbo.ims_subproduct sp
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE sp.sprid = ANY(@sprids::bigint[]) AND mp.companyid = @pmid`,
    { sprids, pmid }
  );
  if (!prods.length) return res.status(404).json({ status: 'false', message: 'Products not found in your store' });

  if (bonusType === 'F') {
    const invalid = prods.find((p) => Number(p.sale_price || 0) > 0 && bonusValue > Number(p.sale_price));
    if (invalid) {
      return res.status(400).json({ status: 'false', message: `Fixed bonus cannot exceed sale price (₹${invalid.sale_price}) for ${invalid.producttitle}` });
    }
  }

  const shopRow = await db.queryOne(
    DB,
    `SELECT COALESCE(NULLIF(pm.companyname, ''), NULLIF(pm.seller_name, ''), 'Partner') AS shop_name,
            COALESCE(NULLIF(pl.loginid, ''), NULLIF(pm.comemailid, ''), '') AS login_id
     FROM dbo.portal_master pm
     LEFT JOIN dbo.portal_login pl ON pl.pmid = pm.pmid
     WHERE pm.pmid = @pmid LIMIT 1`,
    { pmid }
  );
  const actorName = String(req.user.fullName || req.user.name || shopRow?.shop_name || 'Partner').trim().slice(0, 150);
  const actorLogin = String(req.user.loginId || req.user.userName || shopRow?.login_id || `PM${pmid}`).trim().slice(0, 80);
  const actorRole = String(req.user.staffId ? 'Partner Staff' : 'Partner Owner').slice(0, 40);

  let nextId = Number(await db.scalar(DB, 'SELECT COALESCE(MAX(abpid), 0) + 1 FROM dbo.affiliate_bonus_on_product'));
  const abpids = [];
  for (const prod of prods) {
    const prev = await db.queryOne(DB, 'SELECT abpid FROM dbo.affiliate_bonus_on_product WHERE sprid = @sprid ORDER BY abpid DESC LIMIT 1', { sprid: prod.sprid });
    const roundedVal = Math.round(bonusValue * 100) / 100;
    await db.exec(
      DB,
      `INSERT INTO dbo.affiliate_bonus_on_product
         (abpid, sprid, bonus_type, bonus_value, created_on, created_by, updated_on, updated_by, is_active, redeem_after_days, status, remark, merchant_id, member_share_percent, generation_share_percent, starts_on, expires_on, submitted_by_name, submitted_by_login, submitted_by_role)
       VALUES
         (@id, @sprid, @type, @val, NOW(), @pmid, NOW(), @pmid, false, @days, 'P', 'Waiting for admin approval', @pmid, 50, 0, @startsOn, @expiresOn, @actorName, @actorLogin, @actorRole)`,
      { id: nextId, sprid: prod.sprid, type: bonusType, val: roundedVal, pmid, days: redeemDays, startsOn, expiresOn, actorName, actorLogin, actorRole }
    );
    await db.exec(
      DB,
      `INSERT INTO dbo.affiliate_bonus_history
         (abpid, sprid, merchant_id, action, bonus_type, bonus_value, redeem_after_days, member_share_percent, generation_share_percent, admin_share_percent, starts_on, expires_on, actor_name, actor_login, actor_role, remark)
       VALUES
         (@abpid, @sprid, @pmid, @action, @type, @val, @days, 50, 0, 50, @startsOn, @expiresOn, @actorName, @actorLogin, @actorRole, @remark)`,
      {
        abpid: nextId, sprid: prod.sprid, pmid,
        action: prev ? 'Renewed' : 'Submitted',
        type: bonusType, val: roundedVal, days: redeemDays, startsOn, expiresOn,
        actorName, actorLogin, actorRole,
        remark: startsOn && expiresOn
          ? `${startsOn.slice(0, 10)} to ${expiresOn.slice(0, 10)}`
          : expiresOn ? `Valid until ${expiresOn.slice(0, 10)}` : 'Submitted for admin approval',
      }
    );
    abpids.push(nextId);
    nextId += 1;
  }

  res.status(201).json({
    status: 'true',
    message: abpids.length > 1
      ? `${abpids.length} products submitted for Admin approval.`
      : 'Affiliate bonus submitted for Admin approval.',
    abpid: abpids[0],
    abpids,
    count: abpids.length,
  });
}));

router.get('/api/partner/affiliate-history', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const rows = await db.query(
    DB,
    `SELECT h.*, mp.producttitle, mp.productcode
     FROM dbo.affiliate_bonus_history h
     JOIN dbo.ims_subproduct sp ON sp.sprid = h.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     WHERE h.merchant_id = @pmid
     ORDER BY h.id DESC
     LIMIT 200`,
    { pmid }
  );
  res.json({ status: 'true', history: rows });
}));

router.post('/api/partner/affiliate-bonus/:abpid/revoke', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const abpid = parseInt(String(req.params.abpid || 0), 10) || 0;
  if (!abpid) return res.status(400).json({ status: 'false', message: 'Invalid affiliate request id' });

  const row = await db.queryOne(
    DB,
    `UPDATE dbo.affiliate_bonus_on_product
     SET status = 'R',
         is_active = false,
         remark = 'Revoked by Partner',
         updated_on = NOW(),
         updated_by = @pmid
     WHERE abpid = @id AND merchant_id = @pmid
     RETURNING *`,
    { id: abpid, pmid }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Affiliate request not found' });

  const pct = Number(row.member_share_percent ?? 50);
  const adminPct = Math.round(Math.max(0, 100 - pct) * 100) / 100;
  await db.exec(
    DB,
    `INSERT INTO dbo.affiliate_bonus_history
       (abpid, sprid, merchant_id, action, bonus_type, bonus_value, redeem_after_days, member_share_percent, generation_share_percent, admin_share_percent, starts_on, expires_on, actor_name, actor_login, actor_role, remark)
     VALUES
       (@abpid, @sprid, @pmid, 'Revoked by Partner', @type, @val, @days, @pct, 0, @adminPct, @startsOn, @expiresOn, @actorName, @actorLogin, @actorRole, 'Revoked by Partner')`,
    {
      abpid: Number(row.abpid),
      sprid: Number(row.sprid),
      pmid,
      type: String(row.bonus_type || 'F'),
      val: Number(row.bonus_value || 0),
      days: Number(row.redeem_after_days || 0),
      pct, adminPct,
      startsOn: row.starts_on || null,
      expiresOn: row.expires_on || null,
      actorName: String(req.user.fullName || req.user.name || 'Partner').slice(0, 150),
      actorLogin: String(req.user.loginId || req.user.userName || `PM${pmid}`).slice(0, 80),
      actorRole: String(req.user.staffId ? 'Partner Staff' : 'Partner Owner').slice(0, 40),
    }
  );

  res.json({ status: 'true', message: 'Affiliate product link revoked.' });
}));

router.get('/api/partner/affiliate-shares', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || 20, 10) || 20));
  const offset = (page - 1) * limit;
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim().toLowerCase();

  const where = ['mp.companyid = @pmid'];
  const params = { pmid, limit, offset };
  if (status && ['pending', 'credited', 'reversed'].includes(status)) {
    where.push('LOWER(COALESCE(sp.status, \'\')) = @status');
    params.status = status;
  }
  if (search) {
    where.push('(sp.product_title ILIKE @q OR o.order_number ILIKE @q OR c.fname ILIKE @q OR c.phone ILIKE @q)');
    params.q = `%${search}%`;
  }
  const whereSql = where.join(' AND ');

  const summary = await db.queryOne(
    DB,
    `SELECT COUNT(*)::int AS total_orders,
            COALESCE(SUM(sp.quantity), 0)::int AS total_quantity,
            COALESCE(SUM(sp.seller_offered_amount), 0)::float AS total_seller_offered,
            COALESCE(SUM(sp.points), 0)::float AS total_member_share,
            COALESCE(SUM(sp.admin_share_amount), 0)::float AS total_admin_share,
            COUNT(*) FILTER (WHERE sp.status = 'credited')::int AS credited_count,
            COUNT(*) FILTER (WHERE sp.status = 'pending')::int AS pending_count
     FROM dbo.commerza_share_points sp
     JOIN dbo.ims_subproduct sub ON sub.sprid = sp.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sub.mprid
     WHERE mp.companyid = @pmid`,
    { pmid }
  );

  const total = Number(await db.scalar(
    DB,
    `SELECT COUNT(*)
     FROM dbo.commerza_share_points sp
     JOIN dbo.ims_subproduct sub ON sub.sprid = sp.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sub.mprid
     LEFT JOIN dbo.commerza_orders o ON o.id = sp.order_id
     LEFT JOIN dbo.tbl_customerlogin c ON c.clid = sp.buyer_clid
     WHERE ${whereSql}`,
    params
  ) || 0);

  const rows = await db.query(
    DB,
    `SELECT sp.id, sp.order_id, sp.sprid, sp.product_title, sp.quantity,
            sp.points_per_unit::float, sp.points::float,
            COALESCE(sp.seller_offered_amount, sp.points)::float AS seller_offered_amount,
            COALESCE(sp.admin_share_amount, 0)::float AS admin_share_amount,
            sp.sharer_regno, sp.sharer_pmid, sp.buyer_clid, sp.status, sp.created_at, sp.credited_at,
            o.order_number, o.fulfillment_status, o.payment_status,
            COALESCE(c.fname, '') AS buyer_fname, COALESCE(c.lname, '') AS buyer_lname,
            COALESCE(c.phone, '') AS buyer_phone
     FROM dbo.commerza_share_points sp
     JOIN dbo.ims_subproduct sub ON sub.sprid = sp.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sub.mprid
     LEFT JOIN dbo.commerza_orders o ON o.id = sp.order_id
     LEFT JOIN dbo.tbl_customerlogin c ON c.clid = sp.buyer_clid
     WHERE ${whereSql}
     ORDER BY sp.id DESC
     LIMIT @limit OFFSET @offset`,
    params
  );

  const regnos = Array.from(new Set(rows.map((r) => Number(r.sharer_regno || 0)).filter((n) => n > 0)));
  const memberMap = new Map();
  if (regnos.length) {
    const members = await db.query(
      'affiliate',
      `SELECT regno, loginid, COALESCE(fname, '') AS fname, COALESCE(lname, '') AS lname, COALESCE(mobile, '') AS mobile
       FROM dbo.member_master WHERE regno = ANY(@regnos::bigint[])`,
      { regnos }
    );
    for (const m of members) memberMap.set(Number(m.regno), m);
  }

  const items = rows.map((r) => {
    const mem = memberMap.get(Number(r.sharer_regno || 0));
    const sharerName = mem ? `${mem.fname} ${mem.lname}`.trim() : '';
    const buyerName = `${r.buyer_fname || ''} ${r.buyer_lname || ''}`.trim();
    return {
      ...r,
      sharer_loginid: mem ? mem.loginid : (r.sharer_pmid ? `Partner #${r.sharer_pmid}` : '—'),
      sharer_name: sharerName || (r.sharer_pmid ? 'Partner Share' : 'Member'),
      sharer_phone: mem ? mem.mobile : '',
      buyer_name: buyerName || `Customer #${r.buyer_clid || ''}`,
    };
  });

  res.json({
    status: 'true',
    summary: summary || {
      total_orders: 0, total_quantity: 0, total_seller_offered: 0,
      total_member_share: 0, total_admin_share: 0, credited_count: 0, pending_count: 0,
    },
    items,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
}));

// Convert available share CP to money (1 CP = Rs 1) in the linked member's E-Wallet or Commission Wallet.
router.post('/api/partner/share-points/convert', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const regno = await memberRegnoForPartner(pmid, Number(req.user.memberRegno || 0));
  const b = req.body || {};
  try {
    const done = await sharePoints.convertSharePoints({ pmid, regno, points: b.points, destination: String(b.destination || '') });
    const where = done.destination === 'commission' ? 'Commission Wallet' : 'E-Wallet';
    res.json({ status: 'true', message: `${done.points} CP converted: Rs ${done.amount.toFixed(2)} added to your ${where}.`, ...done });
  } catch (e) {
    if (!e.status || e.status >= 500) throw e;
    res.status(e.status).json({ status: 'false', message: e.message });
  }
}));

router.get('/api/partner/offer-products', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const rows = await db.query(
    DB,
    `SELECT sp.sprid, sp.mprid, sp.subprcode, sp.prskucode, mp.producttitle, mp.productcode,
            pc.catname, sp.color, sp.color_hex, sp.size, sp.unit, sp.stocknet, sp.qty,
            sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage, sp.productimages,
            sp.offer_start_at, sp.offer_end_at, sp.offer_type, sp.offer_value,
            to_char(sp.offer_daily_start, 'HH24:MI') AS offer_daily_start,
            to_char(sp.offer_daily_end, 'HH24:MI') AS offer_daily_end,
            sp.isactive, sp.isverified
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     WHERE mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> ${PRODUCT_DELETED}
     ORDER BY mp.mprid DESC, sp.sprid ASC`,
    { pmid }
  );

  const nowMs = Date.now();
  const variants = rows.map((r) => {
    const imgs = String(r.productimages || '').split(/[\^,|]+/).map((s) => s.trim()).filter(Boolean);
    // mrp here = the normal selling price the offer is taken from (actualprice).
    const mrp = Number(r.actualprice || r.sellmrp || 0);
    const sellMrp = Number(r.sellmrp || r.actualprice || 0);
    const dap = Number(r.dap || 0);
    // live: offer price now; paused: outside today's time window; scheduled / expired: outside the dates.
    const state = productOffers.offerState(r, nowMs);
    const hasOffer = state !== 'none';
    const offerPrice = hasOffer && dap > 0 ? dap : mrp;
    const discountPercent = hasOffer && mrp > offerPrice ? Math.round(((mrp - offerPrice) / mrp) * 100) : 0;
    return {
      ...r,
      thumbnail: imgs[0] || '',
      mrp,
      sellMrp,
      offerPrice,
      discountPercent,
      hasOffer,
      offerType: r.offer_type || null,
      offerValue: r.offer_value == null ? null : Number(r.offer_value),
      offerStartAt: r.offer_start_at || null,
      offerEndAt: r.offer_end_at || null,
      dailyStart: r.offer_daily_start || null,
      dailyEnd: r.offer_daily_end || null,
      offerStatus: state === 'live' ? 'active' : state,
    };
  });
  // An offer waiting for admin approval (live variants), shown as "Waiting for admin".
  const waiting = await priceRequests.pendingBySprid(variants.map((v) => Number(v.sprid))).catch(() => new Map());
  for (const v of variants) {
    v.pendingOffer = waiting.get(Number(v.sprid))?.offer || null;
    v.pendingPrice = waiting.get(Number(v.sprid))?.price || null;
  }

  const byProduct = new Map();
  for (const v of variants) {
    if (!byProduct.has(v.mprid)) {
      byProduct.set(v.mprid, {
        mprid: v.mprid,
        producttitle: v.producttitle,
        productcode: v.productcode,
        catname: v.catname,
        thumbnail: v.thumbnail,
        variants: [],
      });
    }
    byProduct.get(v.mprid).variants.push(v);
  }

  res.json({
    status: 'true',
    variants,
    products: Array.from(byProduct.values()),
    activeOffers: variants.filter((v) => v.hasOffer),
  });
}));

router.put('/api/partner/offer-products', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await Promise.all([ensureCommerzaSchema(), priceRequests.ensurePriceRequestSchema()]);
  const pmid = Number(req.user.pmid);
  // { scope, mprid | sprid, offerType: percent|amount|fixed, offerValue, startDate, days, dailyStart?, dailyEnd? }
  const b = req.body || {};
  const scope = b.scope === 'product' ? 'product' : 'variant';
  const { mprid, sprid } = b;
  const read = productOffers.readOffer({
    ...b,
    offerType: b.offerType || b.discountType,
    offerValue: b.offerValue ?? b.value,
  });
  if (read.error) return res.status(400).json({ status: 'false', message: read.error });
  if (read.values.type === 'amount') return res.status(400).json({ status: 'false', message: 'Offers are a percentage off (1 to 90%). Choose the percentage.' });
  if (read.values.type === 'fixed' && scope === 'product') {
    return res.status(400).json({ status: 'false', message: 'An exact offer price can be set on one variant only' });
  }

  const targetRows = scope === 'product'
    ? await db.query(
      DB,
      `SELECT sp.sprid, sp.mprid, sp.actualprice, sp.sellmrp, COALESCE(sp.isverified, 0) AS isverified
         FROM ims_subproduct sp
         JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
         WHERE mp.mprid = @mprid AND mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> 3`,
      { mprid: parseInt(mprid, 10) || 0, pmid }
    )
    : await db.query(
      DB,
      `SELECT sp.sprid, sp.mprid, sp.actualprice, sp.sellmrp, COALESCE(sp.isverified, 0) AS isverified
         FROM ims_subproduct sp
         JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
         WHERE sp.sprid = @sprid AND mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> 3`,
      { sprid: parseInt(sprid, 10) || 0, pmid }
    );

  if (targetRows.length === 0) {
    return res.status(404).json({ status: 'false', message: 'Product or variant not found' });
  }

  const o = read.values;
  // Live (approved) variants: the offer waits for admin and the current price stays. Others: applied now.
  const live = targetRows.filter((r) => Number(r.isverified) === 1);
  const notLive = targetRows.filter((r) => Number(r.isverified) !== 1);
  if (live.length) await priceRequests.submitOffer(null, live, o, pmid);
  const n = notLive.length ? await productOffers.applyOffer(null, notLive.map((r) => Number(r.sprid)), o) : 0;
  const window = o.dailyStart ? `, ${productOffers.timeLabel(o.dailyStart)} to ${productOffers.timeLabel(o.dailyEnd)} each day` : ', all day';
  const parts = [];
  if (live.length) parts.push(`Offer sent to admin for approval for ${live.length} live variant(s); it starts once admin approves it (the current price stays until then).`);
  if (n) parts.push(`Offer saved on ${n} variant(s) waiting for product approval.`);
  res.json({
    status: 'true',
    updatedCount: n,
    pendingCount: live.length,
    message: `${parts.join(' ')} Runs ${o.days} day${o.days === 1 ? '' : 's'} from ${o.startDate}${window}; the normal price comes back automatically when it ends.`,
  });
}));

router.delete('/api/partner/offer-products', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { scope = 'variant', mprid, sprid } = req.body || {};

  const updated = scope === 'product'
    ? await db.exec(
      DB,
      // Back to the normal selling price (not the MRP).
      `UPDATE ims_subproduct sp
         SET ${productOffers.RESET_SET}, modifydate = NOW()
         FROM ims_masterproduct mp
         WHERE sp.mprid = mp.mprid AND mp.mprid = @mprid AND mp.companyid = @pmid`,
      { mprid: parseInt(mprid, 10) || 0, pmid }
    )
    : await db.exec(
      DB,
      `UPDATE ims_subproduct sp
         SET ${productOffers.RESET_SET}, modifydate = NOW()
         FROM ims_masterproduct mp
         WHERE sp.mprid = mp.mprid AND sp.sprid = @sprid AND mp.companyid = @pmid`,
      { sprid: parseInt(sprid, 10) || 0, pmid }
    );

  if (!updated) return res.status(404).json({ status: 'false', message: 'Product or variant not found' });
  // An offer still waiting for admin is dropped too.
  await priceRequests.ensurePriceRequestSchema();
  const ids = scope === 'product'
    ? (await db.query(DB, 'SELECT sp.sprid FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid WHERE mp.mprid = @mprid AND mp.companyid = @pmid', { mprid: parseInt(mprid, 10) || 0, pmid })).map((r) => Number(r.sprid))
    : [parseInt(sprid, 10) || 0];
  await priceRequests.cancelPending(null, ids, 'offer');
  res.json({ status: 'true', message: 'Special offer removed' });
}));

// ---- Storefront Razorpay Order & Config ----------------------------------------------------
function getRazorpayConfig() {
  const keyId = String(config.app.razorpayKeyId || '').trim();
  const keySecret = String(config.app.razorpayKeySecret || '').trim();
  return { keyId, keySecret, enabled: Boolean(keyId && keySecret) };
}

router.get('/api/storefront/razorpay/config', (_req, res) => {
  const { keyId, enabled } = getRazorpayConfig();
  res.json({ status: 'true', enabled, keyId: enabled ? keyId : '' });
});

router.post('/api/storefront/razorpay/order', optionalAuth, asyncHandler(async (req, res) => {
  const { keyId, keySecret, enabled } = getRazorpayConfig();
  if (!enabled) {
    return res.status(503).json({
      status: 'false',
      code: 'RAZORPAY_NOT_CONFIGURED',
      message: 'Razorpay keys are not configured in backend .env',
    });
  }
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  const pincode = String(b.pincode || '').trim();
  if (items.length === 0 || !pincode) {
    return res.status(400).json({ status: 'false', message: 'Order items and pincode are required' });
  }
  const quote = await calculateStoreDeliveryQuotes({
    items,
    pincode,
    city: b.city,
    state: b.state,
    latitude: b.latitude,
    longitude: b.longitude,
    deliveryMethod: b.deliveryMethod || 'auto',
    cod: false,
  });
  if (quote.unavailableItems.length > 0) {
    return res.status(400).json({
      status: 'false',
      message: `Some items cannot be ordered: ${quote.unavailableItems.map((it) => `${it.name} (${it.reason})`).join(', ')}`,
    });
  }
  if (quote.stores.length === 0) {
    return res.status(400).json({ status: 'false', message: 'Order items are required' });
  }
  const unavailableStores = quote.stores.filter((store) => store.deliveryMethod === 'unavailable');
  if (unavailableStores.length > 0) {
    return res.status(400).json({
      status: 'false',
      code: 'DELIVERY_UNAVAILABLE',
      message: unavailableStores[0].deliveryUnavailableReason || 'Delivery is unavailable for one or more shops',
    });
  }
  const grandTotal = Number(quote.totalGrandTotal || 0);
  if (!(grandTotal > 0)) {
    return res.status(400).json({ status: 'false', message: 'Order total must be greater than zero' });
  }

  const Razorpay = require('razorpay');
  const client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  const rzpOrder = await client.orders.create({
    amount: Math.round(grandTotal * 100),
    currency: 'INR',
    receipt: String(b.orderNumber || `CMZ-${Date.now()}`).slice(0, 40),
    notes: { pincode, source: 'commerzaa-website' },
  });
  res.json({
    status: 'true',
    keyId,
    razorpayOrderId: rzpOrder.id,
    amount: rzpOrder.amount,
    currency: rzpOrder.currency || 'INR',
  });
}));

// ---- Storefront Customer Order Placement (Public: Website / App / Customer / Merchant / Franchise)
router.post('/api/storefront/orders', optionalAuth, asyncHandler(async (req, res) => {
  await ensureDispatchSchema();
  await orderEmails.ensureOrderEmailColumns();
  await ensureCommerzaSchema();
  const b = req.body || {};
  const customerClid = req.user && (req.user.userType === 'customer' || req.user.userType === 'member') && Number.isInteger(Number(req.user.clid))
    ? Number(req.user.clid)
    : null;
  const items = Array.isArray(b.items) ? b.items : [];
  if (items.length === 0) {
    return res.status(400).json({ status: 'false', message: 'Order items are required' });
  }

  const customerName = String(b.customerName || '').trim();
  const customerPhone = String(b.phone || b.customerPhone || '').trim();
  const customerEmail = String(b.email || b.customerEmail || '').trim();
  const address = [b.address, b.city, b.state].filter(Boolean).join(', ');
  const pincode = String(b.pincode || '').trim();
  if (!customerName || !customerPhone || !address || !pincode) {
    return res.status(400).json({ status: 'false', message: 'customerName, phone, address, and pincode are required' });
  }

  let referralMemberRegno = null;
  const referralCode = String(b.referralCode || '').trim();
  if (referralCode) {
    if (!customerClid) return res.status(401).json({ status: 'false', message: 'Sign in as a customer to use a member referral.' });
    const match = /^CMZ-M-(\d+)-([A-Za-z0-9_-]+)$/.exec(referralCode);
    if (!match || match[2].length !== 22) return res.status(400).json({ status: 'false', message: 'The member referral QR is invalid.' });
    const expected = require('crypto').createHmac('sha256', config.jwt.secret).update(`member-referral:${Number(match[1])}`).digest('base64url').slice(0, 22);
    const crypto = require('crypto');
    if (!crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(expected))) return res.status(400).json({ status: 'false', message: 'The member referral QR is invalid.' });
    const member = await db.queryOne('affiliate', 'SELECT regno FROM dbo.member_master WHERE regno = @regno AND COALESCE(status, true) = true LIMIT 1', { regno: Number(match[1]) });
    if (!member) return res.status(404).json({ status: 'false', message: 'The referring member is not active.' });
    referralMemberRegno = Number(member.regno);
    const referralAttach = await db.tx(DB, async (t) => {
      const customer = await t.queryOne('SELECT referred_member_regno FROM dbo.tbl_customerlogin WHERE clid = @clid FOR UPDATE', { clid: customerClid });
      if (customer?.referred_member_regno && Number(customer.referred_member_regno) !== referralMemberRegno) return false;
      if (!customer?.referred_member_regno) await t.exec('UPDATE dbo.tbl_customerlogin SET referred_member_regno = @regno WHERE clid = @clid', { regno: referralMemberRegno, clid: customerClid });
      return true;
    });
    if (!referralAttach) return res.status(409).json({ status: 'false', message: 'This customer already has a different member referral attached.' });
  }
  // Keep the attribution on subsequent orders too, even if the app was closed and its in-cart
  // referral code was cleared after a previous order.
  if (customerClid && !referralMemberRegno) {
    const customer = await db.queryOne(DB, 'SELECT referred_member_regno FROM dbo.tbl_customerlogin WHERE clid = @clid', { clid: customerClid });
    if (customer?.referred_member_regno) referralMemberRegno = Number(customer.referred_member_regno);
  }

  // Verify Razorpay payment signature if provided
  let verifiedRazorpay = null;
  if (b.razorpayPayment && typeof b.razorpayPayment === 'object') {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = b.razorpayPayment;
    const { keySecret, enabled } = getRazorpayConfig();
    if (!enabled) {
      return res.status(503).json({ status: 'false', message: 'Razorpay is not configured on the server' });
    }
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ status: 'false', message: 'Incomplete Razorpay payment verification payload' });
    }
    const crypto = require('crypto');
    const expectedSig = crypto
      .createHmac('sha256', keySecret)
      .update(`${String(razorpay_order_id)}|${String(razorpay_payment_id)}`)
      .digest('hex');
    const actualBuf = Buffer.from(String(razorpay_signature), 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return res.status(400).json({ status: 'false', message: 'Invalid Razorpay payment signature' });
    }
    verifiedRazorpay = {
      orderId: String(razorpay_order_id),
      paymentId: String(razorpay_payment_id),
    };
  }

  // Group by store and calculate each order from the server-side live delivery quote.
  const quote = await calculateStoreDeliveryQuotes({
    items,
    pincode,
    city: b.city,
    state: b.state,
    latitude: b.latitude,
    longitude: b.longitude,
    deliveryMethod: b.deliveryMethod || 'auto',
    cod: String(b.paymentMethod || '').toUpperCase() === 'COD',
  });
  // Prices and totals come from the database (calculateStoreDeliveryQuotes); refuse items that cannot be ordered.
  // Already paid online and someone else bought the last ones meanwhile: the order is still saved, so the payment is
  // never left without an order; the shop restocks, or cancels it and admin refunds.
  const refused = verifiedRazorpay ? quote.unavailableItems.filter((it) => !it.stockOnly) : quote.unavailableItems;
  if (refused.length > 0) {
    return res.status(400).json({
      status: 'false',
      message: `Some items cannot be ordered: ${refused.map((it) => `${it.name} (${it.reason})`).join(', ')}`,
      unavailableItems: refused,
    });
  }
  if (quote.stores.length === 0) {
    return res.status(400).json({ status: 'false', message: 'Order items are required' });
  }
  const unavailableStores = quote.stores.filter((store) => store.deliveryMethod === 'unavailable');
  if (unavailableStores.length > 0) {
    return res.status(400).json({
      status: 'false',
      code: 'DELIVERY_UNAVAILABLE',
      message: 'A delivery method is unavailable for one or more shops. Select a valid option before placing the order.',
      stores: unavailableStores.map((store) => ({
        pmid: store.pmid,
        storeName: store.storeName,
        reason: store.deliveryUnavailableReason,
        availableMethods: store.availableMethods,
      })),
    });
  }
  const reqDeliveryMode = String(b.deliveryMethod || 'auto').trim().toLowerCase();
  if (reqDeliveryMode === 'local') {
    const outOfLocalRange = quote.stores.filter((s) => s.distanceKm == null || s.distanceKm > Number(s.localRadiusKm || 5));
    if (outOfLocalRange.length > 0) {
      return res.status(400).json({
        status: 'false',
        code: 'LOCAL_RANGE_EXCEEDED',
        message: 'For local delivery, all selected stores must be within their configured local delivery road radius.',
        stores: outOfLocalRange.map((s) => ({ pmid: s.pmid, storeName: s.storeName, distanceKm: s.distanceKm, localRadiusKm: s.localRadiusKm })),
      });
    }
  }

  // Items bought through the seller's share link ({ sprid, shareRef }): the seller earns the variant's cashback points.
  const sharersBySprid = await sharePoints.shareRefsFromItems(items)
    .catch((e) => { console.error('shareRefsFromItems:', e.message); return new Map(); });
  if (sharersBySprid.size > 0 && !customerClid) {
    return res.status(401).json({
      status: 'false', code: 'CP_CUSTOMER_LOGIN_REQUIRED',
      message: 'Sign in to your customer account before placing an order through a CP share link so the buyer share can be credited to your wallet.',
    });
  }

  await db.exec(
    DB,
    'CREATE SEQUENCE IF NOT EXISTS dbo.commerza_order_number_seq START WITH 1001'
  ).catch(() => {});
  const nextSeq = await db.scalar(
    DB,
    "SELECT nextval('dbo.commerza_order_number_seq')"
  ).catch(() => null);
  const baseOrderNo = nextSeq != null
    ? `CMZ-${String(nextSeq).padStart(6, '0')}`
    : `CMZ-${Date.now().toString().slice(-6)}`;
  const createdOrders = [];
  let idx = 0;

  // The stock of the whole cart is taken first, so of two customers buying the last piece only one gets it, and a cart
  // of several shops is placed completely or not at all.
  let taken;
  try {
    taken = await orderStock.reserve(quote.stores.flatMap((s) => s.items), { allowShort: Boolean(verifiedRazorpay) });
  } catch (e) {
    if (!(e instanceof orderStock.StockError)) throw e;
    return res.status(409).json({ status: 'false', code: 'OUT_OF_STOCK', message: e.message, unavailableItems: e.unavailableItems });
  }
  const unsaved = new Set(quote.stores); // shops whose order is not saved yet

  try {
  for (const storeQuote of quote.stores) {
    idx += 1;
    const pmid = storeQuote.pmid;
    const orderNumber = quote.stores.length > 1 ? `${baseOrderNo}-${idx}` : baseOrderNo;
    const shopSubtotal = storeQuote.subtotal;
    const deliveryFee = storeQuote.deliveryFee;
    const totalAmount = storeQuote.total;
    const breakdown = {
      storeName: storeQuote.storeName,
      distanceKm: storeQuote.distanceKm,
      distanceSource: storeQuote.distanceSource,
      warehouseId: storeQuote.warehouseId,
      warehouseName: storeQuote.warehouseName,
      baseFee: storeQuote.baseFee,
      perKmFee: storeQuote.perKmFee,
      includedDistanceKm: storeQuote.includedDistanceKm,
      chargeableExtraKm: storeQuote.chargeableExtraKm,
      distanceFee: storeQuote.distanceFee,
      localDeliveryFee: storeQuote.localDeliveryFee,
      productShippingFee: storeQuote.productShippingFee,
      shiprocketCourierFee: storeQuote.shiprocketCourierFee,
      shiprocketCourierId: storeQuote.shiprocketCourierId,
      shiprocketCourierName: storeQuote.shiprocketCourierName,
      shiprocketQuoteEtd: storeQuote.shiprocketQuoteEtd,
      shiprocketCodCharge: storeQuote.shiprocketCodCharge,
      chargeableWeightKg: storeQuote.chargeableWeightKg,
      shiprocketQuoteExpiresAt: storeQuote.shiprocketQuoteExpiresAt,
      deliveryFee: storeQuote.deliveryFee,
      etaText: storeQuote.etaText,
      ...(verifiedRazorpay ? { razorpayOrderId: verifiedRazorpay.orderId, razorpayPaymentId: verifiedRazorpay.paymentId } : {}),
    };

    const created = await db.tx(DB, async (t) => {
      const row = await t.queryOne(
        `INSERT INTO commerza_orders (
         order_number, parent_order_number, is_multi_store, pmid, customer_clid, referral_member_regno, cashback_amount, customer_name, customer_phone, customer_email,
         delivery_address, delivery_pincode, delivery_state, customer_latitude, customer_longitude,
         delivery_method, order_source, delivery_fee, delivery_distance_km, delivery_breakdown_json,
         subtotal, total_amount, payment_status, fulfillment_status, items_json, customer_note
       ) VALUES (
         @orderNumber, @parentOrderNumber, @isMultiStore, @pmid, @customerClid, @referralMemberRegno, @cashbackAmount, @name, @phone, @email,
         @addr, @pin, @state, @lat, @lng,
         @method, @orderSource, @fee, @distKm, @breakdown::jsonb,
         @sub, @total, @payStatus, 'pending', @items::jsonb, @note
       ) RETURNING *`,
        {
          orderNumber,
          parentOrderNumber: baseOrderNo,
          isMultiStore: quote.stores.length > 1,
          pmid,
          customerClid,
          referralMemberRegno,
          cashbackAmount: referralMemberRegno ? Number((Number(shopSubtotal || 0) * 0.05).toFixed(2)) : 0,
          name: customerName,
          phone: customerPhone,
          email: customerEmail,
          addr: address,
          pin: pincode,
          state: String(b.state || '').trim().slice(0, 100),
          lat: quote.customerLocation.latitude,
          lng: quote.customerLocation.longitude,
          method: storeQuote.deliveryMethod,
          orderSource: String(b.orderSource || b.source || 'customer').toLowerCase().slice(0, 30),
          note: String(b.notes || b.note || '').trim().slice(0, 500),
          fee: deliveryFee,
          distKm: Number(storeQuote.distanceKm || 0),
          breakdown: JSON.stringify(breakdown),
          sub: shopSubtotal,
          total: totalAmount,
          payStatus: verifiedRazorpay
            ? 'paid'
            : (String(b.paymentMethod || '').toUpperCase() === 'COD' ? 'cod_pending' : 'payment_pending'),
          items: JSON.stringify(storeQuote.items),
        }
      );
      await orderStock.recordTx(t, row.id, storeQuote.items, taken);
      const routing = await routeOrderToTerritoryFranchise(row, storeQuote, t);
      return { row, routing };
    });
    unsaved.delete(storeQuote);
    const { row, routing } = created;
    if (row && customerClid && referralMemberRegno) {
      await db.exec(DB,
        `INSERT INTO dbo.commerza_customer_cashback (clid, order_id, member_regno, amount, status)
         VALUES (@clid, @orderId, @member, @amount, 'pending') ON CONFLICT (order_id) DO NOTHING`,
        { clid: customerClid, orderId: row.id, member: referralMemberRegno, amount: Number((Number(shopSubtotal || 0) * 0.05).toFixed(2)) });
    }
    if (row && sharersBySprid.size > 0) {
      await sharePoints.recordOrderSharePoints({ orderId: row.id, buyerClid: customerClid, items: storeQuote.items, sharersBySprid })
        .catch((e) => console.error('recordOrderSharePoints:', e.message));
    }
    if (routing.routingStatus === 'sent_to_shop') {
      emitShopOrderEvent(pmid, 'new_order', {
        id: row.id,
        orderNumber: row.order_number,
        customerName: row.customer_name,
        totalAmount: Number(row.total_amount || 0),
        deliveryMethod: row.delivery_method,
        createdAt: row.created_at,
      });
      const methodLabel = String(row.delivery_method || '').toLowerCase() === 'local'
        ? 'Local Delivery'
        : String(row.delivery_method || '').toLowerCase() === 'pickup'
          ? 'Store Pickup'
          : 'Shiprocket';
      webPush.sendToShop(pmid, {
        title: `New Order #${row.order_number} (${methodLabel})`,
        body: `${row.customer_name || 'Customer'} • ₹${Math.round(Number(row.total_amount || 0))} — Click to review & accept.`,
        icon: '/zzoon-logo.png',
        url: '/orders',
        tag: `new-order-${row.id}`,
      }).catch(() => {});
    }
    createdOrders.push({
      ...row,
      parentOrderNumber: baseOrderNo,
      isMultiStore: quote.stores.length > 1,
      storeName: storeQuote.storeName,
      deliveryBreakdown: breakdown,
      routingMode: routing.routingMode,
      routingStatus: routing.routingStatus,
      franchiseId: routing.franchiseId || null,
      franchiseCode: routing.franchiseCode || '',
      franchiseName: routing.franchiseName || '',
      warehouse: routing.warehouseSnapshot || null,
    });
  }
  } catch (e) {
    await orderStock.release([...unsaved].flatMap((s) => s.items), taken)
      .catch((err) => console.error('[orderStock] release after a failed order:', err.message));
    throw e;
  }

  const releasedOrders = createdOrders.filter((order) => order.routingStatus === 'sent_to_shop');
  if (releasedOrders.length > 0) {
    orderEmails.notifyOrderPlaced(releasedOrders, { paymentMethod: b.paymentMethod, clid: customerClid });
  }

  res.status(201).json({
    status: 'true',
    parentOrderNumber: baseOrderNo,
    isMultiStore: createdOrders.length > 1,
    message: createdOrders.length > 1
      ? `Placed order ${baseOrderNo} across ${createdOrders.length} stores (sent directly to each shop)`
      : createdOrders[0]?.routingStatus === 'awaiting_franchise_approval'
        ? 'Order received and awaiting Town Franchise review'
        : createdOrders[0]?.routingStatus === 'franchise_escalated'
          ? 'Order received and sent for Admin routing review'
          : 'Order placed and sent directly to partner shop',
    orders: createdOrders,
    quote,
  });
}));

// ---- Merchant / Franchise Order Placement for Customer -------------------------------------
router.post('/api/partner/orders', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await Promise.all([ensureDispatchSchema(), orderStock.ensureOrderStockSchema()]);
  const pmid = Number(req.user.pmid);
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  const customerName = String(b.customerName || '').trim();
  const customerPhone = String(b.phone || b.customerPhone || '').trim();
  const address = [b.address, b.city, b.state].filter(Boolean).join(', ');
  const pincode = String(b.pincode || '').trim();

  if (!customerName || !customerPhone || !address) {
    return res.status(400).json({ status: 'false', message: 'customerName, phone, and address are required' });
  }

  const subtotal = items.length > 0
    ? items.reduce((sum, it) => sum + Number(it.price || 0) * Number(it.quantity || 1), 0)
    : Number(b.subtotal || b.totalAmount || 0);
  const deliveryFee = Number(b.deliveryFee ?? b.shipping ?? 40);
  const totalAmount = Number((subtotal + deliveryFee).toFixed(2));
  const orderNumber = String(b.orderNumber || `CO-${Date.now().toString().slice(-6)}`);
  const orderSource = ['merchant', 'franchise'].includes(String(b.orderSource || '').toLowerCase())
    ? String(b.orderSource).toLowerCase()
    : 'merchant';
  const method = String(b.deliveryMethod || 'local').toLowerCase();

  // Only the shop's own products are counted.
  const lines = orderStock.linesOf(items);
  const own = new Set((lines.length ? await db.query(
    DB,
    'SELECT sp.sprid FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid WHERE sp.sprid = ANY(@ids::bigint[]) AND mp.companyid = @pmid',
    { ids: lines.map((l) => l.sprid), pmid }
  ) : []).map((p) => Number(p.sprid)));

  let row;
  try {
  row = await db.tx(DB, async (t) => {
  const taken = await orderStock.takeTx(t, lines.filter((l) => own.has(l.sprid)));
  const saved = await t.queryOne(
    `INSERT INTO commerza_orders (
       order_number, pmid, customer_name, customer_phone, customer_email,
       delivery_address, delivery_pincode, delivery_state, customer_latitude, customer_longitude,
       delivery_method, order_source, delivery_fee, subtotal, total_amount,
       payment_status, fulfillment_status, items_json
     ) VALUES (
       @orderNumber, @pmid, @name, @phone, @email,
       @addr, @pin, @state, @lat, @lng,
       @method, @orderSource, @fee, @sub, @total,
       @payStatus, 'accepted', @items::jsonb
     ) RETURNING *`,
    {
      orderNumber,
      pmid,
      name: customerName,
      phone: customerPhone,
      email: String(b.email || b.customerEmail || '').trim(),
      addr: address,
      pin: pincode,
      state: String(b.state || '').trim().slice(0, 100),
      lat: b.latitude !== undefined ? Number(b.latitude) : null,
      lng: b.longitude !== undefined ? Number(b.longitude) : null,
      method,
      orderSource,
      fee: deliveryFee,
      sub: subtotal,
      total: totalAmount,
      payStatus: String(b.paymentMethod || '').toUpperCase() === 'COD' ? 'cod_pending' : 'paid',
      items: JSON.stringify(items),
    }
  );
  await orderStock.recordTx(t, saved.id, items, taken);
  return saved;
  });
  } catch (e) {
    if (!(e instanceof orderStock.StockError)) throw e;
    return res.status(409).json({ status: 'false', code: 'OUT_OF_STOCK', message: e.message, unavailableItems: e.unavailableItems });
  }

  let notifiedRiders = [];
  if (row && method === 'local') {
    notifiedRiders = await notifyNearbyDeliveryBoys(row).catch(() => []);
  }
  if (row) {
    orderEmails.notifyOrderPlaced([row], { paymentMethod: b.paymentMethod });
  }

  res.status(201).json({
    status: 'true',
    message: 'Order created and nearby delivery partners notified',
    order: row,
    notifiedCount: notifiedRiders.length,
  });
}));

// ---- Orders & Fulfillment ------------------------------------------------------------------
router.get('/api/partner/orders/stream', asyncHandler(async (req, res) => {
  const rawToken = String(req.query.token || (req.headers.authorization || '').replace(/^Bearer\s+/i, '')).trim();
  if (!rawToken) return res.status(401).json({ status: 'false', message: 'Missing auth token' });
  let decoded;
  try {
    decoded = jwt.verify(rawToken, config.jwt.secret);
  } catch {
    return res.status(401).json({ status: 'false', message: 'Invalid or expired token' });
  }
  if (!decoded || decoded.userType !== 'merchant' || !decoded.pmid) {
    return res.status(403).json({ status: 'false', message: 'Merchant access required' });
  }
  const pmid = Number(decoded.pmid);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ pmid, connectedAt: new Date().toISOString() })}\n\n`);

  if (!shopOrderStreams.has(pmid)) shopOrderStreams.set(pmid, new Set());
  const subs = shopOrderStreams.get(pmid);
  subs.add(res);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(heartbeat); }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    subs.delete(res);
    if (subs.size === 0) shopOrderStreams.delete(pmid);
  });
}));

router.get('/api/partner/web-push/key', ...guard, (_req, res) => {
  res.json({ status: 'true', publicKey: webPush.isConfigured() ? webPush.publicKey() : '' });
});

router.post('/api/partner/web-push/subscribe', ...guard, asyncHandler(async (req, res) => {
  const sub = webPush.readSubscription(req.body);
  if (!sub) return res.status(400).json({ status: 'false', message: 'This browser cannot receive notifications.' });
  await webPush.subscribePartner(req.user.pmid, sub);
  res.json({ status: 'true', message: 'Order notifications enabled.' });
}));

router.post('/api/partner/web-push/unsubscribe', ...guard, asyncHandler(async (req, res) => {
  await webPush.unsubscribePartner(req.user.pmid, req.body?.endpoint);
  res.json({ status: 'true', message: 'Order notifications disabled.' });
}));

router.get('/api/partner/orders/pending-count', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const pendingCount = Number(
    await db.scalar(
      DB,
      `SELECT COUNT(*)::int
       FROM commerza_orders o
       LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
       WHERE o.pmid = @pmid AND o.fulfillment_status = 'pending'
         AND (r.routing_status IS NULL OR r.routing_status NOT IN
           ('franchise_rejected','franchise_escalated','expired','shop_rejected'))`,
      { pmid }
    ) || 0
  );
  res.json({ status: 'true', pendingCount });
}));

router.get('/api/partner/orders', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const status = String(req.query.status || 'all').toLowerCase();
  const deliveryMethod = String(req.query.deliveryMethod || 'all').toLowerCase();
  const search = String(req.query.search || '').trim();
  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || 25, 10) || 25));
  const offset = (page - 1) * limit;

  let where = `o.pmid = @pmid
    AND (r.routing_status IS NULL OR r.routing_status NOT IN
      ('franchise_rejected','franchise_escalated','expired','shop_rejected'))`;
  if (status && status !== 'all') where += ' AND o.fulfillment_status = @status';
  if (deliveryMethod && deliveryMethod !== 'all') where += ' AND o.delivery_method = @deliveryMethod';
  if (search) {
    where += ' AND (o.order_number ILIKE @q OR o.customer_name ILIKE @q OR o.customer_phone ILIKE @q OR o.delivery_pincode ILIKE @q OR o.assigned_delivery_name ILIKE @q)';
  }

  const params = { pmid, status, deliveryMethod, q: `%${search}%`, limit, offset };
  const [total, pendingCount] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_orders o
                   LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id WHERE ${where}`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_orders o
                   LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
                   WHERE o.pmid = @pmid AND o.fulfillment_status = 'pending'
                     AND (r.routing_status IS NULL OR r.routing_status NOT IN
                       ('franchise_rejected','franchise_escalated','expired','shop_rejected'))`, { pmid }),
  ]);

  const orders = await db.query(
    DB,
    `SELECT o.*,
            COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) AS parent_order_number,
            r.routing_mode, r.routing_status, r.franchise_id, r.routed_at,
            r.reviewed_at, r.review_note, f.code AS franchise_code, f.name AS franchise_name,
            s.provider, s.awb_code, s.courier_name, s.status AS shipment_status, s.tracking_url,
            sd.latitude AS shop_latitude, sd.longitude AS shop_longitude,
            pm.companyname AS shop_name, pm.address AS shop_address, pm.pincode AS shop_pincode,
            du.vehicle_type AS delivery_vehicle_type, du.vehicle_number AS delivery_vehicle_number,
            du.current_latitude AS rider_latitude, du.current_longitude AS rider_longitude,
            du.location_updated_at AS rider_location_updated_at,
            sib.sibling_count, sib.sibling_accepted_count, sib.sibling_pending_count
     FROM commerza_orders o
     LEFT JOIN portal_master pm ON pm.pmid = o.pmid
     LEFT JOIN commerza_shop_details sd ON sd.pmid = o.pmid
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     LEFT JOIN dbo.commerza_franchises f ON f.id = r.franchise_id
     LEFT JOIN commerza_partner_staff du ON du.id = o.assigned_delivery_user_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS sibling_count,
              COUNT(*) FILTER (WHERE so.fulfillment_status IN ('accepted','preparing','out_for_delivery','delivered'))::int AS sibling_accepted_count,
              COUNT(*) FILTER (WHERE so.fulfillment_status = 'pending')::int AS sibling_pending_count
       FROM commerza_orders so
       WHERE COALESCE(NULLIF(so.parent_order_number, ''), so.order_number) = COALESCE(NULLIF(o.parent_order_number, ''), o.order_number)
         AND lower(COALESCE(so.delivery_method, '')) = 'local'
         AND lower(COALESCE(so.fulfillment_status, '')) <> 'cancelled'
     ) sib ON TRUE
     LEFT JOIN LATERAL (
       SELECT * FROM commerza_shipments sh WHERE sh.order_id = o.id ORDER BY sh.id DESC LIMIT 1
     ) s ON TRUE
     WHERE ${where}
     ORDER BY CASE WHEN o.fulfillment_status = 'pending' THEN 0 ELSE 1 END ASC, o.created_at DESC, o.id DESC
     LIMIT @limit OFFSET @offset`,
    params
  );
  res.json({
    status: 'true',
    orders,
    pendingCount: Number(pendingCount || 0),
    pagination: { page, limit, total: Number(total || 0), totalPages: Math.max(1, Math.ceil(Number(total || 0) / limit)) },
  });
}));

/**
 * GST tax invoice of one of the shop's orders (src/lib/orderInvoice.js): { invoice, html }. The first call gives the
 * order its invoice number. ?format=html returns just the printable page.
 */
router.get('/api/partner/orders/:id/invoice', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const out = await orderInvoice.invoiceForOrder(parseInt(req.params.id, 10) || 0, 'pmid = @pmid', { pmid: Number(req.user.pmid) });
  if (out.error) return res.status(out.status).json({ status: 'false', message: out.error });
  if (req.query.format === 'html') return res.type('html').send(out.html);
  res.json({ status: 'true', invoice: out.invoice, html: out.html });
}));

async function reserveOrderCpBeforeAccept(orderId, pmid, res) {
  const result = await sharePoints.reserveOrderSharePoints(orderId, pmid);
  if (result.error === 'ORDER_NOT_FOUND') {
    res.status(404).json({ status: 'false', message: 'Order not found' });
    return false;
  }
  if (result.error === 'CP_RECIPIENT_MISSING') {
    res.status(409).json({
      status: 'false', code: 'CP_RECIPIENT_MISSING',
      message: 'This share-link CP recipient is not linked to a member income wallet. Contact support before accepting this order.',
    });
    return false;
  }
  if (result.error === 'CP_CUSTOMER_REQUIRED') {
    res.status(409).json({
      status: 'false', code: 'CP_CUSTOMER_REQUIRED',
      message: 'This share-link order has no signed-in customer account to receive the 50% buyer share. Ask the customer to sign in and place the order again.',
    });
    return false;
  }
  if (result.error === 'CP_INSUFFICIENT') {
    const requiredCp = Number(result.requiredCp || 0);
    const availableCp = Number(result.availableCp || 0);
    const shortfallCp = Number(Math.max(0, requiredCp - availableCp).toFixed(2));
    res.status(409).json({
      status: 'false', code: 'CP_INSUFFICIENT',
      message: `This order needs ${requiredCp.toFixed(2)} CP, but your Seller CP Wallet has ${availableCp.toFixed(2)} CP. Request ${shortfallCp.toFixed(2)} more CP and accept after Admin approves it.`,
      requiredCp, availableCp, shortfallCp, redirectTo: '/cashback/cp-request',
    });
    return false;
  }
  return true;
}

router.post('/api/partner/orders/:id/approve', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const method = String(req.body?.deliveryMethod || '').trim().toLowerCase();
  if (!['local', 'shiprocket', 'pickup'].includes(method)) {
    return res.status(400).json({ status: 'false', message: "deliveryMethod must be 'local', 'shiprocket' or 'pickup'" });
  }

  const existing = await db.queryOne(DB, 'SELECT * FROM commerza_orders WHERE id = @id AND pmid = @pmid', { id, pmid });
  if (!existing) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (!(await ensureShopOrderReleased(id, pmid, res))) return;
  const currentMethod = String(existing.delivery_method || '').toLowerCase();
  const fulfillmentStatus = String(existing.fulfillment_status || '').toLowerCase();
  const committedShipment = await db.queryOne(
    DB,
    `SELECT id, awb_code FROM dbo.commerza_shipments
     WHERE order_id = @id AND COALESCE(awb_code, '') <> ''
     ORDER BY id DESC LIMIT 1`,
    { id }
  );
  if (['cancelled', 'delivered'].includes(fulfillmentStatus)) {
    return res.status(400).json({ status: 'false', message: `Cannot approve an order that is already ${existing.fulfillment_status}` });
  }
  if (method !== currentMethod && (
    existing.assigned_delivery_user_id
    || committedShipment
    || ['out_for_delivery', 'shipped'].includes(fulfillmentStatus)
  )) {
    return res.status(409).json({
      status: 'false',
      code: 'DELIVERY_METHOD_LOCKED',
      message: 'Delivery method is locked after rider assignment or AWB allocation. Cancel the current assignment or shipment before switching.',
    });
  }
  if (method === 'shiprocket' && req.body?.bookShiprocket && committedShipment) {
    return res.status(409).json({
      status: 'false',
      code: 'SHIPMENT_ALREADY_BOOKED',
      message: 'A Shiprocket AWB is already allocated for this order.',
      awbCode: committedShipment.awb_code,
    });
  }

  const courierId = String(req.body?.courierId || '').trim();
  const feeResolution = String(req.body?.priceResolution || '').trim();
  const paymentStatus = String(existing.payment_status || '').toLowerCase();
  const itemsForQuote = Array.isArray(existing.items_json) ? existing.items_json : [];
  const deliveryQuote = await calculateStoreDeliveryQuotes({
    items: itemsForQuote,
    pincode: existing.delivery_pincode,
    city: String(existing.delivery_address || '').split(',').slice(-2, -1)[0]?.trim() || '',
    state: existing.delivery_state,
    latitude: existing.customer_latitude,
    longitude: existing.customer_longitude,
    deliveryMethod: method,
    cod: paymentStatus === 'cod_pending',
  });
  const storeQuote = deliveryQuote.stores.find((item) => Number(item.pmid) === pmid);
  if (!storeQuote || storeQuote.deliveryMethod === 'unavailable') {
    return res.status(409).json({
      status: 'false',
      code: 'DELIVERY_UNAVAILABLE',
      message: storeQuote?.deliveryUnavailableReason || 'No delivery quote is available for this method',
    });
  }
  let quotedFee = Number(storeQuote.deliveryFee || 0);
  let selectedCourier = null;
  if (method === 'shiprocket') {
    selectedCourier = (storeQuote.shiprocketCouriers || [])
      .find((candidate) => String(candidate.courierId || '') === courierId) || null;
    if (!selectedCourier) {
      return res.status(409).json({
        status: 'false',
        code: 'COURIER_SELECTION_REQUIRED',
        message: 'Choose a currently serviceable Shiprocket courier before approving.',
        couriers: storeQuote.shiprocketCouriers || [],
      });
    }
    quotedFee = Number(selectedCourier.rate);
  }
  const oldFee = Number(existing.delivery_fee || 0);
  const feeDifference = Number((quotedFee - oldFee).toFixed(2));
  const requiresPriceResolution = paymentStatus !== 'cod_pending' && paymentStatus !== 'cancelled';
  let customerDeliveryFee = quotedFee;
  let customerTotal = Number((Number(existing.total_amount || 0) + feeDifference).toFixed(2));
  const effectiveFeeResolution = feeResolution || (method !== 'shiprocket' ? 'retain_original' : '');
  if (requiresPriceResolution && feeDifference !== 0) {
    if (!['shop_absorbs', 'retain_original'].includes(effectiveFeeResolution)) {
      return res.status(409).json({
        status: 'false',
        code: 'PRICE_CHANGE_REQUIRES_RESOLUTION',
        message: 'This paid or payment-pending order needs an explicit price-difference resolution before its delivery method can change.',
        oldFee,
        newFee: quotedFee,
        difference: feeDifference,
        oldTotal: Number(existing.total_amount || 0),
        newTotal: customerTotal,
        allowedResolutions: feeDifference > 0 ? ['shop_absorbs', 'retain_original'] : ['retain_original'],
      });
    }
    if (effectiveFeeResolution === 'shop_absorbs' && feeDifference < 0) {
      return res.status(400).json({ status: 'false', message: 'Use retain_original when the new delivery quote is lower.' });
    }
    customerDeliveryFee = oldFee;
    customerTotal = Number(existing.total_amount || 0);
  } else if (effectiveFeeResolution && !['shop_absorbs', 'retain_original'].includes(effectiveFeeResolution)) {
    return res.status(400).json({ status: 'false', message: 'Unsupported delivery price resolution' });
  }

  let rider = null;
  const deliveryUserId = req.body?.deliveryUserId ? parseInt(req.body.deliveryUserId, 10) : null;
  if (method === 'local' && deliveryUserId) {
    rider = await db.queryOne(
      DB,
      `SELECT id, full_name, phone, is_active, COALESCE(rider_scope, 'partner') AS rider_scope
       FROM commerza_partner_staff
       WHERE id = @uid AND (user_type = 'delivery_boy' OR role = 'delivery_boy')`,
      { uid: deliveryUserId }
    );
    if (!rider) return res.status(404).json({ status: 'false', message: 'Selected delivery boy not found' });
    if (!rider.is_active) return res.status(400).json({ status: 'false', message: 'Selected delivery boy is currently disabled' });
  }

  if (String(existing.fulfillment_status || '').toLowerCase() === 'pending'
    && !(await reserveOrderCpBeforeAccept(id, pmid, res))) return;

  const nextStatus = existing.fulfillment_status === 'pending' ? 'accepted' : existing.fulfillment_status;
  const updated = await db.queryOne(
    DB,
    `UPDATE commerza_orders
     SET delivery_method = @method::text,
         delivery_fee = @deliveryFee,
         total_amount = @totalAmount,
         delivery_breakdown_json = @breakdown::jsonb,
         shiprocket_courier_id = @courierId,
         shiprocket_courier_name = @courierName,
         shiprocket_quote_amount = @shiprocketQuoteAmount,
         shiprocket_quote_expires_at = @quoteExpiresAt,
         delivery_method_changed_by = CASE WHEN @method <> @oldMethod THEN @changedBy ELSE delivery_method_changed_by END,
         delivery_method_changed_at = CASE WHEN @method <> @oldMethod THEN NOW() ELSE delivery_method_changed_at END,
         delivery_method_change_reason = CASE WHEN @method <> @oldMethod THEN @changeReason ELSE delivery_method_change_reason END,
         fulfillment_status = @nextStatus::text,
         assigned_delivery_user_id = CASE WHEN @method::text = 'local' AND @uid::int IS NOT NULL THEN @uid::int ELSE CASE WHEN @method::text IN ('shiprocket', 'pickup') THEN NULL ELSE assigned_delivery_user_id END END,
         assigned_delivery_name = CASE WHEN @method::text = 'local' AND @uid::int IS NOT NULL THEN @riderName::text ELSE CASE WHEN @method::text IN ('shiprocket', 'pickup') THEN '' ELSE assigned_delivery_name END END,
         assigned_delivery_phone = CASE WHEN @method::text = 'local' AND @uid::int IS NOT NULL THEN @riderPhone::text ELSE CASE WHEN @method::text IN ('shiprocket', 'pickup') THEN '' ELSE assigned_delivery_phone END END,
         assigned_at = CASE WHEN @method::text = 'local' AND @uid::int IS NOT NULL THEN NOW() ELSE CASE WHEN @method::text IN ('shiprocket', 'pickup') THEN NULL ELSE assigned_at END END,
         updated_at = NOW()
     WHERE id = @id AND pmid = @pmid
     RETURNING *`,
    {
      id,
      pmid,
      method,
      oldMethod: currentMethod,
      changedBy: `partner:${pmid}`,
      changeReason: String(req.body?.changeReason || 'Shop confirmed delivery method').trim().slice(0, 500),
      deliveryFee: customerDeliveryFee,
      totalAmount: customerTotal,
      breakdown: JSON.stringify({
        ...(existing.delivery_breakdown_json && typeof existing.delivery_breakdown_json === 'object' ? existing.delivery_breakdown_json : {}),
        deliveryMethod: method,
        courierId: selectedCourier?.courierId || null,
        courierName: selectedCourier?.courierName || null,
        quotedDeliveryFee: quotedFee,
        shiprocketCodCharge: selectedCourier?.codCharge || 0,
        customerDeliveryFee,
        priceResolution: feeDifference ? (feeResolution || 'updated_before_payment') : 'no_change',
        distanceKm: storeQuote.distanceKm,
        distanceSource: storeQuote.distanceSource,
      }),
      courierId: method === 'shiprocket' ? selectedCourier?.courierId : null,
      courierName: method === 'shiprocket' ? selectedCourier?.courierName : '',
      shiprocketQuoteAmount: method === 'shiprocket' ? quotedFee : null,
      quoteExpiresAt: storeQuote.shiprocketQuoteExpiresAt,
      nextStatus,
      uid: rider ? rider.id : null,
      riderName: rider ? rider.full_name : '',
      riderPhone: rider ? (rider.phone || '') : '',
    }
  );
  await db.tx(DB, async (t) => {
    const route = await t.queryOne(
      `UPDATE dbo.commerza_order_routing
       SET routing_status = 'shop_accepted', shop_responded_at = NOW(), updated_at = NOW()
       WHERE order_id = @id AND routing_status = 'sent_to_shop'
       RETURNING order_id`,
      { id }
    );
    if (route) {
      await t.exec(
        `INSERT INTO dbo.commerza_order_routing_events
           (order_id, actor_type, actor_id, action, from_status, to_status)
         VALUES (@id, 'shop', @pmid, 'accepted', 'sent_to_shop', 'shop_accepted')`,
        { id, pmid }
      );
    }
  });

  let shiprocketBooked = false;
  let shiprocketWarning = '';
  let awbCode = null;
  let courierName = null;

  let dispatchInfo = null;
  if (method === 'pickup') {
    // Customer collects from the shop: no rider, no courier.
    orderEmails.notifyOrderStatus(id, updated.fulfillment_status);
  } else if (method === 'local') {
    if (!rider) {
      dispatchInfo = await startOrEscalateLocalDispatch(updated).catch((e) => {
        console.error('startOrEscalateLocalDispatch:', e.message);
        return null;
      });
    } else {
      // If manually assigned on a multi-store order, propagate to sibling local orders once all accepted
      const parentNo = String(updated.parent_order_number || updated.order_number || '');
      const readiness = await checkParentReadyForDispatch(parentNo).catch(() => null);
      if (readiness && readiness.pending === 0 && readiness.siblings.length > 1) {
        const siblingIds = readiness.siblings.map((s) => Number(s.id));
        await db.exec(
          DB,
          `UPDATE commerza_orders
           SET assigned_delivery_user_id = @uid, assigned_delivery_name = @name,
               assigned_delivery_phone = @phone, assigned_at = COALESCE(assigned_at, NOW()), updated_at = NOW()
           WHERE id = ANY(@ids::int[]) AND assigned_delivery_user_id IS NULL`,
          { ids: siblingIds, uid: rider.id, name: rider.full_name, phone: rider.phone || '' }
        );
      }
      await notifyAssignedShopRider(updated, rider);
    }
    orderEmails.notifyOrderStatus(id, updated.fulfillment_status, rider ? { riderName: rider.full_name, riderPhone: rider.phone || '', force: true } : {});
  } else if (method === 'shiprocket') {
    if (req.body?.bookShiprocket && shiprocket.isConfigured()) {
      const settings = await db.queryOne(DB, 'SELECT * FROM commerza_shop_delivery_settings WHERE pmid = @pmid', { pmid });
      const items = Array.isArray(updated.items_json) ? updated.items_json : [];
      let warehouseSnapshot = updated.warehouse_snapshot_json || {};
      if (typeof warehouseSnapshot === 'string') {
        try { warehouseSnapshot = JSON.parse(warehouseSnapshot); } catch { warehouseSnapshot = {}; }
      }
      const pickupLocation = String(warehouseSnapshot.shiprocketPickupLocationName || '').trim();
      if (!pickupLocation || warehouseSnapshot.shiprocketVerified !== true) {
        shiprocketWarning = 'Configure a Shiprocket pickup location for the order warehouse before booking this shipment.';
        orderEmails.notifyOrderStatus(id, updated.fulfillment_status);
      } else {
      const actualWeight = items.reduce(
        (sum, item) => sum + Number(item.weightKg || warehouseSnapshot.defaultWeightKg || 0.5) * Number(item.qty || item.quantity || 1),
        0
      );
      const volumetricWeight = items.reduce(
        (sum, item) => sum + (
          Number(item.lengthCm || warehouseSnapshot.defaultLengthCm || 15)
          * Number(item.breadthCm || warehouseSnapshot.defaultBreadthCm || 15)
          * Number(item.heightCm || warehouseSnapshot.defaultHeightCm || 10)
          / 5000
        ) * Number(item.qty || item.quantity || 1),
        0
      );
      const chargeableWeight = Math.max(0.5, actualWeight, volumetricWeight);
      const srPayload = {
        order_id: updated.order_number,
        order_date: new Date(updated.created_at).toISOString().slice(0, 16).replace('T', ' '),
        pickup_location: pickupLocation,
        billing_customer_name: updated.customer_name || 'Customer',
        billing_last_name: '',
        billing_address: updated.delivery_address || 'NA',
        billing_city: String(updated.delivery_address || '').split(',').slice(-2, -1)[0]?.trim() || 'City',
        billing_pincode: updated.delivery_pincode || '110001',
        billing_state: updated.delivery_state || 'State',
        billing_country: 'India',
        billing_email: updated.customer_email || 'customer@commerzaa.com',
        billing_phone: updated.customer_phone || '9999999999',
        shipping_is_billing: true,
        order_items: items.length
          ? items.map((it) => ({
            name: it.title || it.name || 'Product',
            sku: it.sku || `SKU-${it.sprid || 1}`,
            units: it.qty || it.quantity || 1,
            selling_price: it.price || updated.total_amount,
          }))
          : [{ name: 'Marketplace Order', sku: updated.order_number, units: 1, selling_price: updated.total_amount }],
        payment_method: updated.payment_status === 'paid' ? 'Prepaid' : 'COD',
        sub_total: Number(updated.subtotal),
        length: Number(warehouseSnapshot.defaultLengthCm || settings?.default_length_cm || 15),
        breadth: Number(warehouseSnapshot.defaultBreadthCm || settings?.default_breadth_cm || 15),
        height: Number(warehouseSnapshot.defaultHeightCm || settings?.default_height_cm || 10),
        weight: chargeableWeight,
      };
      try {
        const srRes = await shiprocket.createAdhocOrder(srPayload);
        let awbData = null;
        if (srRes.shipment_id) {
          try { awbData = await shiprocket.assignAwb(srRes.shipment_id, courierId || undefined); } catch (_) { /* optional */ }
        }
        awbCode = awbData?.response?.data?.awb_code || srRes.awb_code || null;
        courierName = awbData?.response?.data?.courier_name || srRes.courier_name || null;
        await db.query(
          DB,
          `INSERT INTO commerza_shipments (
             order_id, pmid, provider, shiprocket_order_id, shiprocket_shipment_id,
             awb_code, courier_name, tracking_url, status, raw_payload
           ) VALUES (
             @oid, @pmid, 'shiprocket', @srOid, @srSid, @awb, @courier, @trackUrl, @status, @raw::jsonb
           )`,
          {
            oid: updated.id,
            pmid,
            srOid: srRes.order_id ? String(srRes.order_id) : null,
            srSid: srRes.shipment_id ? String(srRes.shipment_id) : null,
            awb: awbCode,
            courier: courierName,
            trackUrl: awbCode ? `https://shiprocket.co/tracking/${awbCode}` : null,
            status: srRes.status || 'booked',
            raw: JSON.stringify({ order: srRes, awb: awbData }),
          }
        );
        await db.query(DB, `UPDATE commerza_orders SET fulfillment_status = 'shipped', updated_at = NOW() WHERE id = @oid`, { oid: updated.id });
        shiprocketBooked = true;
        orderEmails.notifyOrderStatus(id, 'shipped', {
          awbCode,
          courierName,
          trackingUrl: awbCode ? `https://shiprocket.co/tracking/${awbCode}` : '',
        });
      } catch (srErr) {
        shiprocketWarning = srErr?.message || 'Approved for courier dispatch, but Shiprocket booking failed.';
        orderEmails.notifyOrderStatus(id, updated.fulfillment_status);
      }
      }
    } else {
      if (req.body?.bookShiprocket && !shiprocket.isConfigured()) {
        shiprocketWarning = 'Order approved for Courier/Shiprocket, but Shiprocket API credentials are not configured in backend .env.';
      }
      orderEmails.notifyOrderStatus(id, updated.fulfillment_status);
    }
  }

  emitShopOrderEvent(pmid, 'order_updated', { id: updated.id, fulfillmentStatus: updated.fulfillment_status, deliveryMethod: method });
  fcmPush.notifyCustomerOrderStatus(
    id,
    `Order #${updated.order_number} Accepted`,
    method === 'shiprocket'
      ? (shiprocketBooked ? `Shipped via ${courierName || 'Shiprocket'}${awbCode ? ` (AWB: ${awbCode})` : ''}.` : 'Your order was accepted for courier dispatch.')
      : method === 'pickup'
        ? 'Your order was accepted for Store Pickup.'
        : (rider ? `Rider ${rider.full_name} is assigned to your order.` : 'Your order was accepted! Finding a nearby delivery rider.')
  ).catch(() => { });

  const approveMessage = method === 'local'
    ? (rider
      ? `Order approved for Local Delivery (${rider.full_name})`
      : (dispatchInfo && !dispatchInfo.dispatched && dispatchInfo.reason === 'waiting_for_all_shops'
        ? `Order accepted — waiting for other store(s) to accept before notifying riders (${dispatchInfo.acceptedShops}/${dispatchInfo.totalShops} accepted)`
        : (dispatchInfo?.tier === 3
          ? 'Order approved for Local Delivery — notified active part-time riders in pincode'
          : 'Order approved for Local Delivery — notified active shop & franchise riders in pincode')))
    : (shiprocketBooked ? `Order approved & Shiprocket booked${awbCode ? ` (AWB: ${awbCode})` : ''}` : 'Order approved for Courier / Shiprocket dispatch');

  res.json({
    status: 'true',
    message: approveMessage,
    order: updated,
    dispatch: dispatchInfo,
    shiprocketBooked,
    shiprocketWarning,
    awbCode,
    courierName,
  });
}));

// Broadcast order to Part-Time & Network Zzoon Rider App riders
router.post('/api/partner/orders/:id/dispatch-riders', ...guard, asyncHandler(async (req, res) => {
  await ensureDispatchSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const order = await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_orders WHERE id = @id AND pmid = @pmid LIMIT 1`,
    { id, pmid }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (String(order.fulfillment_status || '') === 'cancelled' || String(order.fulfillment_status || '') === 'delivered') {
    return res.status(400).json({ status: 'false', message: 'Cannot dispatch a completed or cancelled order' });
  }
  if (order.assigned_delivery_user_id) {
    await notifyAssignedShopRider(order, { id: Number(order.assigned_delivery_user_id) });
    const riderLabel = String(order.assigned_delivery_name || '').trim() || `Rider #${order.assigned_delivery_user_id}`;
    return res.json({
      status: 'true',
      message: `Notification sent to assigned rider (${riderLabel}) on Zzoon Rider App.`,
      notifiedCount: 1,
    });
  }
  const targetTier = Number(req.body?.tier || 3);
  const dispatchInfo = await startOrEscalateLocalDispatch(order, { targetTier });
  const notifiedCount = Array.isArray(dispatchInfo?.notified) ? dispatchInfo.notified.length : 0;
  res.json({
    status: 'true',
    message: notifiedCount > 0
      ? `Broadcast sent to ${notifiedCount} active rider(s) on Zzoon Rider App.`
      : 'No active nearby/part-time riders found online right now.',
    dispatch: dispatchInfo,
    notifiedCount,
  });
}));

// Optional handoff: Shop explicitly passes an order to its Town Franchise
router.post('/api/partner/orders/:id/pass-to-franchise', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const order = await db.queryOne(
    DB,
    `SELECT o.id, o.pmid, o.order_number, o.warehouse_id, r.franchise_id, r.routing_status
     FROM dbo.commerza_orders o
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     WHERE o.id = @id AND o.pmid = @pmid LIMIT 1`,
    { id, pmid }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Order not found' });

  let franchiseId = order.franchise_id ? Number(order.franchise_id) : null;
  let franchiseName = '';
  if (!franchiseId) {
    const wh = await db.queryOne(
      DB,
      `SELECT pincode FROM dbo.commerza_warehouses WHERE id = @wid OR (pmid = @pmid AND is_active = TRUE) ORDER BY is_primary DESC, id ASC LIMIT 1`,
      { wid: Number(order.warehouse_id || 0), pmid }
    );
    const pin = String(wh?.pincode || '').trim();
    if (/^\d{6}$/.test(pin)) {
      const fr = await db.queryOne(
        DB,
        `SELECT DISTINCT f.id, f.name
         FROM dbo.commerza_franchises f
         LEFT JOIN dbo.commerza_franchise_pincodes fp ON fp.franchise_id = f.id AND fp.is_active = TRUE AND fp.pincode = @pin
         WHERE UPPER(f.status) = 'ACTIVE' AND LOWER(COALESCE(f.approval_status, 'approved')) = 'approved'
           AND (f.pincode = @pin OR fp.pincode = @pin)
         ORDER BY f.id ASC LIMIT 1`,
        { pin }
      );
      if (fr) {
        franchiseId = Number(fr.id);
        franchiseName = fr.name || '';
      }
    }
  } else {
    const fr = await db.queryOne(DB, 'SELECT name FROM dbo.commerza_franchises WHERE id = @id LIMIT 1', { id: franchiseId });
    franchiseName = fr?.name || '';
  }

  if (!franchiseId) {
    return res.status(400).json({ status: 'false', message: 'No active Town Franchise found for your store pincode. Use Send to Zzoon Rider App instead.' });
  }

  await db.tx(DB, async (t) => {
    await t.exec(
      `UPDATE dbo.commerza_order_routing
       SET routing_mode = 'town_franchise',
           franchise_id = @fid,
           routing_status = 'awaiting_franchise_approval',
           updated_at = NOW()
       WHERE order_id = @orderId`,
      { orderId: id, fid: franchiseId }
    );
    await t.exec(
      `INSERT INTO dbo.commerza_order_routing_events (order_id, actor_type, actor_id, action, from_status, to_status, reason)
       VALUES (@orderId, 'partner', @pmid, 'passed_to_franchise', @fromSt, 'awaiting_franchise_approval', 'Partner passed order to Town Franchise for delivery')`,
      { orderId: id, pmid, fromSt: String(order.routing_status || 'sent_to_shop') }
    );
  });

  res.json({
    status: 'true',
    message: `Order #${order.order_number} passed to ${franchiseName || 'Town Franchise'} for delivery.`,
    franchiseId,
    franchiseName,
  });
}));

// Eligible riders grouped by tier for manual assignment by the partner (Own -> Franchise -> Part-time/Nearby)
router.get('/api/partner/orders/:id/eligible-riders', ...guard, asyncHandler(async (req, res) => {
  await ensureDispatchSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const order = await db.queryOne(
    DB,
    `SELECT o.id, o.pmid, r.franchise_id
     FROM dbo.commerza_orders o
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     WHERE o.id = @id AND o.pmid = @pmid`,
    { id, pmid }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Order not found' });

  const allRiders = await db.query(
    DB,
    `SELECT u.id, u.pmid, u.full_name, u.phone, u.vehicle_type, u.vehicle_number,
            u.is_available, COALESCE(u.rider_scope, 'partner') AS rider_scope, u.franchise_id,
            COALESCE(ord.active_orders, 0)::int AS active_orders
     FROM dbo.commerza_partner_staff u
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS active_orders
       FROM dbo.commerza_orders o
       WHERE o.assigned_delivery_user_id = u.id
         AND o.fulfillment_status IN ('accepted','preparing','out_for_delivery')
     ) ord ON TRUE
     WHERE (u.user_type = 'delivery_boy' OR u.role = 'delivery_boy')
       AND u.is_active = TRUE
     ORDER BY u.is_available DESC, active_orders ASC, u.full_name ASC`
  );

  const ownRiders = allRiders.filter((r) => Number(r.pmid) === pmid && r.rider_scope === 'partner');
  const franchiseRiders = allRiders.filter(
    (r) => !ownRiders.some((o) => o.id === r.id)
      && r.rider_scope === 'franchise'
      && (!order.franchise_id || !r.franchise_id || Number(r.franchise_id) === Number(order.franchise_id))
  );
  const partTimeRiders = allRiders.filter(
    (r) => !ownRiders.some((o) => o.id === r.id) && !franchiseRiders.some((f) => f.id === r.id)
  );

  res.json({ status: 'true', ownRiders, franchiseRiders, partTimeRiders });
}));

router.patch('/api/partner/orders/:id/assign-delivery', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!(await ensureShopOrderReleased(id, pmid, res))) return;
  const { deliveryUserId, markOutForDelivery = false } = req.body || {};

  if (!deliveryUserId) {
    const updated = await db.exec(
      DB,
      `UPDATE commerza_orders
       SET assigned_delivery_user_id = NULL, assigned_delivery_name = '', assigned_delivery_phone = '', assigned_at = NULL, updated_at = NOW()
       WHERE id = @id AND pmid = @pmid`,
      { id, pmid }
    );
    if (!updated) return res.status(404).json({ status: 'false', message: 'Order not found' });
    return res.json({ status: 'true', message: 'Delivery boy unassigned' });
  }

  const rider = await db.queryOne(
    DB,
    `SELECT id, full_name, phone, is_active, COALESCE(rider_scope, 'partner') AS rider_scope
     FROM commerza_partner_staff
     WHERE id = @uid AND (user_type = 'delivery_boy' OR role = 'delivery_boy')`,
    { uid: parseInt(deliveryUserId, 10) }
  );
  if (!rider) {
    return res.status(404).json({ status: 'false', message: 'Delivery boy not found' });
  }
  if (!rider.is_active) {
    return res.status(400).json({ status: 'false', message: 'Selected delivery boy is currently disabled' });
  }

  const beforeAssign = await db.queryOne(
    DB,
    'SELECT id, parent_order_number, order_number, fulfillment_status, delivery_method FROM commerza_orders WHERE id = @id AND pmid = @pmid',
    { id, pmid }
  );
  if (!beforeAssign) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (String(beforeAssign.delivery_method || '').toLowerCase() !== 'local') {
    return res.status(409).json({ status: 'false', message: 'Assign a rider only after selecting Local Delivery.' });
  }
  const existingAwb = await db.queryOne(
    DB,
    `SELECT id FROM dbo.commerza_shipments WHERE order_id = @id AND COALESCE(awb_code, '') <> '' LIMIT 1`,
    { id }
  );
  if (existingAwb) return res.status(409).json({ status: 'false', message: 'A rider cannot be assigned after an AWB has been allocated.' });
  if (String(beforeAssign.fulfillment_status || '').toLowerCase() === 'pending' && Boolean(markOutForDelivery)
    && !(await reserveOrderCpBeforeAccept(id, pmid, res))) return;

  const parentNo = String(beforeAssign.parent_order_number || beforeAssign.order_number || '');
  const updatedRows = await db.query(
    DB,
    `UPDATE commerza_orders
     SET assigned_delivery_user_id = @uid,
         assigned_delivery_name = @name,
         assigned_delivery_phone = @phone,
         assigned_at = NOW(),
         fulfillment_status = CASE WHEN fulfillment_status = 'pending' THEN 'accepted' ELSE fulfillment_status END,
         updated_at = NOW()
     WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = @parentNo
       AND lower(COALESCE(delivery_method, '')) = 'local'
       AND lower(COALESCE(fulfillment_status, '')) <> 'cancelled'
     RETURNING id, pmid, fulfillment_status`,
    {
      parentNo,
      uid: rider.id,
      name: rider.full_name,
      phone: rider.phone || '',
      markOut: Boolean(markOutForDelivery),
    }
  );
  const updatedRow = updatedRows.find((r) => Number(r.id) === id) || updatedRows[0];
  if (!updatedRow) return res.status(404).json({ status: 'false', message: 'Order not found' });

  await notifyAssignedShopRider({ ...beforeAssign, id, pmid }, rider);

  if (updatedRow.fulfillment_status === 'out_for_delivery') {
    await orderSms.sendDeliveryOtp(id);
    orderEmails.notifyOrderStatus(id, 'out_for_delivery', { riderName: rider.full_name, riderPhone: rider.phone || '' });
  } else {
    orderEmails.notifyOrderStatus(id, 'accepted', { riderName: rider.full_name, riderPhone: rider.phone || '', force: true });
  }

  for (const r of updatedRows) {
    emitShopOrderEvent(Number(r.pmid), 'order_updated', {
      id: r.id,
      parentOrderNumber: parentNo,
      fulfillmentStatus: r.fulfillment_status,
      assignedDeliveryName: rider.full_name,
    });
  }
  res.json({ status: 'true', message: `Order assigned to ${rider.full_name}`, deliveryBoy: rider });
}));

router.patch('/api/partner/orders/:id/delivery-method', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!(await ensureShopOrderReleased(id, pmid, res))) return;
  const method = String(req.body?.deliveryMethod || '').trim().toLowerCase();
  if (!['local', 'shiprocket'].includes(method)) {
    return res.status(400).json({ status: 'false', message: "deliveryMethod must be 'local' or 'shiprocket'" });
  }

  const existingOrder = await db.queryOne(DB, 'SELECT fulfillment_status, delivery_method FROM commerza_orders WHERE id = @id AND pmid = @pmid', { id, pmid });
  if (!existingOrder) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (String(existingOrder.delivery_method || '').toLowerCase() !== method) {
    return res.status(409).json({
      status: 'false',
      code: 'REQUOTE_REQUIRED',
      message: 'Use the order approval dialog to refresh the live quote and resolve any prepaid price difference before switching delivery methods.',
    });
  }
  if (['out_for_delivery', 'delivered', 'cancelled'].includes(String(existingOrder.fulfillment_status || '').toLowerCase())) {
    return res.status(400).json({ status: 'false', message: `Cannot switch delivery method when order is ${existingOrder.fulfillment_status}` });
  }
  if (String(existingOrder.fulfillment_status || '').toLowerCase() === 'pending'
    && !(await reserveOrderCpBeforeAccept(id, pmid, res))) return;

  const updatedOrder = await db.queryOne(
    DB,
    `UPDATE commerza_orders
     SET delivery_method = @method,
         assigned_delivery_user_id = CASE WHEN @method = 'shiprocket' THEN NULL ELSE assigned_delivery_user_id END,
         assigned_delivery_name = CASE WHEN @method = 'shiprocket' THEN '' ELSE assigned_delivery_name END,
         assigned_delivery_phone = CASE WHEN @method = 'shiprocket' THEN '' ELSE assigned_delivery_phone END,
         assigned_at = CASE WHEN @method = 'shiprocket' THEN NULL ELSE assigned_at END,
         fulfillment_status = CASE WHEN fulfillment_status = 'pending' THEN 'accepted'
                                   WHEN fulfillment_status = 'ready_for_pickup' THEN 'preparing' -- was a pickup order
                                   ELSE fulfillment_status END,
         updated_at = NOW()
     WHERE id = @id AND pmid = @pmid
     RETURNING *`,
    { id, pmid, method }
  );
  if (!updatedOrder) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (method === 'local') {
    await notifyNearbyDeliveryBoys(updatedOrder).catch(() => { });
  }
  orderEmails.notifyOrderStatus(id, updatedOrder.fulfillment_status);
  emitShopOrderEvent(pmid, 'order_updated', { id, fulfillmentStatus: updatedOrder.fulfillment_status, deliveryMethod: method });
  res.json({ status: 'true', message: `Delivery method set to ${method}`, deliveryMethod: method });
}));

router.post('/api/partner/orders/:id/requote', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const method = String(req.body?.deliveryMethod || 'auto').trim().toLowerCase();
  const courierId = String(req.body?.courierId || '').trim();
  if (!['auto', 'local', 'shiprocket', 'pickup'].includes(method)) {
    return res.status(400).json({ status: 'false', message: 'deliveryMethod must be auto, local, shiprocket or pickup' });
  }
  const order = await db.queryOne(
    DB,
    'SELECT * FROM dbo.commerza_orders WHERE id = @id AND pmid = @pmid',
    { id, pmid }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (!(await ensureShopOrderReleased(id, pmid, res))) return;
  const items = Array.isArray(order.items_json) ? order.items_json : [];
  const quote = await calculateStoreDeliveryQuotes({
    items,
    pincode: order.delivery_pincode,
    city: String(order.delivery_address || '').split(',').slice(-2, -1)[0]?.trim() || '',
    state: order.delivery_state,
    latitude: order.customer_latitude,
    longitude: order.customer_longitude,
    deliveryMethod: method,
    cod: String(order.payment_status || '').toLowerCase() === 'cod_pending',
  });
  const store = quote.stores.find((item) => Number(item.pmid) === pmid);
  if (!store) {
    return res.status(409).json({
      status: 'false',
      code: 'DELIVERY_UNAVAILABLE',
      message: 'No delivery quote is available for this order',
    });
  }
  const selectedOption = method === 'auto'
    ? null
    : (store.availableMethods || []).find((option) => option.method === method);
  if (method !== 'auto' && !selectedOption) {
    return res.status(409).json({
      status: 'false',
      code: 'DELIVERY_UNAVAILABLE',
      message: store.deliveryUnavailableReason || 'No delivery quote is available for this method',
      availableMethods: store.availableMethods || [],
    });
  }
  let fee = Number((selectedOption || store).fee ?? (selectedOption || store).deliveryFee ?? 0);
  let courier = null;
  if (method === 'shiprocket') {
    const couriers = store.shiprocketCouriers || [];
    if (courierId) courier = couriers.find((candidate) => String(candidate.courierId) === courierId) || null;
    if (courierId && !courier) {
      return res.status(409).json({ status: 'false', code: 'COURIER_QUOTE_EXPIRED', message: 'That courier is no longer available. Request a fresh quote.' });
    }
    if (!courier) {
      return res.json({
        status: 'true',
        available: true,
        requiresCourierSelection: true,
        method,
        recommendedMethod: store.deliveryMethod,
        availableMethods: store.availableMethods || [],
        oldFee: Number(order.delivery_fee || 0),
        oldTotal: Number(order.total_amount || 0),
        couriers,
        quoteExpiresAt: store.shiprocketQuoteExpiresAt,
      });
    }
    fee = Number(courier.rate);
  }
  const difference = Number((fee - Number(order.delivery_fee || 0)).toFixed(2));
  res.json({
    status: 'true',
    available: method === 'auto' ? (store.availableMethods || []).length > 0 : true,
    requiresCourierSelection: false,
    method,
    recommendedMethod: store.deliveryMethod,
    availableMethods: store.availableMethods || [],
    couriers: store.shiprocketCouriers || [],
    courier,
    unavailableReason: store.deliveryUnavailableReason || '',
    oldFee: Number(order.delivery_fee || 0),
    newFee: fee,
    difference,
    oldTotal: Number(order.total_amount || 0),
    newTotal: Number((Number(order.total_amount || 0) + difference).toFixed(2)),
    distanceKm: store.distanceKm,
    distanceSource: store.distanceSource,
    breakdown: {
      baseFee: store.baseFee,
      includedDistanceKm: store.includedDistanceKm,
      chargeableExtraKm: store.chargeableExtraKm,
      localFee: store.localDeliveryFee,
      courierRate: method === 'shiprocket' || (method === 'auto' && store.deliveryMethod === 'shiprocket') ? fee : null,
      quoteExpiresAt: store.shiprocketQuoteExpiresAt,
    },
  });
}));

// Shop confirms it has received the money for an order (cash at pickup / delivery, UPI, bank transfer, ...).
router.patch('/api/partner/orders/:id/payment', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const row = await db.queryOne(
    DB,
    `UPDATE commerza_orders SET payment_status = 'paid', updated_at = NOW()
     WHERE id = @id AND pmid = @pmid AND payment_status IN ('pending', 'cod_pending', 'payment_pending') AND fulfillment_status <> 'cancelled'
     RETURNING id, payment_status`,
    { id, pmid }
  );
  if (!row) {
    const exists = await db.queryOne(DB, 'SELECT payment_status, fulfillment_status FROM commerza_orders WHERE id = @id AND pmid = @pmid', { id, pmid });
    if (!exists) return res.status(404).json({ status: 'false', message: 'Order not found' });
    return res.status(400).json({
      status: 'false',
      message: exists.fulfillment_status === 'cancelled' ? 'This order is cancelled' : `Payment is already ${exists.payment_status}`,
    });
  }
  // An order delivered before its payment was confirmed settles its cashback now.
  await require('../lib/referralCashback').settleReferralCashback(id);
  res.json({ status: 'true', message: 'Payment marked as received', paymentStatus: 'paid' });
}));

router.patch('/api/partner/orders/:id/status', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!(await ensureShopOrderReleased(id, pmid, res))) return;
  const status = String(req.body?.status || '').trim();
  const existing = await db.queryOne(DB, 'SELECT delivery_method, fulfillment_status FROM commerza_orders WHERE id = @id AND pmid = @pmid', { id, pmid });
  if (!existing) return res.status(404).json({ status: 'false', message: 'Order not found' });
  // Pickup orders are collected at the shop (delivered = collected); they never go out for delivery.
  const isPickup = String(existing.delivery_method || '').toLowerCase() === 'pickup';
  const allowed = isPickup
    ? ['pending', 'accepted', 'preparing', 'ready_for_pickup', 'delivered', 'cancelled']
    : ['pending', 'accepted', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ status: 'false', message: `Invalid status for a ${isPickup ? 'pickup' : 'delivery'} order. Allowed: ${allowed.join(', ')}` });
  }
  if (String(existing.fulfillment_status || '').toLowerCase() === 'pending' && !['pending', 'cancelled'].includes(status)
    && !(await reserveOrderCpBeforeAccept(id, pmid, res))) return;
  await orderStock.ensureOrderStockSchema();
  const updatedOrder = await db.tx(DB, async (t) => {
    const row = await t.queryOne(
      'UPDATE commerza_orders SET fulfillment_status = @status, updated_at = NOW() WHERE id = @id AND pmid = @pmid RETURNING *',
      { id, pmid, status }
    );
    if (row) await orderStock.syncTx(t, id); // cancelled: the stock goes back; reopened: it is taken again
    return row;
  });
  if (!updatedOrder) return res.status(404).json({ status: 'false', message: 'Order not found' });
  // Delivered: credit the referral cashback and share CP once the order is also paid (settle checks that).
  // Cancelled: pending share CP is reversed.
  if (status === 'delivered' || status === 'cancelled') {
    await require('../lib/referralCashback').settleReferralCashback(id);
  }
  if (status === 'out_for_delivery') await orderSms.sendDeliveryOtp(id);
  if (status === 'delivered') orderSms.notifyDelivered(id); // customer SMS
  orderEmails.notifyOrderStatus(id, status);
  if (['accepted', 'preparing'].includes(status) && String(updatedOrder.delivery_method || '').toLowerCase() === 'local') {
    await notifyNearbyDeliveryBoys(updatedOrder).catch(() => { });
  }
  emitShopOrderEvent(pmid, 'order_updated', { id, fulfillmentStatus: status });
  fcmPush.notifyCustomerOrderStatus(
    id,
    `Order #${updatedOrder.order_number} Update`,
    `Your order status is now: ${status.replace(/_/g, ' ')}.`
  ).catch(() => { });
  res.json({ status: 'true', message: 'Order status updated', statusValue: status });
}));

router.patch('/api/partner/orders/:id/return-request', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await sharePoints.ensureOrderCpSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  }
  const order = await db.queryOne(
    DB,
    `SELECT id, return_status FROM commerza_orders WHERE id = @id AND pmid = @pmid`, { id, pmid }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Order not found' });
  if (String(order.return_status || 'none').toLowerCase() !== 'requested') {
    return res.status(409).json({ status: 'false', message: `There is no pending return request (${order.return_status || 'none'}).` });
  }
  const next = action === 'approve' ? 'approved' : 'rejected';
  await db.exec(
    DB,
    'UPDATE commerza_orders SET return_status = @status, updated_at = NOW() WHERE id = @id AND pmid = @pmid',
    { id, pmid, status: next }
  );
  if (action === 'approve') {
    await sharePoints.releaseOrderSharePoints(id);
  } else {
    await sharePoints.processExpiredOrderSharePoints(id);
  }
  emitShopOrderEvent(pmid, 'order_updated', { id, returnStatus: next });
  res.json({
    status: 'true',
    message: action === 'approve'
      ? 'Return approved. Held CP has been returned to the Seller CP Wallet.'
      : 'Return rejected. CP will be credited after the replacement window if the order remains delivered and paid.',
    returnStatus: next,
  });
}));

router.post('/api/partner/orders/:id/shiprocket', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  return res.status(409).json({
    status: 'false',
    code: 'REQUOTE_REQUIRED',
    message: 'Refresh the delivery quote and select a courier from the shop order approval dialog before booking.',
  });
}));

// ---- Coupons CRUD --------------------------------------------------------------------------
const COUPON_CODE_RE = /^[A-Z0-9_-]{3,32}$/;
const COUPON_SELECT = `c.*, mp.producttitle,
       CASE
         WHEN c.valid_until IS NOT NULL AND c.valid_until < NOW() THEN 'expired'
         WHEN c.used_count >= c.usage_limit THEN 'exhausted'
         WHEN c.valid_from > NOW() THEN 'scheduled'
         WHEN c.is_active THEN 'active'
         ELSE 'paused'
       END AS status`;

/** YYYY-MM-DD (or ISO) → Date at start of that day, or null. Returns undefined when the value is invalid. */
function parseCouponDate(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'invalid';
  const d = new Date(`${s}T00:00:00`);
  return Number.isNaN(d.getTime()) ? 'invalid' : s;
}

/**
 * Validates a coupon payload. For edits, only the supplied fields are checked, merged over `existing`.
 * Returns { error } or { values } with normalised column values.
 */
async function validateCouponInput(pmid, b, existing = null) {
  const merged = {
    code: b.code !== undefined ? String(b.code).trim().toUpperCase() : existing?.code,
    title: b.title !== undefined ? String(b.title).trim() : existing?.title,
    discountType: b.discountType !== undefined ? (b.discountType === 'fixed' ? 'fixed' : 'percentage') : (existing?.discount_type || 'percentage'),
    discountValue: b.discountValue !== undefined ? b.discountValue : existing?.discount_value,
    minOrderAmount: b.minOrderAmount !== undefined ? b.minOrderAmount : (existing?.min_order_amount ?? 0),
    maxDiscount: b.maxDiscount !== undefined ? b.maxDiscount : (existing?.max_discount ?? 0),
    usageLimit: b.usageLimit !== undefined ? b.usageLimit : (existing?.usage_limit ?? 100),
    mprid: b.mprid !== undefined ? (b.mprid ? parseInt(b.mprid, 10) : null) : (existing?.mprid ?? null),
  };
  const validFrom = parseCouponDate(b.validFrom);
  const validUntil = parseCouponDate(b.validUntil);

  const err = firstError([
    !merged.code ? 'Coupon code is required' : null,
    merged.code && !COUPON_CODE_RE.test(merged.code) ? 'Coupon code must be 3–32 letters, numbers, - or _' : null,
    checkText(merged.title, 'Coupon title', { required: false, max: 100 }),
    checkNumber(merged.discountValue, 'Discount value', {
      required: true,
      min: 0.01,
      max: merged.discountType === 'fixed' ? 100000 : 100,
    }),
    checkNumber(merged.minOrderAmount, 'Min order amount', { required: false, min: 0, max: 1000000 }),
    checkNumber(merged.maxDiscount, 'Max discount', { required: false, min: 0, max: 100000 }),
    checkNumber(merged.usageLimit, 'Usage limit', { required: false, min: 1, max: 1000000 }),
    validFrom === 'invalid' ? 'Valid from date is invalid' : null,
    validUntil === 'invalid' ? 'Valid until date is invalid' : null,
  ]);
  if (err) return { error: err };

  if (merged.discountType === 'fixed' && Number(merged.minOrderAmount) > 0 && Number(merged.discountValue) > Number(merged.minOrderAmount)) {
    return { error: 'A fixed discount cannot be larger than the minimum order amount' };
  }
  if (existing && Number(merged.usageLimit) < Number(existing.used_count || 0)) {
    return { error: `Usage limit cannot be below the ${existing.used_count} times this coupon has already been used` };
  }

  const fromStr = validFrom === undefined ? (existing?.valid_from ? new Date(existing.valid_from).toISOString().slice(0, 10) : null) : validFrom;
  const untilStr = validUntil === undefined ? (existing?.valid_until ? new Date(existing.valid_until).toISOString().slice(0, 10) : null) : validUntil;
  if (fromStr && untilStr && untilStr < fromStr) return { error: 'Valid until must be on or after valid from' };
  const today = new Date().toISOString().slice(0, 10);
  if (validUntil && validUntil !== 'invalid' && validUntil < today) return { error: 'Valid until cannot be in the past' };

  if (merged.mprid) {
    const owns = await db.queryOne(DB, 'SELECT 1 FROM ims_masterproduct WHERE mprid = @mprid AND companyid = @pmid LIMIT 1', { mprid: merged.mprid, pmid });
    if (!owns) return { error: 'Selected product does not belong to your shop' };
  }

  return {
    values: {
      code: merged.code,
      title: merged.title || `${merged.code} Offer`,
      dType: merged.discountType,
      dVal: Number(merged.discountValue),
      minOrder: Number(merged.minOrderAmount || 0),
      // A max-discount cap only makes sense for percentage coupons.
      maxDisc: merged.discountType === 'fixed' ? 0 : Number(merged.maxDiscount || 0),
      usageLimit: parseInt(merged.usageLimit, 10),
      mprid: merged.mprid,
      // valid_until is stored as the end of that day so the coupon works through the whole last day.
      validFrom: validFrom === undefined ? undefined : validFrom,
      validUntil: validUntil === undefined ? undefined : validUntil,
    },
  };
}

const couponConflict = (res) =>
  res.status(409).json({ status: 'false', message: 'You already have a coupon with this code' });

router.get('/api/partner/coupons', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const search = String(req.query.search || '').trim();
  const statusParam = String(req.query.status || req.query.isActive || '').trim().toLowerCase();

  let where = 'c.pmid = @pmid';
  const params = { pmid, limit, offset };
  if (search) {
    where += ' AND (c.code ILIKE @q OR c.title ILIKE @q OR COALESCE(mp.producttitle, \'\') ILIKE @q)';
    params.q = `%${search}%`;
  }
  if (statusParam === 'true' || statusParam === 'active') {
    where += ' AND c.is_active AND (c.valid_until IS NULL OR c.valid_until >= NOW()) AND c.used_count < c.usage_limit';
  } else if (statusParam === 'false' || statusParam === 'paused') {
    where += ' AND NOT c.is_active';
  } else if (statusParam === 'expired') {
    where += ' AND ((c.valid_until IS NOT NULL AND c.valid_until < NOW()) OR c.used_count >= c.usage_limit)';
  }

  const [total, coupons, summary] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int FROM commerza_coupons c LEFT JOIN ims_masterproduct mp ON mp.mprid = c.mprid WHERE ${where}`,
      params
    ),
    db.query(
      DB,
      `SELECT ${COUPON_SELECT}
       FROM commerza_coupons c
       LEFT JOIN ims_masterproduct mp ON mp.mprid = c.mprid
       WHERE ${where}
       ORDER BY c.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE is_active AND (valid_until IS NULL OR valid_until >= NOW()) AND used_count < usage_limit)::int AS active,
              COUNT(*) FILTER (WHERE NOT is_active)::int AS paused,
              COUNT(*) FILTER (WHERE (valid_until IS NOT NULL AND valid_until < NOW()) OR used_count >= usage_limit)::int AS expired,
              COALESCE(SUM(used_count), 0)::int AS redemptions
       FROM commerza_coupons WHERE pmid = @pmid`,
      { pmid }
    ),
  ]);
  res.json({ status: 'true', coupons, summary, pagination: buildPagination(page, limit, total) });
}));

router.post('/api/partner/coupons', ...guard, requireApprovedSubscription, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { error, values } = await validateCouponInput(pmid, req.body || {});
  if (error) return res.status(400).json({ status: 'false', message: error });
  try {
    const inserted = await db.queryOne(
      DB,
      `INSERT INTO commerza_coupons (
         pmid, mprid, code, title, discount_type, discount_value,
         min_order_amount, max_discount, usage_limit, valid_from, valid_until, is_active
       ) VALUES (
         @pmid, @mprid, @code, @title, @dType, @dVal,
         @minOrder, @maxDisc, @usageLimit,
         COALESCE(@validFrom::date::timestamp, NOW()),
         CASE WHEN @validUntil::date IS NULL THEN NULL ELSE @validUntil::date + interval '1 day' - interval '1 second' END,
         @isActive
       ) RETURNING id`,
      { pmid, ...values, validFrom: values.validFrom || null, validUntil: values.validUntil || null, isActive: req.body?.isActive !== false }
    );
    const coupon = await db.queryOne(
      DB,
      `SELECT ${COUPON_SELECT} FROM commerza_coupons c LEFT JOIN ims_masterproduct mp ON mp.mprid = c.mprid WHERE c.id = @id`,
      { id: inserted.id }
    );
    res.status(201).json({ status: 'true', message: 'Coupon created', coupon });
  } catch (e) {
    if (e && e.code === '23505') return couponConflict(res);
    throw e;
  }
}));

router.patch('/api/partner/coupons/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'false', message: 'Invalid coupon id' });

  const existing = await db.queryOne(DB, 'SELECT * FROM commerza_coupons WHERE id = @id AND pmid = @pmid LIMIT 1', { id, pmid });
  if (!existing) return res.status(404).json({ status: 'false', message: 'Coupon not found' });

  const b = req.body || {};
  const editsFields = ['code', 'title', 'discountType', 'discountValue', 'minOrderAmount', 'maxDiscount', 'usageLimit', 'mprid', 'validFrom', 'validUntil']
    .some((k) => b[k] !== undefined);

  let values = null;
  if (editsFields) {
    const result = await validateCouponInput(pmid, b, existing);
    if (result.error) return res.status(400).json({ status: 'false', message: result.error });
    values = result.values;
  }

  // Toggle-only requests ({ is_active }) skip field validation.
  const active = b.is_active !== undefined ? Boolean(b.is_active) : (b.isActive !== undefined ? Boolean(b.isActive) : null);
  try {
    await db.exec(
      DB,
      `UPDATE commerza_coupons SET
         code = COALESCE(@code, code),
         title = COALESCE(@title, title),
         discount_type = COALESCE(@dType, discount_type),
         discount_value = COALESCE(@dVal, discount_value),
         min_order_amount = COALESCE(@minOrder, min_order_amount),
         max_discount = COALESCE(@maxDisc, max_discount),
         usage_limit = COALESCE(@usageLimit, usage_limit),
         mprid = CASE WHEN @setMprid THEN @mprid ELSE mprid END,
         valid_from = CASE WHEN @setFrom THEN COALESCE(@validFrom::date::timestamp, valid_from) ELSE valid_from END,
         valid_until = CASE WHEN @setUntil
                         THEN CASE WHEN @validUntil::date IS NULL THEN NULL ELSE @validUntil::date + interval '1 day' - interval '1 second' END
                         ELSE valid_until END,
         is_active = COALESCE(@active, is_active),
         updated_at = NOW()
       WHERE id = @id AND pmid = @pmid`,
      {
        id,
        pmid,
        code: values ? values.code : null,
        title: values ? values.title : null,
        dType: values ? values.dType : null,
        dVal: values ? values.dVal : null,
        minOrder: values ? values.minOrder : null,
        maxDisc: values ? values.maxDisc : null,
        usageLimit: values ? values.usageLimit : null,
        setMprid: Boolean(values) && b.mprid !== undefined,
        mprid: values ? values.mprid : null,
        setFrom: Boolean(values) && values.validFrom !== undefined,
        validFrom: values && values.validFrom ? values.validFrom : null,
        setUntil: Boolean(values) && values.validUntil !== undefined,
        validUntil: values && values.validUntil ? values.validUntil : null,
        active,
      }
    );
  } catch (e) {
    if (e && e.code === '23505') return couponConflict(res);
    throw e;
  }
  const coupon = await db.queryOne(
    DB,
    `SELECT ${COUPON_SELECT} FROM commerza_coupons c LEFT JOIN ims_masterproduct mp ON mp.mprid = c.mprid WHERE c.id = @id`,
    { id }
  );
  res.json({ status: 'true', message: 'Coupon updated', coupon });
}));

router.delete('/api/partner/coupons/:id', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'false', message: 'Invalid coupon id' });
  const removed = await db.exec(DB, 'DELETE FROM commerza_coupons WHERE id = @id AND pmid = @pmid', { id, pmid });
  if (!removed) return res.status(404).json({ status: 'false', message: 'Coupon not found' });
  res.json({ status: 'true', message: 'Coupon deleted' });
}));

// ---- Partner Staff Users & Delivery Boys (dbo.commerza_partner_staff) ----------------------
const STAFF_ROLES = ['owner', 'catalog_manager', 'order_manager', 'viewer'];
const VEHICLE_TYPES = ['Bike', 'Scooter', 'Van', 'Bicycle'];
const TEAM_COLUMNS = `u.id, u.pmid, u.full_name, u.email, u.phone, u.role, u.user_type,
              u.vehicle_type, u.vehicle_number, u.license_number, u.rider_scope, u.franchise_id, u.is_available,
              u.is_active, u.last_login_at, u.created_by_name, u.updated_by_name, u.created_at, u.updated_at`;

/** Digits only; strips a leading +91 / 91 / 0 so "+91 98765 43210" is stored as "9876543210". */
const normalizeTeamPhone = (v) => {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d;
};
/** Phone number: exactly 10 digits. */
function checkTeamMobile(v, { required }) {
  if (v === undefined || v === null || String(v).trim() === '') return required ? 'Phone number is required' : null;
  return /^\d{10}$/.test(normalizeTeamPhone(v)) ? null : 'Phone number must be exactly 10 digits';
}
const normalizeCode = (v) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, ' ');

/** Only the partner owner (or a staff member with the 'owner' role) may add, edit or remove team members. */
function requireTeamManager(req, res, next) {
  if (req.user?.isStaff && req.user?.role !== 'owner') {
    return res.status(403).json({ status: 'false', message: 'Only the shop owner can manage staff and delivery boys' });
  }
  return next();
}

function actorName(req) {
  return String(req.user?.userName || req.user?.companyName || '').slice(0, 150);
}

/** Email / phone must not belong to any partner login or to another team member. */
async function findTeamIdentityConflict({ email, phone, excludeId = 0 }) {
  if (email) {
    const partner = await db.queryOne(
      DB,
      'SELECT 1 FROM portal_login WHERE lower(emailid) = lower(@email) OR lower(loginid) = lower(@email) LIMIT 1',
      { email }
    );
    if (partner) return 'This email belongs to a partner account. Use the staff member\'s own email.';
    const member = await db.queryOne(
      DB,
      'SELECT 1 FROM commerza_partner_staff WHERE lower(email) = lower(@email) AND id <> @excludeId LIMIT 1',
      { email, excludeId }
    );
    if (member) return 'This email is already registered to another staff member or delivery boy.';
  }
  if (phone) {
    const partner = await db.queryOne(DB, 'SELECT 1 FROM portal_login WHERE phone = @phone LIMIT 1', { phone });
    if (partner) return 'This phone number belongs to a partner account. Use the staff member\'s own number.';
    const member = await db.queryOne(
      DB,
      'SELECT 1 FROM commerza_partner_staff WHERE phone = @phone AND id <> @excludeId LIMIT 1',
      { phone, excludeId }
    );
    if (member) return 'This phone number is already registered to another staff member or delivery boy.';
  }
  return null;
}

/** Revokes every open session (partner-portal staff login and delivery app) of a team member. */
async function revokeTeamMemberSessions(member) {
  await ensureRefreshTokenTable();
  await db.exec(
    DB,
    `UPDATE dbo.commerza_refresh_tokens SET revoked_at = NOW()
     WHERE revoked_at IS NULL
       AND ((user_type = 'merchant' AND subject_key = @staffKey)
         OR (user_type = 'delivery_boy' AND subject_id = @id))`,
    { id: Number(member.id), staffKey: `staff:${Number(member.id)}` }
  );
}

function validateTeamFields(b, { isEdit, userType }) {
  const checks = [
    checkText(b.fullName, 'Full name', { required: !isEdit, min: 2, max: 150 }),
    checkEmail(b.email, { required: !isEdit, max: 150 }),
    checkTeamMobile(b.phone, { required: !isEdit }),
    checkStrongPassword(b.password, { required: !isEdit }),
  ];
  if (isEdit && b.fullName !== undefined && !String(b.fullName).trim()) checks.push('Full name cannot be empty');
  if (isEdit && b.email !== undefined && !String(b.email).trim()) checks.push('Email cannot be empty');
  if (isEdit && b.phone !== undefined && !normalizeTeamPhone(b.phone)) checks.push('Phone number cannot be empty');
  if (userType === 'delivery_boy') {
    if (b.vehicleType !== undefined && b.vehicleType !== '' && !VEHICLE_TYPES.includes(b.vehicleType)) {
      checks.push('Invalid vehicle type');
    }
    checks.push(checkOptionalRegex(b.vehicleNumber, 'Vehicle number', /^[A-Z0-9][A-Z0-9 -]{3,19}$/, 'e.g. KL-07-AB-1234'));
    checks.push(checkOptionalRegex(b.licenseNumber, 'License number', /^[A-Z0-9][A-Z0-9 -]{4,29}$/, 'letters, numbers and dashes'));
  } else if (b.role !== undefined && !STAFF_ROLES.includes(b.role)) {
    checks.push('Invalid staff role');
  }
  return firstError(checks);
}

router.get('/api/partner/users', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const typeFilter = String(req.query.type || 'all').toLowerCase();
  const search = String(req.query.search || '').trim();

  let where = 'u.pmid = @pmid';
  const params = { pmid, limit, offset };
  if (typeFilter === 'delivery_boy') {
    where += " AND u.user_type = 'delivery_boy'";
  } else if (typeFilter === 'staff') {
    where += " AND u.user_type = 'staff'";
  }
  if (search) {
    where += ' AND (u.full_name ILIKE @q OR u.email ILIKE @q OR u.phone ILIKE @q OR u.vehicle_number ILIKE @q)';
    params.q = `%${search}%`;
  }

  const [total, users] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_partner_staff u WHERE ${where}`, params),
    db.query(
      DB,
      `SELECT ${TEAM_COLUMNS},
              COALESCE(ord.active_orders, 0)::int AS active_orders
       FROM commerza_partner_staff u
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS active_orders
         FROM commerza_orders o
         WHERE o.assigned_delivery_user_id = u.id
           AND o.fulfillment_status IN ('accepted', 'preparing', 'out_for_delivery')
       ) ord ON TRUE
       WHERE ${where}
       ORDER BY u.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({
    status: 'true',
    users,
    canManage: !(req.user?.isStaff && req.user?.role !== 'owner'),
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/partner/users', ...guard, requireTeamManager, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const b = req.body || {};
  const userType = b.userType === 'delivery_boy' ? 'delivery_boy' : 'staff';
  const input = {
    ...b,
    vehicleNumber: normalizeCode(b.vehicleNumber),
    licenseNumber: normalizeCode(b.licenseNumber),
  };
  const err = validateTeamFields(input, { isEdit: false, userType });
  if (err) return res.status(400).json({ status: 'false', message: err });

  const email = String(b.email).trim().toLowerCase();
  const phone = normalizeTeamPhone(b.phone);
  const conflict = await findTeamIdentityConflict({ email, phone });
  if (conflict) return res.status(409).json({ status: 'false', message: conflict });

  const role = userType === 'delivery_boy' ? 'delivery_boy' : (STAFF_ROLES.includes(b.role) ? b.role : 'catalog_manager');
  const riderScope = userType === 'delivery_boy' && ['partner', 'franchise', 'part_time'].includes(String(b.riderScope || ''))
    ? String(b.riderScope)
    : 'partner';
  const franchiseId = userType === 'delivery_boy' && b.franchiseId ? parseInt(b.franchiseId, 10) || null : null;
  let riderPincode = userType === 'delivery_boy' ? String(b.pincode || '').trim() : '';
  if (userType === 'delivery_boy') {
    if (!riderPincode) {
      if (riderScope === 'partner') {
        riderPincode = String(await db.scalar(DB, 'SELECT COALESCE(pincode, \'\') FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid }) || '').trim();
      } else if (riderScope === 'franchise' && franchiseId) {
        riderPincode = String(await db.scalar(
          DB,
          `SELECT COALESCE(NULLIF(TRIM(f.pincode), ''), (SELECT fp.pincode FROM dbo.commerza_franchise_pincodes fp WHERE fp.franchise_id = f.id AND fp.is_active = TRUE LIMIT 1), '')
           FROM dbo.commerza_franchises f WHERE f.id = @fid LIMIT 1`,
          { fid: franchiseId }
        ) || '').trim();
      } else if (riderScope === 'part_time') {
        riderPincode = '676552';
      }
    }
    if (!/^\d{6}$/.test(riderPincode)) {
      return res.status(400).json({ status: 'false', message: 'Delivery pincode (6 digits) is required for riders' });
    }
  }
  try {
    const row = await db.queryOne(
      DB,
      `INSERT INTO commerza_partner_staff AS u (
         pmid, user_type, role, full_name, email, phone, password,
         vehicle_type, vehicle_number, license_number, rider_scope, franchise_id, pincode,
         created_by_plid, created_by_name, updated_by_plid, updated_by_name
       ) VALUES (
         @pmid, @userType, @role, @name, @email, @phone, @pw,
         @vehicleType, @vehicleNumber, @licenseNumber, @riderScope, @franchiseId,
         @riderPincode,
         @actorId, @actorName, @actorId, @actorName
       )
       RETURNING ${TEAM_COLUMNS}`,
      {
        pmid,
        userType,
        role,
        name: String(b.fullName).trim(),
        email,
        phone,
        pw: hashStaffPassword(b.password),
        vehicleType: userType === 'delivery_boy' ? (VEHICLE_TYPES.includes(b.vehicleType) ? b.vehicleType : 'Bike') : '',
        vehicleNumber: userType === 'delivery_boy' ? input.vehicleNumber : '',
        licenseNumber: userType === 'delivery_boy' ? input.licenseNumber : '',
        riderScope,
        franchiseId,
        riderPincode,
        actorId: Number(req.user.plid || 0),
        actorName: actorName(req),
      }
    );
    res.status(201).json({ status: 'true', user: { ...row, active_orders: 0 } });
  } catch (e) {
    if (e && e.code === '23505') {
      return res.status(409).json({ status: 'false', message: 'Email or phone is already registered' });
    }
    throw e;
  }
}));

router.patch('/api/partner/users/:id', ...guard, requireTeamManager, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'false', message: 'Invalid user id' });

  const existing = await db.queryOne(
    DB,
    'SELECT id, user_type, email, phone FROM commerza_partner_staff WHERE id = @id AND pmid = @pmid LIMIT 1',
    { id, pmid }
  );
  if (!existing) return res.status(404).json({ status: 'false', message: 'User not found' });

  const b = req.body || {};
  const isSelf = Boolean(req.user?.isStaff) && Number(req.user.plid) === id;
  if (isSelf && (b.role !== undefined || b.is_active !== undefined)) {
    return res.status(400).json({ status: 'false', message: 'You cannot change your own role or status' });
  }

  const input = {
    ...b,
    vehicleNumber: b.vehicleNumber === undefined ? undefined : normalizeCode(b.vehicleNumber),
    licenseNumber: b.licenseNumber === undefined ? undefined : normalizeCode(b.licenseNumber),
    password: b.password ? b.password : undefined,
  };
  const err = validateTeamFields(input, { isEdit: true, userType: existing.user_type });
  if (err) return res.status(400).json({ status: 'false', message: err });

  const email = b.email !== undefined ? String(b.email).trim().toLowerCase() : null;
  const phone = b.phone !== undefined ? normalizeTeamPhone(b.phone) : null;
  const conflict = await findTeamIdentityConflict({
    email: email && email !== String(existing.email).toLowerCase() ? email : null,
    phone: phone && phone !== existing.phone ? phone : null,
    excludeId: id,
  });
  if (conflict) return res.status(409).json({ status: 'false', message: conflict });

  const isRider = existing.user_type === 'delivery_boy';
  const editPincode = isRider && b.pincode !== undefined ? String(b.pincode || '').trim() : null;
  if (editPincode !== null && editPincode !== '' && !/^\d{6}$/.test(editPincode)) {
    return res.status(400).json({ status: 'false', message: 'Delivery pincode must be 6 digits' });
  }
  const newPassword = input.password ? hashStaffPassword(input.password) : null;
  const deactivate = b.is_active !== undefined && !b.is_active;

  let row;
  try {
    row = await db.queryOne(
      DB,
      `UPDATE commerza_partner_staff u
       SET role = COALESCE(@role, role),
           is_active = COALESCE(@active, is_active),
           is_available = COALESCE(@avail, is_available),
           full_name = COALESCE(@fullName, full_name),
           email = COALESCE(@email, email),
           phone = COALESCE(@phone, phone),
           password = COALESCE(@pw, password),
           password_changed_at = CASE WHEN @pw IS NULL THEN password_changed_at ELSE NOW() END,
           vehicle_type = COALESCE(@vehicleType, vehicle_type),
           vehicle_number = COALESCE(@vehicleNumber, vehicle_number),
           license_number = COALESCE(@licenseNumber, license_number),
           pincode = COALESCE(NULLIF(@pincode, ''), pincode),
           updated_by_plid = @actorId,
           updated_by_name = @actorName,
           updated_at = NOW()
       WHERE id = @id AND pmid = @pmid
       RETURNING ${TEAM_COLUMNS}`,
      {
        id,
        pmid,
        role: !isRider && b.role !== undefined ? b.role : null,
        active: b.is_active !== undefined ? Boolean(b.is_active) : null,
        avail: isRider && b.is_available !== undefined ? Boolean(b.is_available) : null,
        fullName: b.fullName !== undefined ? String(b.fullName).trim() : null,
        email,
        phone,
        pw: newPassword,
        vehicleType: isRider && b.vehicleType ? b.vehicleType : null,
        vehicleNumber: isRider && input.vehicleNumber !== undefined ? input.vehicleNumber : null,
        licenseNumber: isRider && input.licenseNumber !== undefined ? input.licenseNumber : null,
        pincode: editPincode,
        actorId: Number(req.user.plid || 0),
        actorName: actorName(req),
      }
    );
  } catch (e) {
    if (e && e.code === '23505') {
      return res.status(409).json({ status: 'false', message: 'Email or phone is already registered' });
    }
    throw e;
  }
  if (!row) return res.status(404).json({ status: 'false', message: 'User not found' });

  // Changing credentials or disabling the account signs the member out everywhere.
  const credentialsChanged = Boolean(newPassword)
    || (email && email !== String(existing.email).toLowerCase())
    || (phone && phone !== existing.phone);
  if (deactivate || credentialsChanged) await revokeTeamMemberSessions(row);

  res.json({ status: 'true', message: 'User updated', user: row });
}));

router.delete('/api/partner/users/:id', ...guard, requireTeamManager, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'false', message: 'Invalid user id' });
  if (req.user?.isStaff && Number(req.user.plid) === id) {
    return res.status(400).json({ status: 'false', message: 'You cannot remove your own account' });
  }

  const member = await db.queryOne(
    DB,
    'SELECT id, user_type FROM commerza_partner_staff WHERE id = @id AND pmid = @pmid LIMIT 1',
    { id, pmid }
  );
  if (!member) return res.status(404).json({ status: 'false', message: 'User not found' });

  if (member.user_type === 'delivery_boy') {
    const active = await db.scalar(
      DB,
      `SELECT COUNT(*)::int FROM commerza_orders
       WHERE pmid = @pmid AND assigned_delivery_user_id = @id
         AND fulfillment_status IN ('pending', 'accepted', 'preparing', 'out_for_delivery')`,
      { id, pmid }
    );
    if (Number(active) > 0) {
      return res.status(409).json({
        status: 'false',
        message: `This delivery boy has ${active} active order(s). Reassign them or disable the account instead.`,
      });
    }
  }

  await revokeTeamMemberSessions(member);
  await db.exec(DB, 'DELETE FROM commerza_partner_staff WHERE id = @id AND pmid = @pmid', { id, pmid });
  res.json({ status: 'true', message: 'User removed' });
}));

// ---- Partner-to-Partner Referrals & Wallet -------------------------------------------------
router.get('/api/partner/referrals', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const plid = Number(req.user.plid);

  let me = await db.queryOne(DB, 'SELECT plid, referalcode FROM portal_login WHERE pmid = @pmid LIMIT 1', { pmid });
  let referralCode = me?.referalcode || '';
  if (!referralCode) {
    referralCode = `CMZ-P${pmid}`;
    await db.exec(DB, 'UPDATE portal_login SET referalcode = @rc WHERE pmid = @pmid', { rc: referralCode, pmid });
  }

  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const refSearch = String(req.query.search || '').trim();
  const refSide = String(req.query.side || '').trim().toLowerCase();
  let refWhere = '(pl.intro_plid = @plid OR (pl.refral_id IS NOT NULL AND upper(pl.refral_id) = upper(@rc)))';
  const refParams = { plid: me?.plid || plid, rc: referralCode, limit, offset };
  if (refSearch) {
    refWhere += " AND (pm.companyname ILIKE @q OR pm.mobileno ILIKE @q OR COALESCE(pm.comemailid, '') ILIKE @q OR COALESCE(pl.referalcode, '') ILIKE @q OR ('CMZ-P' || pm.pmid::text) ILIKE @q)";
    refParams.q = `%${refSearch}%`;
  }
  if (refSide === 'left') refWhere += ' AND COALESCE(pl.communityside, 1) != 2';
  else if (refSide === 'right') refWhere += ' AND pl.communityside = 2';

  const [refTotal, referrals] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int
       FROM portal_login pl
       JOIN portal_master pm ON pm.pmid = pl.pmid
       WHERE ${refWhere}`,
      refParams
    ),
    db.query(
      DB,
      `SELECT pm.pmid, pm.companyname, pm.comemailid, pm.mobileno, pm.isverified, pm.doc AS joined_at,
              COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pm.pmid::text) AS username,
              CASE WHEN pl.communityside = 2 THEN 'Right' ELSE 'Left' END AS side,
              sub.package_name, sub.amount_paid, sub.status AS subscription_status
       FROM portal_login pl
       JOIN portal_master pm ON pm.pmid = pl.pmid
       LEFT JOIN LATERAL (
         SELECT package_name, amount_paid, status
         FROM commerza_partner_subscriptions s
         WHERE s.pmid = pm.pmid
         ORDER BY s.id DESC LIMIT 1
       ) sub ON TRUE
       WHERE ${refWhere}
       ORDER BY pm.pmid DESC
       LIMIT @limit OFFSET @offset`,
      refParams
    ),
  ]);

  const rootPlid = Number(me?.plid || plid);
  const treeNodes = await db.query(
    DB,
    `WITH RECURSIVE btree AS (
       SELECT pl.plid, pl.pmid, COALESCE(pl.parent_plid, pl.intro_plid) AS parent_plid,
              pl.intro_plid,
              CASE WHEN pl.communityside = 2 THEN 'Right' WHEN pl.communityside = 1 THEN 'Left' ELSE '' END AS side,
              COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pl.pmid::text) AS username,
              CAST('' AS VARCHAR(20)) AS root_leg,
              0 AS level
       FROM portal_login pl
       WHERE pl.plid = @rootPlid
       UNION ALL
       SELECT c.plid, c.pmid, COALESCE(c.parent_plid, c.intro_plid) AS parent_plid,
              c.intro_plid,
              CASE WHEN c.communityside = 2 THEN 'Right' ELSE 'Left' END AS side,
              COALESCE(NULLIF(c.referalcode, ''), 'CMZ-P' || c.pmid::text) AS username,
              CAST(CASE WHEN b.level = 0 THEN (CASE WHEN c.communityside = 2 THEN 'Right' ELSE 'Left' END) ELSE b.root_leg END AS VARCHAR(20)) AS root_leg,
              b.level + 1 AS level
       FROM portal_login c
       JOIN btree b ON COALESCE(c.parent_plid, c.intro_plid) = b.plid
       WHERE b.level < 8
     )
     SELECT bt.plid, bt.pmid, bt.parent_plid, bt.intro_plid, bt.side, bt.username, bt.root_leg, bt.level,
            pm.companyname AS shop_name, pm.isverified,
            COALESCE(sub.package_name, 'Free') AS package_name,
            COALESCE(sub.amount_paid, 0)::numeric(12,2) AS package_amount
     FROM btree bt
     JOIN portal_master pm ON pm.pmid = bt.pmid
     LEFT JOIN LATERAL (
       SELECT package_name, amount_paid
       FROM commerza_partner_subscriptions s
       WHERE s.pmid = pm.pmid AND s.status = 'approved'
       ORDER BY s.id DESC LIMIT 1
     ) sub ON TRUE
     ORDER BY bt.level ASC, bt.side ASC, bt.plid ASC`,
    { rootPlid }
  );

  const descendants = treeNodes.filter((n) => n.level > 0);
  const leftNodes = descendants.filter((n) => String(n.root_leg).toLowerCase() === 'left');
  const rightNodes = descendants.filter((n) => String(n.root_leg).toLowerCase() === 'right');
  const leftBv = leftNodes.reduce((s, n) => s + Number(n.package_amount || 0), 0);
  const rightBv = rightNodes.reduce((s, n) => s + Number(n.package_amount || 0), 0);

  const totalReferralEarnings = await db.scalar(
    DB,
    "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE pmid = @pmid AND tx_type = 'credit' AND category = 'referral_bonus'",
    { pmid }
  );

  const verifiedReferred = referrals.filter((r) => r.isverified === 1).length;
  const totalReferralBusiness = referrals
    .filter((r) => r.subscription_status === 'approved')
    .reduce((sum, r) => sum + Number(r.amount_paid || 0), 0);

  res.json({
    status: 'true',
    referralCode,
    stats: {
      totalReferred: referrals.length,
      verifiedReferred,
      totalReferralBusiness,
      totalReferralEarnings: Number(totalReferralEarnings || 0),
      leftCount: leftNodes.length,
      rightCount: rightNodes.length,
      leftBv,
      rightBv,
    },
    referrals,
    referralsPagination: buildPagination(page, limit, refTotal),
    binaryTree: {
      rootPlid,
      nodes: treeNodes,
    },
  });
}));

router.get('/api/partner/wallet', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const txPg = parsePagination({ page: req.query.txPage || req.query.page, limit: req.query.txLimit || req.query.limit }, 20, 200);
  const wdPg = parsePagination({ page: req.query.wdPage, limit: req.query.wdLimit }, 15, 200);
  const tpPg = parsePagination({ page: req.query.topupPage, limit: req.query.topupLimit }, 15, 200);
  const walletType = String(req.query.walletType || '').trim().toLowerCase();

  let txWhere = 'pmid = @pmid';
  const txParams = { pmid, limit: txPg.limit, offset: txPg.offset };
  if (walletType === 'topup' || walletType === 'income') {
    txWhere += ' AND wallet_type = @walletType';
    txParams.walletType = walletType;
  }

  const [balances, txTotal, transactions, wdTotal, withdrawals, tpTotal, topupRequests, loginRow] = await Promise.all([
    getWalletBalances(pmid),
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_partner_wallet_tx WHERE ${txWhere}`, txParams),
    db.query(DB, `SELECT * FROM commerza_partner_wallet_tx WHERE ${txWhere} ORDER BY id DESC LIMIT @limit OFFSET @offset`, txParams),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_partner_withdrawals WHERE pmid = @pmid', { pmid }),
    db.query(DB, 'SELECT * FROM commerza_partner_withdrawals WHERE pmid = @pmid ORDER BY id DESC LIMIT @limit OFFSET @offset', { pmid, limit: wdPg.limit, offset: wdPg.offset }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_partner_topup_requests WHERE pmid = @pmid', { pmid }),
    db.query(DB, 'SELECT * FROM commerza_partner_topup_requests WHERE pmid = @pmid ORDER BY id DESC LIMIT @limit OFFSET @offset', { pmid, limit: tpPg.limit, offset: tpPg.offset }),
    db.queryOne(DB, 'SELECT referalcode FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1', { pmid }),
  ]);

  res.json({
    status: 'true',
    uniqueId: loginRow?.referalcode || `CMZ-P${pmid}`,
    wallet: balances,
    transactions,
    txPagination: buildPagination(txPg.page, txPg.limit, txTotal),
    withdrawals,
    withdrawalsPagination: buildPagination(wdPg.page, wdPg.limit, wdTotal),
    topupRequests,
    topupPagination: buildPagination(tpPg.page, tpPg.limit, tpTotal),
  });
}));

router.get('/api/partner/wallet/lookup', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const q = String(req.query.uniqueId || '').trim();
  if (!q) return res.status(400).json({ status: 'false', message: 'uniqueId is required' });

  const row = await db.queryOne(
    DB,
    `SELECT pm.pmid, pm.companyname, COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pm.pmid::text) AS unique_id,
            COALESCE(pm.active, true) AS active
     FROM portal_master pm
     LEFT JOIN portal_login pl ON pl.pmid = pm.pmid
     WHERE upper(COALESCE(pl.referalcode, '')) = upper(@q)
        OR ('CMZ-P' || pm.pmid::text) = upper(@q)
        OR pm.pmid::text = @q
     ORDER BY pl.plid ASC LIMIT 1`,
    { q }
  );
  if (!row) return res.status(404).json({ status: 'false', message: `No partner/shop found with Unique ID '${q}'` });
  res.json({
    status: 'true',
    recipient: {
      pmid: Number(row.pmid),
      uniqueId: row.unique_id,
      shopName: row.companyname,
      active: Boolean(row.active),
    },
  });
}));

router.post('/api/partner/wallet/transfer', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const senderPmid = Number(req.user.pmid);
  const { recipientUniqueId, amount, note = '' } = req.body || {};
  const uid = String(recipientUniqueId || '').trim();
  const amt = Number(amount);

  const validationErr = firstError([
    checkText(uid, 'Recipient Unique ID', { required: true, min: 3, max: 50 }),
    checkNumber(amt, 'Transfer amount', { required: true, min: 1, max: 1000000 }),
    checkText(note, 'Transfer note', { required: false, max: 200 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }

  const recipient = await db.queryOne(
    DB,
    `SELECT pm.pmid, pm.companyname, COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pm.pmid::text) AS unique_id,
            COALESCE(pm.active, true) AS active
     FROM portal_master pm
     LEFT JOIN portal_login pl ON pl.pmid = pm.pmid
     WHERE upper(COALESCE(pl.referalcode, '')) = upper(@uid)
        OR ('CMZ-P' || pm.pmid::text) = upper(@uid)
        OR pm.pmid::text = @uid
     ORDER BY pl.plid ASC LIMIT 1`,
    { uid }
  );

  if (!recipient) {
    return res.status(404).json({ status: 'false', message: `Recipient partner '${uid}' not found` });
  }
  if (Number(recipient.pmid) === senderPmid) {
    return res.status(400).json({ status: 'false', message: 'Cannot transfer wallet balance to your own account' });
  }
  if (!recipient.active) {
    return res.status(400).json({ status: 'false', message: 'Recipient partner account is suspended' });
  }

  const sender = await db.queryOne(
    DB,
    `SELECT pm.companyname, COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pm.pmid::text) AS unique_id
     FROM portal_master pm
     LEFT JOIN portal_login pl ON pl.pmid = pm.pmid
     WHERE pm.pmid = @pmid ORDER BY pl.plid ASC LIMIT 1`,
    { pmid: senderPmid }
  );

  const balances = await getWalletBalances(senderPmid);
  if (amt > balances.topupBalance) {
    return res.status(400).json({
      status: 'false',
      message: `Insufficient Top-Up Wallet balance (available ₹${balances.topupBalance.toFixed(2)})`,
    });
  }

  const noteText = String(note || '').trim();
  const senderUid = sender?.unique_id || `CMZ-P${senderPmid}`;
  const recipientUid = recipient.unique_id;

  await db.tx(DB, async (t) => {
    await t.query(
      `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, status)
       VALUES (@pmid, 'topup', 'debit', 'transfer_out', @amt, @desc, 'completed')`,
      {
        pmid: senderPmid,
        amt,
        desc: `Transferred to ${recipientUid} (${recipient.companyname})${noteText ? ` — ${noteText}` : ''}`,
      }
    );
    await t.query(
      `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, status)
       VALUES (@pmid, 'topup', 'credit', 'transfer_in', @amt, @desc, 'completed')`,
      {
        pmid: Number(recipient.pmid),
        amt,
        desc: `Received from ${senderUid} (${sender?.companyname || 'Partner'})${noteText ? ` — ${noteText}` : ''}`,
      }
    );
  });

  const updated = await getWalletBalances(senderPmid);
  res.status(201).json({
    status: 'true',
    message: `Transferred ₹${amt.toFixed(2)} to ${recipientUid} (${recipient.companyname})`,
    topupBalance: updated.topupBalance,
  });
}));

router.post('/api/partner/wallet/topup', ...guard, asyncHandler(async (_req, res) => {
  return res.status(403).json({
    status: 'false',
    code: 'MEMBER_PORTAL_ONLY',
    message: 'Wallet top-up requests can only be submitted from the Member Portal.',
  });
}));

router.post('/api/partner/wallet/topup-disabled-legacy', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { amount, paymentMethod = 'upi', transactionRef = '', paymentProofUrl = '', notes = '' } = req.body || {};
  const amt = Number(amount);

  const validationErr = firstError([
    checkNumber(amt, 'Top-up amount', { required: true, min: 1, max: 1000000 }),
    checkText(transactionRef, 'Transaction reference (UTR)', { required: true, min: 4, max: 80 }),
    checkText(notes, 'Notes', { required: false, max: 250 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }

  const row = await db.queryOne(
    DB,
    `INSERT INTO commerza_partner_topup_requests (pmid, amount, payment_method, transaction_ref, payment_proof_url, notes, status)
     VALUES (@pmid, @amt, @method, @ref, @proof, @notes, 'pending') RETURNING *`,
    {
      pmid,
      amt,
      method: String(paymentMethod),
      ref: String(transactionRef).trim(),
      proof: String(paymentProofUrl || ''),
      notes: String(notes || ''),
    }
  );

  res.status(201).json({
    status: 'true',
    message: 'Wallet top-up submitted. Admin will verify the amount and credit your Top-Up Wallet.',
    topup: row,
  });
}));

router.post('/api/partner/withdrawals', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = Number(req.user.pmid);
  const { amount, payoutMethod = 'upi', accountDetails = '' } = req.body || {};
  const amt = Number(amount);

  const validationErr = firstError([
    checkNumber(amt, 'Withdrawal amount', { required: true, min: 1, max: 1000000 }),
    checkText(accountDetails, 'Account / UPI details', { required: true, min: 4, max: 200 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }

  const balances = await getWalletBalances(pmid);
  if (amt > balances.walletBalance) {
    return res.status(400).json({ status: 'false', message: `Insufficient Income Wallet balance (available ₹${balances.walletBalance.toFixed(2)})` });
  }

  const row = await db.queryOne(
    DB,
    `INSERT INTO commerza_partner_withdrawals (pmid, amount, payout_method, account_details, status)
     VALUES (@pmid, @amt, @method, @details, 'pending') RETURNING *`,
    { pmid, amt, method: String(payoutMethod), details: String(accountDetails).trim() }
  );

  res.status(201).json({ status: 'true', message: 'Withdrawal request submitted', withdrawal: row });
}));

router.get('/api/partner/riders/:id/details', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const { getRiderSingleViewReport } = require('../lib/riderDetailsReport');
  const report = await getRiderSingleViewReport({ riderId: id });
  if (!report || Number(report.rider.pmid) !== Number(req.user.pmid)) {
    return res.status(404).json({ status: 'false', message: 'Rider not found for this partner' });
  }
  res.json({ status: 'true', data: report });
}));

module.exports = router;
module.exports.getPartnerSubscriptionState = getPartnerSubscriptionState;
module.exports.requireApprovedSubscription = requireApprovedSubscription;
