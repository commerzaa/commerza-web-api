'use strict';
const fs = require('fs');
const { ensureGstColumns } = require('../lib/member/kycGst');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { signToken, auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { hashStaffPassword, verifyStaffPassword, checkStrongPassword } = require('../lib/staffPassword');
const fv = require('../lib/validators');
const fval = require('../lib/franchiseValidation');
const productOffers = require('../lib/productOffers');
const { ADMIN_ROLES, currentAdminRole, adminAccess } = require('../lib/adminAccess');
const { Encryptword } = require('../utils/crypto');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { normalizeImageUpload, publicImageSpecs } = require('../lib/imageSpecs');
const orderInvoice = require('../lib/orderInvoice');
const { ensureFileUploadSchema, fileKind } = require('../lib/productFileUploads');
const partnerMenus = require('../lib/partnerMenus');
const { clearPartnerMenuCache } = require('../lib/partnerMenuAccess');
const { ensurePrimeMeetingSchema } = require('../lib/primeMeetings');
const { packageOfferProjection, resolveOfferChange } = require('../lib/packageOffers');
const { readPackageCommissions, referralCommissionUpdate, payReferralCommission } = require('../lib/referralCommission');
const { readPackageTax } = require('../lib/packageTax');
const { readPackageArea } = require('../lib/packageArea');
const { ensureBusinessPackageSchema } = require('../lib/businessPackages');
const priceRequests = require('../lib/productPriceRequests');
const { announceOffers, announceProvider } = require('../lib/offerNotifications');
const productNotifications = require('../lib/productNotifications');
const orderStock = require('../lib/orderStock');
const { createSession, rotateSession, revokeSession } = require('../lib/refreshTokens');
const { emitShopOrderEvent } = require('../lib/shopEvents');
const orderEmails = require('../lib/orderEmails');
const { parsePagination, buildPagination } = require('../lib/pagination');
const sizeTypes = require('../lib/sizeTypes');
const { shopLogoSql } = require('../lib/shopLogo');
const { STORE_TYPE_NAMES, productOnWebsiteSql } = require('../lib/storeType');
const { authLimiter, refreshLimiter, portalMethodLimiter } = require('../lib/rateLimiters');
const {
  checkText, checkEmail, checkPhone, checkPincode,
  checkNumber, checkPassword, checkOptionalRegex, firstError,
} = require('../lib/validators');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('admin'), adminAccess];
router.use('/api/admin', portalMethodLimiter);

// ---- Admin Login ---------------------------------------------------------------------------
router.post('/api/admin/login', authLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { email, password } = req.body || {};
  // No built-in default: the env admin login is disabled unless both variables are set.
  const adminEmail = String(process.env.ADMIN_EMAIL || '').trim();
  const adminPass = process.env.ADMIN_PASSWORD || '';

  if (!email || !password) {
    return res.status(400).json({ status: 'false', message: 'Email and password are required' });
  }

  let valid = false;
  let adminRole = '';
  let adminName = '';
  let staffId = 0; // 0 = the ADMIN_EMAIL account
  if (adminEmail && adminPass
    && String(email).trim().toLowerCase() === adminEmail.toLowerCase() && password === adminPass) {
    valid = true;
    adminRole = 'super_admin';
    adminName = 'Super Admin';
  } else {
    const staff = await db.queryOne(
      DB,
      'SELECT * FROM commerza_admin_users WHERE lower(email) = lower(@email) AND is_active = true LIMIT 1',
      { email: String(email).trim() }
    );
    const check = staff ? verifyStaffPassword(staff.password, password) : { valid: false };
    if (check.valid) {
      valid = true;
      adminRole = staff.role || 'moderator';
      adminName = staff.full_name || email;
      staffId = Number(staff.id);
      // Upgrade rows saved before passwords were hashed.
      if (check.needsRehash) {
        await db.exec(
          DB,
          'UPDATE commerza_admin_users SET password = @pw WHERE id = @id',
          { id: staff.id, pw: hashStaffPassword(password) }
        );
      }
    }
  }

  if (!valid) {
    return res.status(401).json({ status: 'false', message: 'Invalid admin credentials' });
  }

  const session = await createSession({
    userType: 'admin',
    subjectId: staffId,
    subjectKey: String(email).trim().toLowerCase(),
    payload: {
      plid: 0,
      staffId,
      userName: String(email).trim(),
      role: adminRole,
      userType: 'admin',
    },
  });

  res.json({
    status: 'true',
    token: session.token,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresIn,
    admin: { email, name: adminName, role: adminRole },
  });
}));

router.post('/api/admin/refresh', refreshLimiter, asyncHandler(async (req, res) => {
  const rawToken = (req.body && (req.body.refreshToken || req.body.RefreshToken)) || '';
  const result = await rotateSession(rawToken, 'admin', async (t, row) => {
    const payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : (row.payload_json || {});
    return (await currentAdminRole(payload, t)) ? null : 'Your session is no longer valid. Please sign in again.';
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

router.post('/api/admin/logout', ...guard, asyncHandler(async (req, res) => {
  await revokeSession(req.user?.sid);
  res.json({ status: 'true', message: 'Signed out' });
}));

// ---- Dashboard Stats -----------------------------------------------------------------------
router.get('/api/admin/stats', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const [
    totalShops, pendingShops, totalProducts, pendingProducts,
    totalOrders, deliveredOrders, orderRevenue, subscriptionRevenue,
    openDisputes, pendingSubPayments, pendingTopups, totalCoupons, totalAdminUsers,
    paidMembers, blockedMembers, topupWalletTotal, incomeWalletTotal, pendingWithdrawals, kycApproved,
    latestOrders, salesTrend, orderStatusBreakdown, deliveryBreakdown,
  ] = await Promise.all([
    db.scalar(DB, 'SELECT COUNT(*)::int FROM portal_master'),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM portal_master WHERE COALESCE(isverified, 0) = 0'),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM ims_subproduct WHERE COALESCE(isverified, 0) <> 3'), // 3 = deleted by seller
    db.scalar(DB, 'SELECT COUNT(*)::int FROM ims_subproduct WHERE COALESCE(isverified, 0) = 0'),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_orders'),
    db.scalar(DB, "SELECT COUNT(*)::int FROM commerza_orders WHERE fulfillment_status = 'delivered'"),
    db.scalar(DB, 'SELECT COALESCE(SUM(total_amount), 0)::numeric(12,2) FROM commerza_orders'),
    db.scalar(DB, "SELECT COALESCE(SUM(amount_paid), 0)::numeric(12,2) FROM commerza_partner_subscriptions WHERE status = 'approved'"),
    db.scalar(DB, "SELECT COUNT(*)::int FROM commerza_disputes WHERE status = 'open'"),
    db.scalar(DB, "SELECT COUNT(*)::int FROM commerza_partner_subscriptions WHERE status = 'pending'"),
    (async () => {
      const pCnt = await db.scalar(DB, "SELECT COUNT(*)::int FROM commerza_partner_topup_requests WHERE status = 'pending'");
      const mCnt = await db.scalar('affiliate', "SELECT COUNT(*)::int FROM dbo.tbl_deposit_request WHERE lower(COALESCE(status,'')) = 'pending'").catch(() => 0);
      return Number(pCnt || 0) + Number(mCnt || 0);
    })(),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_coupons WHERE is_active = true'),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_admin_users WHERE is_active = true'),
    db.scalar(DB, "SELECT COUNT(DISTINCT pm.pmid)::int FROM portal_master pm JOIN commerza_partner_subscriptions s ON s.pmid = pm.pmid AND s.status = 'approved' WHERE COALESCE(pm.active, true) = true"),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM portal_master WHERE COALESCE(active, true) = false'),
    db.scalar(DB, "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE wallet_type = 'topup' AND status != 'rejected'"),
    db.scalar(DB, "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(12,2) FROM commerza_partner_wallet_tx WHERE wallet_type = 'income' AND status != 'rejected'"),
    db.scalar(DB, "SELECT COUNT(*)::int FROM commerza_partner_withdrawals WHERE status = 'pending'"),
    db.scalar(DB, "SELECT COUNT(*)::int FROM commerza_shop_details WHERE kyc_all_status = 'APPROVED'"),
    db.query(
      DB,
      `SELECT o.id, o.order_number, o.customer_name, o.total_amount, o.delivery_method, o.fulfillment_status, o.created_at, pm.companyname
       FROM commerza_orders o
       LEFT JOIN portal_master pm ON pm.pmid = o.pmid
       ORDER BY o.id DESC LIMIT 6`
    ),
    db.query(
      DB,
      `SELECT to_char(d::date, 'Mon DD') AS label,
              COALESCE(COUNT(o.id), 0)::int AS orders,
              COALESCE(SUM(o.total_amount), 0)::numeric(12,2) AS revenue
       FROM generate_series(CURRENT_DATE - interval '6 days', CURRENT_DATE, interval '1 day') AS d
       LEFT JOIN commerza_orders o ON o.created_at::date = d::date
       GROUP BY d::date
       ORDER BY d::date ASC`
    ),
    db.query(DB, 'SELECT fulfillment_status AS label, COUNT(*)::int AS value FROM commerza_orders GROUP BY fulfillment_status'),
    db.query(DB, 'SELECT delivery_method AS label, COUNT(*)::int AS value FROM commerza_orders GROUP BY delivery_method'),
  ]);
  res.json({
    status: 'true',
    stats: {
      totalShops,
      pendingShops,
      totalProducts,
      pendingProducts,
      totalOrders,
      deliveredOrders,
      orderRevenue: Number(orderRevenue || 0),
      subscriptionRevenue: Number(subscriptionRevenue || 0),
      openDisputes,
      pendingPayments: Number(pendingSubPayments || 0) + Number(pendingTopups || 0),
      pendingTopups: Number(pendingTopups || 0),
      totalCoupons,
      totalAdminUsers,
      memberSummary: {
        paid: Number(paidMembers || 0),
        free: Math.max(0, Number(totalShops || 0) - Number(paidMembers || 0) - Number(blockedMembers || 0)),
        blocked: Number(blockedMembers || 0),
      },
      walletSummary: {
        topupWalletTotal: Number(topupWalletTotal || 0),
        incomeWalletTotal: Number(incomeWalletTotal || 0),
        pendingWithdrawals: Number(pendingWithdrawals || 0),
      },
      kycSummary: {
        approved: Number(kycApproved || 0),
        pending: Math.max(0, Number(totalShops || 0) - Number(kycApproved || 0)),
      },
      latestOrders: latestOrders || [],
      salesTrend: salesTrend || [],
      orderStatusBreakdown: orderStatusBreakdown || [],
      deliveryBreakdown: deliveryBreakdown || [],
    },
  });
}));

// ---- Package Plans & Payment Verification --------------------------------------------------
/**
 * GST rate for an HSN / SAC code on Package Plans: the form fills the GST rate as the admin types the code.
 * SAC codes (99xxxx, services such as packages) are 18 %; goods codes use the product HSN table (src/lib/gstRates.js).
 */
router.get('/api/admin/gst', ...guard, asyncHandler(async (req, res) => {
  const code = String(req.query.hsn || '').replace(/[\s.-]/g, '');
  if (!/^\d{4,8}$/.test(code)) return res.status(400).json({ status: 'false', message: 'HSN / SAC code must be 4 to 8 digits' });
  if (code.startsWith('99')) {
    return res.json({ status: 'true', hsn: code, rate: 18, description: 'Services (SAC)', slab: null });
  }
  const out = require('../lib/gstRates').gstForHsn(code, req.query.price);
  if (out.error) return res.status(400).json({ status: 'false', message: out.error });
  res.json({ status: 'true', ...out });
}));

router.get('/api/admin/packages', ...guard, asyncHandler(async (req, res) => {
  await Promise.all([ensureCommerzaSchema(), ensureBusinessPackageSchema()]);
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const search = String(req.query.search || '').trim();
  const type = String(req.query.type || '').trim();
  const conditions = [];
  const params = { limit, offset };
  if (search) { conditions.push('(name ILIKE @q OR code ILIKE @q OR package_type ILIKE @q)'); params.q = `%${search}%`; }
  if (type) { conditions.push('lower(package_type) = lower(@type)'); params.type = type; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [total, packages] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_packages ${where}`, params),
    // holders: members who hold an area package now (approved, not expired) or are buying it (paying / pending);
    // the Member Portal hides a held area package from everyone else.
    db.query(DB, `SELECT p.*, ${packageOfferProjection('p')},
        CASE WHEN p.area_level IS NULL THEN '[]'::json ELSE COALESCE((
          SELECT json_agg(json_build_object('id', h.id, 'login', h.member_login, 'name', h.member_name, 'status', h.status, 'expiresAt', h.expires_at,
            'areaConflict', h.area_conflict, 'areaNames', CASE WHEN h.area_level IS NULL THEN NULL ELSE concat_ws(', ', NULLIF(h.area_pincodes, ''), h.area_taluk, h.area_zone, h.area_district, h.area_state) END) ORDER BY h.id)
          FROM dbo.commerza_member_package_requests h
          WHERE h.package_id = p.id AND h.area = 'partner'
            AND (h.status IN ('paying', 'pending') OR (h.status = 'approved' AND (h.expires_at IS NULL OR h.expires_at > NOW())))
        ), '[]'::json) END AS holders
      FROM commerza_packages p ${where} ORDER BY p.sort_order ASC, p.id ASC LIMIT @limit OFFSET @offset`, params),
  ]);
  res.json({ status: 'true', packages, pagination: buildPagination(page, limit, total) });
}));

// ---- Package types (Package Plans tabs + partner signup pills) ------------------------------
router.get('/api/admin/package-types', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query(
    DB,
    'SELECT id, name, area, is_active, is_system, sort_order, menu_keys FROM dbo.commerza_package_types ORDER BY sort_order, id'
  );
  const types = rows.map((t) => ({
    id: t.id,
    name: t.name,
    area: t.area,
    is_active: t.is_active,
    is_system: t.is_system,
    sort_order: t.sort_order,
    can_add_products: partnerMenus.typeAllowsProducts(t),
  }));
  res.json({ status: 'true', types });
}));

function packageTypeName(value) {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  const error = checkText(name, 'Type name', { required: true, min: 2, max: 60 });
  return { name, error };
}

router.post('/api/admin/package-types', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { name, error } = packageTypeName(req.body?.name);
  if (error) return res.status(400).json({ status: 'false', message: error });
  const exists = await db.scalar(DB, 'SELECT 1 FROM dbo.commerza_package_types WHERE lower(name) = lower(@name)', { name });
  if (exists) return res.status(409).json({ status: 'false', message: `"${name}" already exists` });
  const type = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_package_types (name, area, is_active, sort_order)
     VALUES (@name, 'partner', @active, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM dbo.commerza_package_types))
     RETURNING id, name, area, is_active, is_system, sort_order`,
    { name, active: req.body?.isActive !== false }
  );
  res.status(201).json({ status: 'true', type });
}));

router.put('/api/admin/package-types/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  const result = await db.tx(DB, async (t) => {
    const current = await t.queryOne('SELECT * FROM dbo.commerza_package_types WHERE id = @id FOR UPDATE', { id });
    if (!current) return { code: 404, message: 'Type not found' };
    let name = current.name;
    if (b.name !== undefined) {
      const parsed = packageTypeName(b.name);
      if (parsed.error) return { code: 400, message: parsed.error };
      if (parsed.name !== current.name) {
        if (current.is_system) return { code: 400, message: `"${current.name}" is a built-in type and cannot be renamed` };
        const clash = await t.scalar(
          'SELECT 1 FROM dbo.commerza_package_types WHERE lower(name) = lower(@name) AND id <> @id', { name: parsed.name, id }
        );
        if (clash) return { code: 409, message: `"${parsed.name}" already exists` };
        name = parsed.name;
        // Plans of a partner type are linked by name: carry them over to the new name.
        await t.exec('UPDATE commerza_packages SET package_type = @name WHERE lower(package_type) = lower(@old)', { name, old: current.name });
      }
    }
    let nextMenuKeys = current.menu_keys;
    if (b.canAddProducts !== undefined) {
      const want = Boolean(b.canAddProducts);
      const parsed = partnerMenus.menuKeysForStorage(current, partnerMenus.resolveMenuKeys({ ...current, menu_keys: { ...(current.menu_keys || {}), canAddProducts: want } }), want);
      if (!parsed.error) nextMenuKeys = parsed.value;
      if (current.area === 'partner') {
        await t.exec('UPDATE commerza_packages SET can_add_products = @canAdd WHERE lower(package_type) = lower(@name)', { canAdd: want, name });
      }
    }
    const type = await t.queryOne(
      `UPDATE dbo.commerza_package_types
       SET name = @name, is_active = COALESCE(@active, is_active), menu_keys = @menuKeys::jsonb, updated_at = NOW()
       WHERE id = @id
       RETURNING id, name, area, is_active, is_system, sort_order, menu_keys`,
      {
        id,
        name,
        active: b.isActive === undefined ? null : Boolean(b.isActive),
        menuKeys: nextMenuKeys == null ? null : JSON.stringify(nextMenuKeys),
      }
    );
    return {
      type: type ? {
        id: type.id,
        name: type.name,
        area: type.area,
        is_active: type.is_active,
        is_system: type.is_system,
        sort_order: type.sort_order,
        can_add_products: partnerMenus.typeAllowsProducts(type),
      } : null,
    };
  });
  if (!result.type) return res.status(result.code).json({ status: 'false', message: result.message });
  res.json({ status: 'true', type: result.type });
}));

router.delete('/api/admin/package-types/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const result = await db.tx(DB, async (t) => {
    const current = await t.queryOne('SELECT * FROM dbo.commerza_package_types WHERE id = @id FOR UPDATE', { id });
    if (!current) return { code: 404, message: 'Type not found' };
    if (current.is_system) return { code: 400, message: `"${current.name}" is a built-in type and cannot be deleted. Switch it to N to hide it.` };
    const plans = Number(await t.scalar(
      'SELECT COUNT(*)::int FROM commerza_packages WHERE lower(package_type) = lower(@name)', { name: current.name }
    ));
    if (plans > 0) {
      return { code: 409, message: `"${current.name}" has ${plans} package${plans === 1 ? '' : 's'}. Delete them first, or switch the type to N to hide it.` };
    }
    await t.exec('DELETE FROM dbo.commerza_package_types WHERE id = @id', { id });
    return { deleted: true };
  });
  if (!result.deleted) return res.status(result.code).json({ status: 'false', message: result.message });
  res.json({ status: 'true', message: 'Type deleted' });
}));

// ---- Partner Menu Access: which partner-panel menus each shop type sees (src/lib/partnerMenus.js) ---------
function menuAccessRow(t) {
  return {
    id: t.id,
    name: t.name,
    area: t.area,
    is_active: t.is_active,
    is_system: t.is_system,
    isCustom: t.menu_keys != null,
    menuKeys: partnerMenus.resolveMenuKeys(t),
    defaultKeys: partnerMenus.defaultMenuKeys(t),
  };
}

router.get('/api/admin/partner-menus', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const types = await db.query(
    DB,
    'SELECT id, name, area, is_active, is_system, sort_order, menu_keys FROM dbo.commerza_package_types ORDER BY sort_order, id'
  );
  res.json({ status: 'true', groups: partnerMenus.menuCatalogue(), types: types.map(menuAccessRow) });
}));

// Body: { menuKeys: string[] } to set the menus, or { menuKeys: null } to go back to the type's defaults.
router.put('/api/admin/package-types/:id/menus', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const type = await db.queryOne(DB, 'SELECT id, name, area, menu_keys FROM dbo.commerza_package_types WHERE id = @id', { id });
  if (!type) return res.status(404).json({ status: 'false', message: 'Type not found' });
  const parsed = partnerMenus.menuKeysForStorage(
    type,
    req.body?.menuKeys === undefined ? undefined : req.body.menuKeys,
    req.body?.canAddProducts === undefined ? undefined : Boolean(req.body.canAddProducts)
  );
  if (parsed.error) return res.status(400).json({ status: 'false', message: parsed.error });
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_package_types SET menu_keys = @menus::jsonb, updated_at = NOW()
     WHERE id = @id
     RETURNING id, name, area, is_active, is_system, sort_order, menu_keys`,
    { id, menus: parsed.value == null ? null : JSON.stringify(parsed.value) }
  );
  clearPartnerMenuCache();
  res.json({ status: 'true', type: menuAccessRow(row) });
}));

router.get('/api/admin/offer-purchases', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensurePrimeMeetingSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const search = String(req.query.search || '').trim();
  const searchWhere = search
    ? 'WHERE (buyer_name ILIKE @q OR buyer_id ILIKE @q OR package_name ILIKE @q)'
    : '';
  const params = search ? { q: `%${search}%`, limit, offset } : { limit, offset };
  const offerPurchasesSql = `
    SELECT 'partner'::text AS package_type, s.id AS purchase_id, s.pmid::text AS buyer_id,
           COALESCE(NULLIF(pm.companyname, ''), 'Partner ' || s.pmid::text) AS buyer_name,
           s.package_name, s.list_price, s.offer_price, s.amount_paid AS amount_charged,
           s.created_at AS purchased_at, s.offer_started_at, s.offer_ends_at, s.status
    FROM commerza_partner_subscriptions s
    LEFT JOIN portal_master pm ON pm.pmid = s.pmid
    WHERE s.offer_price IS NOT NULL AND s.status <> 'rejected'
    UNION ALL
    SELECT 'town_franchise'::text, purchase.id, purchase.member_regno::text,
           COALESCE(NULLIF(f.owner_name, ''), 'Member ' || purchase.member_regno::text),
           purchase.package_name, purchase.list_price, purchase.offer_price, purchase.amount,
           purchase.purchased_at, purchase.offer_started_at, purchase.offer_ends_at, purchase.status
    FROM dbo.commerza_franchise_purchases purchase
    LEFT JOIN dbo.commerza_franchises f ON f.id = purchase.franchise_id
    WHERE purchase.offer_price IS NOT NULL
      AND purchase.payment_status = 'paid_wallet'
      AND purchase.status NOT IN ('paying', 'refunded')
    UNION ALL
    SELECT 'prime_seller'::text, pay.id, pay.pmid::text,
           COALESCE(NULLIF(pm.companyname, ''), 'Partner ' || pay.pmid::text),
           pkg.name, pay.list_price, pay.offer_price, pay.amount,
           pay.created_at, pay.offer_started_at, pay.offer_ends_at, 'approved'::text
    FROM dbo.commerza_prime_payments pay
    LEFT JOIN dbo.commerza_prime_packages pkg ON pkg.id = pay.package_id
    LEFT JOIN portal_master pm ON pm.pmid = pay.pmid
    WHERE pay.offer_price IS NOT NULL AND pay.purpose = 'registration'
  `;
  const [total, purchases] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM (${offerPurchasesSql}) offer_purchases ${searchWhere}`, params),
    db.query(
      DB,
      `SELECT *, GREATEST(list_price - offer_price, 0)::numeric(12,2) AS discount_amount
       FROM (${offerPurchasesSql}) offer_purchases ${searchWhere}
       ORDER BY purchased_at DESC, purchase_id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({ status: 'true', purchases, pagination: buildPagination(page, limit, total) });
}));

router.post('/api/admin/packages', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const {
    code, name, description = '', minAmount, maxAmount, price,
    packageType = 'Seller', durationDays = 365, bonusDays = 0, maxProducts = 25,
    canAddProducts, localDeliveryAllowed = true, shiprocketAllowed = true, features = [], isActive = true,
  } = req.body || {};
  const typeRow = await db.queryOne(DB, 'SELECT id, name, area, menu_keys FROM dbo.commerza_package_types WHERE lower(name) = lower(@t) LIMIT 1', { t: String(packageType || 'Seller') });
  const allowProducts = canAddProducts !== undefined ? Boolean(canAddProducts) : partnerMenus.typeAllowsProducts(typeRow || { name: packageType });
  const offer = resolveOfferChange(req.body || {}, price);
  const commission = readPackageCommissions(req.body);
  const tax = readPackageTax(req.body);
  const area = readPackageArea(req.body);
  const validationErr = firstError([
    commission.error || null,
    tax.error || null,
    area.error,
    checkText(code, 'Package code', { required: true, min: 2, max: 40 }),
    checkText(name, 'Package name', { required: true, min: 2, max: 120 }),
    checkNumber(price, 'Package price', { required: true, min: 0, max: 10000000 }),
    checkNumber(durationDays, 'Duration (days)', { required: false, min: 1, max: 3650 }),
    checkNumber(bonusDays, 'Bonus days', { required: false, min: 0, max: 3650 }),
    Number.isInteger(Number(bonusDays)) ? null : 'Bonus days must be a whole number',
    offer.error || null,
    allowProducts ? checkNumber(maxProducts, 'Max products', { required: false, min: 1, max: 100000 }) : null,
    checkText(description, 'Description', { required: false, max: 500 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }
  const mrp = Number(price);
  const row = await db.queryOne(
    DB,
    `INSERT INTO commerza_packages (
       code, name, description, min_amount, max_amount, price, package_type,
       duration_days, bonus_days, offer_price, offer_starts_at, offer_ends_at,
       max_products, can_add_products, local_delivery_allowed, shiprocket_allowed, features_json, is_active,
       referral_commission_type, referral_commission_value,
       generation_commission_type, generation_commission_value,
       buyer_cashback_type, buyer_cashback_value, hsn_code, gst_rate,
       area_level, area_state, area_zone, area_district, area_taluk, area_pincodes, area_choose
     ) VALUES (
       @code, @name, @description, @minAmt, @maxAmt, @price, @pkgType,
       @durationDays, @bonusDays, @offerPrice,
       CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() END,
       CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() + (@offerDays || ' days')::interval END,
       @maxProducts, @canAdd, @local, @sr, @features::jsonb, @active, @commType, @commValue,
       @genType, @genValue, @cbType, @cbValue, @hsn, @gst,
       @areaLevel, @areaState, @areaZone, @areaDistrict, @areaTaluk, @areaPincodes, @areaChoose
     ) RETURNING *`,
    {
      areaChoose: area.choose,
      areaLevel: area.level, areaState: area.state, areaZone: area.zone, areaDistrict: area.district, areaTaluk: area.taluk, areaPincodes: area.pincodes,
      code: String(code).toUpperCase().trim(),
      hsn: tax.hsnCode,
      gst: tax.gstRate,
      name: String(name).trim(),
      description,
      minAmt: minAmount !== undefined ? Number(minAmount) : mrp,
      maxAmt: maxAmount !== undefined ? Number(maxAmount) : mrp,
      price: mrp,
      pkgType: String(packageType || 'Seller'),
      durationDays: parseInt(durationDays, 10),
      bonusDays: parseInt(bonusDays, 10),
      offerPrice: offer.offerPrice,
      offerDays: offer.offerDays,
      maxProducts: allowProducts ? parseInt(maxProducts, 10) : 0,
      canAdd: allowProducts,
      local: Boolean(localDeliveryAllowed),
      sr: Boolean(shiprocketAllowed),
      features: JSON.stringify(Array.isArray(features) ? features : []),
      active: Boolean(isActive),
      commType: commission.type,
      commValue: commission.value,
      genType: commission.generationType,
      genValue: commission.generationValue,
      cbType: commission.cashbackType,
      cbValue: commission.cashbackValue,
    }
  );
  res.status(201).json({ status: 'true', pkg: row });
}));

router.put('/api/admin/packages/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  const current = await db.queryOne(
    DB,
    `SELECT price, offer_price, referral_commission_type, referral_commission_value,
            (offer_price IS NOT NULL AND offer_starts_at <= NOW() AND offer_ends_at > NOW()) AS offer_active
     FROM commerza_packages WHERE id = @id`,
    { id }
  );
  if (!current) return res.status(404).json({ status: 'false', message: 'Package not found' });
  const commission = referralCommissionUpdate(current, b);
  if (commission.error) return res.status(400).json({ status: 'false', message: commission.error });
  const regularPrice = b.price === undefined ? Number(current.price) : Number(b.price);
  const offer = resolveOfferChange(b, regularPrice);
  if (offer.error) return res.status(400).json({ status: 'false', message: offer.error });
  if (b.price !== undefined) {
    const priceError = checkNumber(regularPrice, 'Package price', { required: true, min: 0, max: 10000000 });
    if (priceError) return res.status(400).json({ status: 'false', message: priceError });
  }
  const resultingOfferPrice = offer.changed
    ? offer.offerPrice
    : (current.offer_active ? Number(current.offer_price) : null);
  if (resultingOfferPrice !== null && resultingOfferPrice >= regularPrice) {
    return res.status(400).json({ status: 'false', message: 'Update or clear the offer price before lowering the regular package price' });
  }
  const bonusDays = b.bonusDays === undefined ? null : Number(b.bonusDays);
  const tax = readPackageTax(b, { partial: true });
  const area = readPackageArea(b);
  const validationErr = firstError([
    tax.error || null,
    area.error,
    bonusDays !== null ? checkNumber(bonusDays, 'Bonus days', { required: true, min: 0, max: 3650 }) : null,
    bonusDays !== null && !Number.isInteger(bonusDays) ? 'Bonus days must be a whole number' : null,
  ]);
  if (validationErr) return res.status(400).json({ status: 'false', message: validationErr });
  const row = await db.queryOne(
    DB,
    `UPDATE commerza_packages
     SET code = COALESCE(@code, code),
         name = COALESCE(@name, name),
         description = COALESCE(@description, description),
         min_amount = COALESCE(@minAmt, min_amount),
         max_amount = COALESCE(@maxAmt, max_amount),
         price = COALESCE(@price, price),
         package_type = COALESCE(@pkgType, package_type),
         duration_days = COALESCE(@durationDays, duration_days),
         bonus_days = COALESCE(@bonusDays, bonus_days),
         offer_price = CASE WHEN @offerChanged THEN @offerPrice ELSE offer_price END,
         offer_starts_at = CASE WHEN @offerChanged THEN CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() END ELSE offer_starts_at END,
         offer_ends_at = CASE WHEN @offerChanged THEN CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() + (@offerDays || ' days')::interval END ELSE offer_ends_at END,
         max_products = COALESCE(@maxProducts, max_products),
         can_add_products = COALESCE(@canAdd, can_add_products),
         local_delivery_allowed = COALESCE(@local, local_delivery_allowed),
         shiprocket_allowed = COALESCE(@sr, shiprocket_allowed),
         features_json = COALESCE(@features::jsonb, features_json),
         is_active = COALESCE(@active, is_active),
         referral_commission_type = COALESCE(referral_commission_type, @commType),
         referral_commission_value = CASE WHEN referral_commission_type IS NULL THEN @commValue ELSE referral_commission_value END,
         generation_commission_type = CASE WHEN @genChanged THEN @genType ELSE generation_commission_type END,
         generation_commission_value = CASE WHEN @genChanged THEN @genValue ELSE generation_commission_value END,
         buyer_cashback_type = CASE WHEN @cbChanged THEN @cbType ELSE buyer_cashback_type END,
         buyer_cashback_value = CASE WHEN @cbChanged THEN @cbValue ELSE buyer_cashback_value END,
         hsn_code = COALESCE(@hsn, hsn_code),
         gst_rate = COALESCE(@gst::numeric, gst_rate),
         area_level = CASE WHEN @areaChanged THEN @areaLevel ELSE area_level END,
         area_state = CASE WHEN @areaChanged THEN @areaState ELSE area_state END,
         area_zone = CASE WHEN @areaChanged THEN @areaZone ELSE area_zone END,
         area_district = CASE WHEN @areaChanged THEN @areaDistrict ELSE area_district END,
         area_taluk = CASE WHEN @areaChanged THEN @areaTaluk ELSE area_taluk END,
         area_pincodes = CASE WHEN @areaChanged THEN @areaPincodes ELSE area_pincodes END,
         area_choose = CASE WHEN @areaChanged THEN @areaChoose ELSE area_choose END
     WHERE id = @id
     RETURNING *`,
    {
      id,
      areaChanged: area.changed,
      areaChoose: area.choose,
      areaLevel: area.level, areaState: area.state, areaZone: area.zone, areaDistrict: area.district, areaTaluk: area.taluk, areaPincodes: area.pincodes,
      hsn: tax.hsnCode,
      gst: tax.gstRate,
      code: b.code ? String(b.code).toUpperCase().trim() : null,
      name: b.name ?? null,
      description: b.description ?? null,
      minAmt: b.minAmount !== undefined ? Number(b.minAmount) : null,
      maxAmt: b.maxAmount !== undefined ? Number(b.maxAmount) : null,
      price: b.price !== undefined ? Number(b.price) : null,
      pkgType: b.packageType ?? null,
      durationDays: b.durationDays !== undefined ? parseInt(b.durationDays, 10) : null,
      bonusDays,
      offerChanged: offer.changed,
      offerPrice: offer.offerPrice,
      offerDays: offer.offerDays,
      maxProducts: b.canAddProducts === false ? 0 : (b.maxProducts !== undefined ? parseInt(b.maxProducts, 10) : null),
      canAdd: b.canAddProducts !== undefined ? Boolean(b.canAddProducts) : null,
      local: b.localDeliveryAllowed !== undefined ? Boolean(b.localDeliveryAllowed) : null,
      sr: b.shiprocketAllowed !== undefined ? Boolean(b.shiprocketAllowed) : null,
      features: Array.isArray(b.features) ? JSON.stringify(b.features) : null,
      active: b.isActive !== undefined ? Boolean(b.isActive) : null,
      commType: commission.type ?? null,
      commValue: commission.value ?? null,
      genChanged: commission.generationType !== undefined,
      genType: commission.generationType ?? null,
      genValue: commission.generationValue ?? null,
      cbChanged: commission.cashbackType !== undefined,
      cbType: commission.cashbackType ?? null,
      cbValue: commission.cashbackValue ?? null,
    }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Package not found' });
  res.json({ status: 'true', pkg: row });
}));

router.patch('/api/admin/packages/:id/toggle', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const active = Boolean(req.body?.is_active);
  const updated = await db.exec(DB, 'UPDATE commerza_packages SET is_active = @active WHERE id = @id', { id, active });
  if (!updated) return res.status(404).json({ status: 'false', message: 'Package not found' });
  res.json({ status: 'true', message: 'Package status updated' });
}));

/**
 * Delete a package (Package Plans page). Only a package nobody has bought or asked for can be deleted: purchases,
 * subscriptions and commissions keep pointing at their package, so a used one is hidden instead (Edit -> untick Available).
 */
const PACKAGE_DELETE = {
  partner: {
    table: 'commerza_packages',
    uses: [
      'SELECT COUNT(*)::int AS n FROM commerza_partner_subscriptions WHERE package_id = @id',
      "SELECT COUNT(*)::int AS n FROM dbo.commerza_member_package_requests WHERE package_id = @id AND area = 'partner'",
      "SELECT COUNT(*)::int AS n FROM dbo.commerza_referral_commissions WHERE package_id = @id AND source = 'partner'",
    ],
  },
  town_franchise: {
    table: 'commerza_franchise_packages',
    uses: [
      'SELECT COUNT(*)::int AS n FROM commerza_franchise_purchases WHERE package_id = @id',
      'SELECT COUNT(*)::int AS n FROM commerza_franchises WHERE package_id = @id',
      "SELECT COUNT(*)::int AS n FROM dbo.commerza_member_package_requests WHERE package_id = @id AND area = 'town_franchise'",
      "SELECT COUNT(*)::int AS n FROM dbo.commerza_referral_commissions WHERE package_id = @id AND source = 'town_franchise'",
    ],
  },
  prime_seller: {
    table: 'commerza_prime_packages',
    uses: [
      'SELECT COUNT(*)::int AS n FROM commerza_partner_prime WHERE package_id = @id',
      'SELECT COUNT(*)::int AS n FROM commerza_prime_payments WHERE package_id = @id',
      "SELECT COUNT(*)::int AS n FROM dbo.commerza_member_package_requests WHERE package_id = @id AND area = 'prime_seller'",
      "SELECT COUNT(*)::int AS n FROM dbo.commerza_referral_commissions WHERE package_id = @id AND source = 'prime_seller'",
    ],
  },
};
for (const [route, area] of [['packages', 'partner'], ['franchise-packages', 'town_franchise'], ['prime-packages', 'prime_seller']]) {
  router.delete(`/api/admin/${route}/:id`, ...guard, asyncHandler(async (req, res) => {
    await ensureCommerzaSchema();
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ status: 'false', message: 'Invalid package' });
    const { table, uses } = PACKAGE_DELETE[area];
    const result = await db.tx(DB, async (t) => {
      const pkg = await t.queryOne(`SELECT id, name FROM ${table} WHERE id = @id FOR UPDATE`, { id });
      if (!pkg) return { status: 404, message: 'Package not found' };
      let used = 0;
      for (const sql of uses) used += Number((await t.queryOne(sql, { id }))?.n || 0);
      if (used > 0) {
        return {
          status: 409,
          message: `"${pkg.name}" is already bought or requested by members, so it cannot be deleted. Edit it and untick "Available" to hide it instead.`,
        };
      }
      await t.exec(`DELETE FROM ${table} WHERE id = @id`, { id });
      return { status: 200, message: `"${pkg.name}" deleted.` };
    });
    if (result.status !== 200) return res.status(result.status).json({ status: 'false', message: result.message });
    return res.json({ status: 'true', message: result.message });
  }));
}

// ---- Master Settings (Company/Bank, Taxes/Commission, Logistics) ---------------------------
router.get('/api/admin/master-settings', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query(DB, 'SELECT setting_key, value_json FROM commerza_master_settings');
  const map = {};
  for (const r of rows) map[r.setting_key] = r.value_json;
  res.json({
    status: 'true',
    settings: {
      company: map.company || {
        companyName: 'Commerzaa Global',
        supportEmail: 'info@clusteroffer.com',
        supportPhone: '0120-4858585',
        upiId: 'commerzaa@upi',
        bankName: 'HDFC Bank',
        accountHolder: 'Commerzaa Global Pvt Ltd',
        accountNumber: '123456789012',
        ifscCode: 'HDFC0001234',
      },
      taxes: map.taxes || {
        defaultGstPercent: 18,
        platformCommissionPercent: 5,
        requireProductApproval: true,
        requireShopVerification: true,
      },
      logistics: map.logistics || {
        defaultLocalRadiusKm: 5,
        defaultLocalFee: 30,
        defaultLocalEta: '45-60 mins',
        shiprocketEnabledGlobally: true,
      },
    },
  });
}));

router.put('/api/admin/master-settings/:section', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const section = String(req.params.section || '').trim();
  if (!['company', 'taxes', 'logistics'].includes(section)) {
    return res.status(400).json({ status: 'false', message: 'Invalid master settings section' });
  }
  await db.query(
    DB,
    `INSERT INTO commerza_master_settings (setting_key, value_json, updated_at)
     VALUES (@key, @val::jsonb, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    { key: section, val: JSON.stringify(req.body || {}) }
  );
  res.json({ status: 'true', message: 'Master settings saved' });
}));

router.get('/api/admin/subscriptions', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim();
  const conds = ['1=1'];
  const params = { limit, offset };
  if (['pending', 'approved', 'rejected'].includes(statusFilter)) {
    conds.push('s.status = @statusFilter');
    params.statusFilter = statusFilter;
  }
  if (search) {
    conds.push('(pm.companyname ILIKE @q OR pm.comemailid ILIKE @q OR pm.mobileno ILIKE @q OR s.package_name ILIKE @q OR COALESCE(s.transaction_ref, \'\') ILIKE @q)');
    params.q = `%${search}%`;
  }
  const where = conds.join(' AND ');
  const [total, subscriptions] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int
       FROM commerza_partner_subscriptions s
       LEFT JOIN portal_master pm ON pm.pmid = s.pmid
       WHERE ${where}`,
      params
    ),
    db.query(
      DB,
      `SELECT s.*, pm.companyname, pm.comemailid, pm.mobileno, pm.isverified AS shop_verified,
              pkg.code AS package_code,
              COALESCE(s.max_products, pkg.max_products) AS max_products,
              COALESCE(s.duration_days, pkg.duration_days) AS duration_days,
              COALESCE(s.features_json, pkg.features_json) AS features_json,
              s.bonus_days, s.effective_days
       FROM commerza_partner_subscriptions s
       LEFT JOIN portal_master pm ON pm.pmid = s.pmid
       LEFT JOIN commerza_packages pkg ON pkg.id = s.package_id
       WHERE ${where}
       ORDER BY s.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({ status: 'true', subscriptions, pagination: buildPagination(page, limit, total) });
}));

router.patch('/api/admin/subscriptions/:id/review', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const { action, verifiedAmount, remark: rawRemark, admin_remark } = req.body || {};
  const remark = String(rawRemark ?? admin_remark ?? '');
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  }

  const sub = await db.queryOne(
    DB,
    `SELECT s.*, COALESCE(s.effective_days, s.duration_days, pkg.duration_days, 365) AS activation_days,
            COALESCE(s.commission_base_amount, s.list_price, pkg.price, s.amount_expected, 0) AS commission_basis,
            pkg.referral_commission_type, pkg.referral_commission_value
     FROM commerza_partner_subscriptions s
     LEFT JOIN commerza_packages pkg ON pkg.id = s.package_id
     WHERE s.id = @id`,
    { id }
  );
  if (!sub) return res.status(404).json({ status: 'false', message: 'Subscription request not found' });
  if (sub.status !== 'pending') {
    return res.status(409).json({ status: 'false', message: `This package payment is already ${sub.status}.` });
  }

  // Top-Up Wallet purchases: the amount was already taken from the wallet and held, so it is not re-entered
  // at approval, and a rejection refunds it to the wallet.
  const paidFromWallet = sub.payment_method === 'topup_wallet';
  let referralCommissionArgs = null;
  const done = await db.tx(DB, async (t) => {
    if (action === 'approve') {
      const amount = paidFromWallet || verifiedAmount === undefined
        ? Number(sub.amount_paid || sub.amount_expected)
        : Number(verifiedAmount);
      const updated = await t.exec(
        `UPDATE commerza_partner_subscriptions
         SET status = 'approved',
             amount_paid = @amount,
             admin_remark = @remark,
             verified_by = @admin,
             starts_at = NOW(),
             expires_at = NOW() + (@days || ' days')::interval,
             updated_at = NOW()
         WHERE id = @id AND status = 'pending'`,
        { id, amount, remark: String(remark), admin: req.user.userName || 'admin', days: Number(sub.activation_days) }
      );
      if (!updated) return false; // already reviewed by another request
      // Verify the partner shop & delivery settings so they can immediately add products
      await t.query(
        'UPDATE portal_master SET isverified = 1, active = true WHERE pmid = @pmid',
        { pmid: sub.pmid }
      );
      await t.query(
        `INSERT INTO commerza_shop_delivery_settings (pmid, delivery_verified)
         VALUES (@pmid, true)
         ON CONFLICT (pmid) DO UPDATE SET delivery_verified = true, updated_at = NOW()`,
        { pmid: sub.pmid }
      );

      referralCommissionArgs = {
        source: 'partner',
        purchaseId: Number(sub.id),
        buyerPmid: Number(sub.pmid),
        package: {
          id: Number(sub.package_id || 0),
          name: sub.package_name,
          referral_commission_type: sub.referral_commission_type,
          referral_commission_value: sub.referral_commission_value,
        },
        amountPaid: amount,
        commissionBaseAmount: Number(sub.commission_basis || 0),
      };
      if (amount > 0) await payReferralCommission(referralCommissionArgs, t);
    } else {
      const updated = await t.exec(
        `UPDATE commerza_partner_subscriptions
         SET status = 'rejected',
             admin_remark = @remark,
             verified_by = @admin,
             updated_at = NOW()
         WHERE id = @id AND status = 'pending'`,
        { id, remark: String(remark || 'Payment verification failed'), admin: req.user.userName || 'admin' }
      );
      if (!updated) return false;
      const refund = Number(sub.amount_paid || 0);
      if (paidFromWallet && refund > 0) {
        await t.exec(
          `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, status)
           VALUES (@pmid, 'topup', 'credit', 'package_refund', @amount, @desc, 'completed')`,
          { pmid: sub.pmid, amount: refund, desc: `Refund: ${sub.package_name} request rejected` }
        );
      }
    }
    return true;
  });
  if (!done) {
    return res.status(409).json({ status: 'false', message: 'This package request was already reviewed.' });
  }

  if (action === 'approve') announceProvider(sub.pmid);

  let commissionNote = '';
  if (action === 'approve' && referralCommissionArgs?.amountPaid > 0) {
    await payReferralCommission(referralCommissionArgs);
    const ledger = await db.queryOne(
      DB,
      "SELECT status FROM dbo.commerza_referral_commissions WHERE source = 'partner' AND purchase_id = @id",
      { id }
    );
    if (['failed', 'pending'].includes(String(ledger?.status))) commissionNote = '. Referral commission needs admin attention';
  }

  const rejectNote = paidFromWallet && Number(sub.amount_paid || 0) > 0 ? ` and ₹${Number(sub.amount_paid)} refunded to the Top-Up Wallet` : '';
  res.json({
    status: 'true',
    message: action === 'approve'
      ? `Subscription approved and shop unlocked${commissionNote}`
      : `Subscription rejected${rejectNote}`,
  });
}));

router.get('/api/admin/renewals', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  await ensurePrimeMeetingSchema();
  const [partnerRows, franchiseRows] = await Promise.all([
    db.query(
      DB,
      `SELECT s.id, s.pmid, s.package_name, s.amount_paid, s.expires_at, pm.companyname AS customer_name,
              pl.loginid, pl.emailid, pl.phone, 'partner' AS package_type,
              FLOOR(EXTRACT(EPOCH FROM (s.expires_at - NOW())) / 86400)::int AS days_remaining
       FROM commerza_partner_subscriptions s
       LEFT JOIN portal_master pm ON pm.pmid = s.pmid
       LEFT JOIN LATERAL (SELECT loginid, emailid, phone FROM portal_login WHERE pmid = s.pmid ORDER BY plid LIMIT 1) pl ON TRUE
       WHERE s.status = 'approved' AND s.expires_at IS NOT NULL
         AND s.expires_at <= NOW() + interval '30 days'
         AND NOT EXISTS (
           SELECT 1 FROM commerza_partner_subscriptions newer
           WHERE newer.pmid = s.pmid AND newer.status = 'approved' AND newer.id > s.id
         )`
    ),
    db.query(
      DB,
      `SELECT f.id, f.member_regno AS pmid, f.package_name, f.package_amount AS amount_paid,
              f.expires_at, f.name AS customer_name, f.email AS emailid, f.phone, 'town_franchise' AS package_type,
              FLOOR(EXTRACT(EPOCH FROM (f.expires_at - NOW())) / 86400)::int AS days_remaining
       FROM dbo.commerza_franchises f
       WHERE f.approval_status = 'approved' AND f.expires_at IS NOT NULL
         AND f.expires_at <= NOW() + interval '30 days'`
    ),
  ]);
  const primeRows = await db.query(
    DB,
    `SELECT p.pmid AS id, p.pmid, pkg.name AS package_name, pay.amount AS amount_paid,
            p.expires_at, COALESCE(pm.companyname, pl.loginid, 'Partner ' || p.pmid::text) AS customer_name,
            pl.loginid, pl.emailid, pl.phone, 'prime_seller' AS package_type,
            FLOOR(EXTRACT(EPOCH FROM (p.expires_at - NOW())) / 86400)::int AS days_remaining
     FROM dbo.commerza_partner_prime p
     LEFT JOIN dbo.commerza_prime_packages pkg ON pkg.id = p.package_id
     LEFT JOIN portal_master pm ON pm.pmid = p.pmid
     LEFT JOIN LATERAL (SELECT loginid, emailid, phone FROM portal_login WHERE pmid = p.pmid ORDER BY plid LIMIT 1) pl ON TRUE
     LEFT JOIN LATERAL (
       SELECT amount FROM dbo.commerza_prime_payments x
       WHERE x.pmid = p.pmid AND x.purpose = 'registration'
       ORDER BY x.id DESC LIMIT 1
     ) pay ON TRUE
     WHERE p.status = 'approved' AND p.expires_at IS NOT NULL
       AND p.expires_at <= NOW() + interval '30 days'`
  );
  const renewals = [...partnerRows, ...franchiseRows, ...primeRows]
    .sort((a, b) => new Date(a.expires_at).getTime() - new Date(b.expires_at).getTime());
  res.json({ status: 'true', renewals, noticeDays: 30 });
}));

router.patch('/api/admin/renewals/:type/:id/extend', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensurePrimeMeetingSchema();
  const type = String(req.params.type || '').toLowerCase();
  const id = parseInt(req.params.id, 10) || 0;
  const days = Number(req.body?.days);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!id || !['partner', 'town_franchise', 'prime_seller'].includes(type)) {
    return res.status(400).json({ status: 'false', message: 'Select a valid renewal record' });
  }
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    return res.status(400).json({ status: 'false', message: 'Extension must be between 1 and 3650 days' });
  }

  const result = await db.tx(DB, async (t) => {
    let oldExpires;
    let updateSql;
    let params = { id, days };
    if (type === 'partner') {
      oldExpires = await t.queryOne('SELECT expires_at FROM commerza_partner_subscriptions WHERE id = @id AND status = \'approved\'', { id });
      updateSql = `UPDATE commerza_partner_subscriptions
        SET expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + (@days || ' days')::interval,
            updated_at = NOW()
        WHERE id = @id AND status = 'approved' RETURNING expires_at`;
    } else if (type === 'town_franchise') {
      oldExpires = await t.queryOne("SELECT expires_at FROM dbo.commerza_franchises WHERE id = @id AND approval_status = 'approved'", { id });
      updateSql = `UPDATE dbo.commerza_franchises
        SET expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + (@days || ' days')::interval,
            starts_at = COALESCE(starts_at, NOW()), status = 'ACTIVE', updated_at = NOW()
        WHERE id = @id AND approval_status = 'approved' RETURNING expires_at`;
    } else {
      params.pmid = id;
      oldExpires = await t.queryOne("SELECT expires_at FROM dbo.commerza_partner_prime WHERE pmid = @pmid AND status = 'approved'", { pmid: id });
      updateSql = `UPDATE dbo.commerza_partner_prime
        SET expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + (@days || ' days')::interval,
            starts_at = COALESCE(starts_at, NOW()), is_active = TRUE, updated_at = NOW()
        WHERE pmid = @pmid AND status = 'approved' RETURNING expires_at`;
    }
    if (!oldExpires) return null;
    const updated = await t.queryOne(updateSql, params);
    if (!updated) return null;
    await t.query(
      `INSERT INTO dbo.commerza_package_renewal_audit
       (package_type, record_id, old_expires_at, new_expires_at, extension_days, reason, extended_by)
       VALUES (@type, @id, @old, @new, @days, @reason, @by)`,
      {
        type,
        id: type === 'partner' ? id : (type === 'town_franchise' ? id : params.pmid),
        old: oldExpires.expires_at,
        new: updated.expires_at,
        days,
        reason,
        by: req.user.userName || 'admin',
      }
    );
    if (type === 'partner') {
      const sub = await t.queryOne('SELECT pmid FROM commerza_partner_subscriptions WHERE id = @id', { id });
      if (sub?.pmid) await t.query('UPDATE portal_master SET active = TRUE WHERE pmid = @pmid', { pmid: sub.pmid });
    }
    return updated;
  });
  if (!result) return res.status(404).json({ status: 'false', message: 'Approved package activation not found' });
  res.json({ status: 'true', message: `Activation extended by ${days} days`, expiresAt: result.expires_at });
}));

// ---- Shop Verification ---------------------------------------------------------------------
router.get('/api/admin/shops', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase(); // 'all' | 'pending' | 'verified' | 'rejected'
  const search = String(req.query.search || '').trim();
  const conds = ['1=1'];
  const params = { limit, offset };
  if (statusFilter === 'pending') conds.push('COALESCE(pm.isverified, 0) = 0');
  else if (statusFilter === 'verified') conds.push('COALESCE(pm.isverified, 0) = 1');
  else if (statusFilter === 'rejected') conds.push('COALESCE(pm.isverified, 0) = 2');
  else if (statusFilter === 'active') conds.push('COALESCE(pm.active, true) = true');
  else if (statusFilter === 'suspended') conds.push('COALESCE(pm.active, true) = false');
  if (search) {
    conds.push('(pm.companyname ILIKE @q OR pm.mobileno ILIKE @q OR pm.comemailid ILIKE @q OR COALESCE(pm.pincode, \'\') ILIKE @q OR COALESCE(pm.areaname, \'\') ILIKE @q OR COALESCE(sd.city, \'\') ILIKE @q)');
    params.q = `%${search}%`;
  }
  const where = conds.join(' AND ');

  const [total, shops] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int
       FROM portal_master pm
       LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
       WHERE ${where}`,
      params
    ),
    db.query(
      DB,
      `SELECT pm.pmid, pm.companyname, pm.mobileno, pm.comemailid, pm.address, pm.pincode,
              pm.areaname, pm.active, pm.isverified, pm.doc,
              ds.local_delivery_enabled, ds.local_pincodes, ds.local_radius_km, ds.local_fee,
              ds.local_eta_text, ds.shiprocket_enabled, ds.delivery_verified,
              sd.latitude, sd.longitude, sd.map_address, sd.city, sd.state, sd.landmark,
              sd.shop_category, sd.gst_number, sd.pan_number, sd.fssai_or_license,
              sd.bank_account_name, sd.bank_account_number, sd.bank_ifsc, sd.upi_id,
              sd.opening_time, sd.closing_time, sd.working_days,
              sd.shop_logo_url, sd.shop_banner_url, sd.is_profile_completed,
              sub.status AS subscription_status, sub.package_name AS subscription_package,
              sub.amount_paid AS subscription_amount_paid, sub.transaction_ref AS subscription_ref,
              sub.expires_at AS subscription_expires_at
       FROM portal_master pm
       LEFT JOIN commerza_shop_delivery_settings ds ON ds.pmid = pm.pmid
       LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
       LEFT JOIN LATERAL (
         SELECT status, package_name, amount_paid, transaction_ref, expires_at
         FROM commerza_partner_subscriptions s
         WHERE s.pmid = pm.pmid
         ORDER BY s.id DESC LIMIT 1
       ) sub ON TRUE
       WHERE ${where}
       ORDER BY pm.pmid DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({ status: 'true', shops, pagination: buildPagination(page, limit, total) });
}));

router.patch('/api/admin/shops/:pmid/verify', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = parseInt(req.params.pmid, 10);
  const { action, deliveryVerified } = req.body || {}; // action: 'approve' | 'reject'
  const isverified = action === 'approve' ? 1 : action === 'reject' ? 2 : 0;

  const updated = await db.exec(
    DB,
    'UPDATE portal_master SET isverified = @isverified, active = @active WHERE pmid = @pmid',
    { pmid, isverified, active: action !== 'reject' }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Shop not found' });

  await db.query(
    DB,
    `INSERT INTO commerza_shop_delivery_settings (pmid, delivery_verified)
     VALUES (@pmid, @dv)
     ON CONFLICT (pmid) DO UPDATE SET delivery_verified = @dv, updated_at = NOW()`,
    { pmid, dv: deliveryVerified !== undefined ? Boolean(deliveryVerified) : action === 'approve' }
  );

  if (action === 'approve') announceProvider(pmid);
  res.json({ status: 'true', message: `Shop ${action === 'approve' ? 'verified' : 'updated'}`, isverified });
}));

// ---- Product Approval ----------------------------------------------------------------------
router.get('/api/admin/products', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const statusFilter = req.query.status; // 'all' | 'pending' | 'approved' | 'rejected'
  const search = String(req.query.search || '').trim();
  const pmidFilter = parseInt(req.query.pmid || 0, 10) || 0;
  const catidFilter = parseInt(req.query.catid || 0, 10) || 0;
  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || 25, 10) || 25));
  const offset = (page - 1) * limit;

  // isverified 3 = deleted by the seller: never shown to admin.
  let where = 'COALESCE(sp.isverified, 0) <> 3';
  if (statusFilter === 'pending') where += ' AND COALESCE(sp.isverified, 0) = 0';
  else if (statusFilter === 'approved') where += ' AND COALESCE(sp.isverified, 0) = 1';
  else if (statusFilter === 'rejected') where += ' AND COALESCE(sp.isverified, 0) = 2';

  // source=single: products added one by one (QC approval); source=file: products from a seller's Excel upload.
  const UPLOADED = 'sp.sprid IN (SELECT sprid FROM commerza_product_meta WHERE upload_id IS NOT NULL)';
  if (req.query.source === 'single') where += ` AND NOT ${UPLOADED}`;
  else if (req.query.source === 'file') where += ` AND ${UPLOADED}`;
  if (pmidFilter > 0) where += ' AND mp.companyid = @pmidFilter';
  if (catidFilter > 0) where += ' AND mp.catid = @catidFilter';
  if (search) {
    where += ` AND (
      mp.producttitle ILIKE @q OR sp.subprcode ILIKE @q OR mp.productcode ILIKE @q
      OR pm.companyname ILIKE @q OR pc.catname ILIKE @q
    )`;
  }

  const params = { pmidFilter, catidFilter, q: `%${search}%`, limit, offset };
  const total = Number(await db.scalar(
    DB,
    `SELECT COUNT(*)::int
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN portal_master pm ON pm.pmid = mp.companyid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     WHERE ${where}`,
    params
  ) || 0);

  const products = await db.query(
    DB,
    `SELECT sp.sprid, sp.subprcode, sp.prskucode, sp.mprid, mp.producttitle, mp.productcode, mp.companyid AS pmid,
            pm.companyname, ${shopLogoSql('mp.companyid')} AS shop_logo, sd.gst_number AS merchant_gst, sd.is_profile_completed AS shop_completed,
            pc.gmid, gm.groupname, mp.catid, pc.catname, mp.subcategoryid, sc.scatname,
            mp.shotdescription, mp.fulldescription, mp.keyfeatures, mp.createddate,
            sp.qty, sp.stocknet, sp.unit, sp.color, sp.color_hex, sp.size, sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage,
            COALESCE(meta.variant_name, '') AS variant_name,
            sp.cashondelivery, sp.shippingcharges, sp.replacementday, sp.procurementsla, sp.specification,
            sp.productimages, sp.isactive, sp.isverified,
            COALESCE(sp.weight_kg, meta.weight_kg) AS weight_kg,
            COALESCE(sp.length_cms, meta.length_cm) AS length_cm,
            COALESCE(sp.breadth_cms, meta.breadth_cm) AS breadth_cm,
            COALESCE(sp.height_cms, meta.height_cm) AS height_cm,
            COALESCE(NULLIF(sp.hsn, ''), meta.hsn_code) AS hsn_code,
            COALESCE(NULLIF(sp.rejectremark, ''), meta.reject_remark) AS reject_remark
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN portal_master pm ON pm.pmid = mp.companyid
     LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     LEFT JOIN tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
     LEFT JOIN product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN commerza_product_meta meta ON meta.sprid = sp.sprid
     WHERE ${where}
     -- latest activity first: a product comes up when it, or any size of it, was added / edited / reviewed
     ORDER BY (SELECT MAX(COALESCE(s2.modifydate, s2.createddate)) FROM ims_subproduct s2 WHERE s2.mprid = mp.mprid) DESC NULLS LAST,
              mp.mprid DESC, sp.modifydate DESC NULLS LAST, sp.sprid DESC
     LIMIT @limit OFFSET @offset`,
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

  let statusWhere = 'COALESCE(sp.isverified, 0) <> 3'; // 3 = deleted by the seller
  if (statusFilter === 'pending') statusWhere += ' AND COALESCE(sp.isverified, 0) = 0';
  else if (statusFilter === 'approved') statusWhere += ' AND COALESCE(sp.isverified, 0) = 1';
  else if (statusFilter === 'rejected') statusWhere += ' AND COALESCE(sp.isverified, 0) = 2';

  const [merchantFacets, categoryFacets] = await Promise.all([
    db.query(
      DB,
      `SELECT pm.pmid, pm.companyname, COUNT(*)::int AS count
       FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       JOIN portal_master pm ON pm.pmid = mp.companyid
       WHERE ${statusWhere}
       GROUP BY pm.pmid, pm.companyname
       ORDER BY pm.companyname ASC`
    ).catch(() => []),
    db.query(
      DB,
      `SELECT pc.catid, pc.catname, COUNT(*)::int AS count
       FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       JOIN product_category pc ON pc.catid = mp.catid
       WHERE ${statusWhere}
       GROUP BY pc.catid, pc.catname
       ORDER BY pc.catname ASC`
    ).catch(() => []),
  ]);

  const enriched = products.map((p) => {
    const imgs = String(p.productimages || '').split(/[\^,|]+/).map((s) => s.trim()).filter(Boolean);
    return {
      ...p,
      thumbnail: imgs[0] || '',
      gallery: imgs,
      attributes: attrsBySprid[p.sprid] || [],
    };
  });

  res.json({
    status: 'true',
    products: enriched,
    facets: {
      merchants: merchantFacets || [],
      categories: categoryFacets || [],
    },
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
}));

// ----------------------------------------------------------------------------- Product File Uploads
// Files sellers imported through File Upload Product (partner panel): PDF, Excel or CSV, every shop.

/** WHERE on the file kind (?type=pdf|excel|csv) from the file name. */
const FILE_KIND_SQL = {
  pdf: "LOWER(u.file_name) LIKE '%.pdf'",
  excel: "(LOWER(u.file_name) LIKE '%.xls' OR LOWER(u.file_name) LIKE '%.xlsx')",
  csv: "LOWER(u.file_name) LIKE '%.csv'",
};

/** Uploaded files, newest first, with the seller and the QC status of the products in each file. */
router.get('/api/admin/product-file-uploads', ...guard, asyncHandler(async (req, res) => {
  await Promise.all([ensureCommerzaSchema(), ensureFileUploadSchema()]);
  const search = String(req.query.search || '').trim();
  const type = String(req.query.type || '').toLowerCase();
  const pmid = parseInt(req.query.pmid || 0, 10) || 0;
  const { page, limit, offset } = parsePagination(req.query, 25, 200);

  const conds = ['1 = 1'];
  if (FILE_KIND_SQL[type]) conds.push(FILE_KIND_SQL[type]);
  if (pmid > 0) conds.push('u.pmid = @pmid');
  if (search) conds.push('(u.file_name ILIKE @q OR pm.companyname ILIKE @q OR pm.mobileno ILIKE @q)');
  const where = conds.join(' AND ');
  const params = { pmid, q: `%${search}%`, limit, offset };

  const [total, uploads, kinds] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int FROM dbo.commerza_product_file_uploads u LEFT JOIN portal_master pm ON pm.pmid = u.pmid WHERE ${where}`,
      params
    ),
    db.query(
      DB,
      `SELECT u.id, u.pmid, u.file_name, u.product_count, u.created_at, u.deleted_at, u.replaced_by,
              COALESCE(NULLIF(pm.companyname, ''), 'Shop ' || u.pmid::text) AS shop_name, pm.mobileno,
              COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 0)::int AS pending,
              COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 1)::int AS approved,
              COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 2)::int AS rejected,
              COUNT(sp.sprid) FILTER (WHERE COALESCE(sp.isverified, 0) = 3)::int AS deleted
       FROM dbo.commerza_product_file_uploads u
       LEFT JOIN portal_master pm ON pm.pmid = u.pmid
       LEFT JOIN commerza_product_meta m ON m.upload_id = u.id
       LEFT JOIN ims_subproduct sp ON sp.sprid = m.sprid
       WHERE ${where}
       GROUP BY u.id, pm.companyname, pm.mobileno
       ORDER BY u.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
    // Files per kind for the filter chips (search / shop applied, kind ignored).
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS all,
              COUNT(*) FILTER (WHERE ${FILE_KIND_SQL.pdf})::int AS pdf,
              COUNT(*) FILTER (WHERE ${FILE_KIND_SQL.excel})::int AS excel,
              COUNT(*) FILTER (WHERE ${FILE_KIND_SQL.csv})::int AS csv
       FROM dbo.commerza_product_file_uploads u LEFT JOIN portal_master pm ON pm.pmid = u.pmid
       WHERE ${conds.filter((c) => !Object.values(FILE_KIND_SQL).includes(c)).join(' AND ')}`,
      params
    ),
  ]);

  res.json({
    status: 'true',
    uploads: uploads.map((u) => ({ ...u, kind: fileKind(u.file_name) })),
    counts: kinds || { all: 0, pdf: 0, excel: 0, csv: 0 },
    pagination: buildPagination(page, limit, Number(total) || 0),
  });
}));

/** The products imported from one uploaded file, with their QC status (deleted ones included, marked). */
router.get('/api/admin/product-file-uploads/:id/products', ...guard, asyncHandler(async (req, res) => {
  await Promise.all([ensureCommerzaSchema(), ensureFileUploadSchema()]);
  const id = parseInt(req.params.id, 10) || 0;
  const upload = await db.queryOne(
    DB,
    `SELECT u.id, u.pmid, u.file_name, u.product_count, u.created_at, u.deleted_at,
            COALESCE(NULLIF(pm.companyname, ''), 'Shop ' || u.pmid::text) AS shop_name
     FROM dbo.commerza_product_file_uploads u LEFT JOIN portal_master pm ON pm.pmid = u.pmid
     WHERE u.id = @id`,
    { id }
  );
  if (!upload) return res.status(404).json({ status: 'false', message: 'Uploaded file not found' });
  const products = await db.query(
    DB,
    `SELECT sp.sprid, mp.producttitle, COALESCE(NULLIF(sp.prskucode, ''), sp.subprcode) AS skucode,
            pc.catname, sp.sellmrp, COALESCE(NULLIF(sp.dap, 0), NULLIF(sp.actualprice, 0), sp.sellmrp, 0) AS sellingprice,
            COALESCE(sp.stocknet, 0) AS stock, sp.size, sp.color, sp.productimages, COALESCE(sp.isverified, 0) AS isverified,
            COALESCE(NULLIF(sp.rejectremark, ''), m.reject_remark) AS reject_remark, mp.createddate
     FROM commerza_product_meta m
     JOIN ims_subproduct sp ON sp.sprid = m.sprid
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     WHERE m.upload_id = @id
     ORDER BY sp.sprid ASC`,
    { id }
  );
  res.json({
    status: 'true',
    upload: { ...upload, kind: fileKind(upload.file_name) },
    products: products.map((p) => ({ ...p, thumbnail: String(p.productimages || '').split(/[\^,|]+/).map((s) => s.trim()).filter(Boolean)[0] || '' })),
  });
}));

router.get('/api/admin/products/:sprid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const sprid = parseInt(req.params.sprid, 10);
  if (!sprid) return res.status(400).json({ status: 'false', message: 'Invalid product variant ID' });

  const row = await db.queryOne(
    DB,
    `SELECT sp.sprid, sp.subprcode, sp.prskucode, sp.mprid, mp.producttitle, mp.productcode, mp.companyid AS pmid,
            pm.companyname, ${shopLogoSql('mp.companyid')} AS shop_logo, pm.isverified AS merchant_verified, sd.gst_number AS merchant_gst, sd.is_profile_completed AS shop_completed,
            COALESCE(pm.storetypeid, 0)::int AS storetypeid, ${productOnWebsiteSql()} AS sell_online,
            pc.gmid, gm.groupname, mp.catid, pc.catname, mp.subcategoryid, sc.scatname,
            mp.shotdescription, mp.fulldescription, mp.keyfeatures, mp.createddate,
            sp.qty, sp.stocknet, sp.unit, sp.color, sp.color_hex, sp.size, sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage,
            COALESCE(meta.variant_name, '') AS variant_name,
            sp.cashondelivery, sp.shippingcharges, sp.replacementday, sp.procurementsla, sp.specification,
            sp.productimages, sp.isactive, sp.isverified,
            COALESCE(sp.weight_kg, meta.weight_kg) AS weight_kg,
            COALESCE(sp.length_cms, meta.length_cm) AS length_cm,
            COALESCE(sp.breadth_cms, meta.breadth_cm) AS breadth_cm,
            COALESCE(sp.height_cms, meta.height_cm) AS height_cm,
            COALESCE(NULLIF(sp.hsn, ''), meta.hsn_code) AS hsn_code,
            meta.gst_rate::float AS gst_rate,
            COALESCE(meta.cashback_points, 0)::float AS cashback_points,
            -- normal selling price; the offer (dap while an offer runs) is returned separately
            COALESCE(NULLIF(sp.actualprice, 0), NULLIF(sp.dap, 0), sp.sellmrp, 0) AS selling_price,
            sp.offer_type, sp.offer_value::float AS offer_value, CASE WHEN sp.offer_type IS NOT NULL THEN sp.dap::float END AS offer_price,
            sp.offer_start_at, sp.offer_end_at,
            to_char(sp.offer_daily_start, 'HH24:MI') AS offer_daily_start, to_char(sp.offer_daily_end, 'HH24:MI') AS offer_daily_end,
            COALESCE(NULLIF(sp.rejectremark, ''), meta.reject_remark) AS reject_remark
     FROM ims_subproduct sp
     JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN portal_master pm ON pm.pmid = mp.companyid
     LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN product_category pc ON pc.catid = mp.catid
     LEFT JOIN tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
     LEFT JOIN product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN commerza_product_meta meta ON meta.sprid = sp.sprid
     WHERE sp.sprid = @sprid
     LIMIT 1`,
    { sprid }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Product variant not found' });

  const [attrs, variants] = await Promise.all([
    db.query(
      DB,
      'SELECT title, value FROM ims_masterproductattribute WHERE sprid = @sprid ORDER BY position ASC, mpaid ASC',
      { sprid }
    ).catch(() => []),
    db.query(
      DB,
      `SELECT v.sprid, v.subprcode, v.prskucode, v.color, v.color_hex, v.size, v.qty, v.stocknet, v.actualprice, v.sellmrp,
              COALESCE(NULLIF(v.actualprice, 0), NULLIF(v.dap, 0), v.sellmrp, 0) AS selling_price,
              v.offer_type, CASE WHEN v.offer_type IS NOT NULL THEN v.dap::float END AS offer_price, v.offer_end_at,
              COALESCE(NULLIF(v.hsn, ''), vm.hsn_code, '') AS hsn_code, vm.gst_rate::float AS gst_rate,
              COALESCE(vm.cashback_points, 0)::float AS cashback_points, COALESCE(vm.variant_name, '') AS variant_name,
              v.isverified, v.isactive, v.productimages
       FROM ims_subproduct v
       LEFT JOIN commerza_product_meta vm ON vm.sprid = v.sprid
       WHERE v.mprid = @mprid
       ORDER BY v.sprid ASC`,
      { mprid: row.mprid }
    ).catch(() => []),
  ]);

  res.json({
    status: 'true',
    variant: { ...row, store_type: STORE_TYPE_NAMES[row.storetypeid] || '', attributes: attrs || [] },
    variants: variants || [],
  });
}));

router.patch('/api/admin/products/:sprid/toggle-active', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const sprid = parseInt(req.params.sprid, 10);
  const active = Boolean(req.body?.isactive);
  const updated = await db.exec(
    DB,
    'UPDATE ims_subproduct SET isactive = @active, seller_off = false WHERE sprid = @sprid AND COALESCE(isverified, 0) <> 3',
    { sprid, active }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Product not found' });
  announceProducts({ sprids: [sprid] });
  res.json({ status: 'true', message: `Product ${active ? 'activated' : 'deactivated'}`, isactive: active });
}));

router.patch('/api/admin/shops/:pmid/toggle-active', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = parseInt(req.params.pmid, 10);
  const active = Boolean(req.body?.active);
  const updated = await db.exec(DB, 'UPDATE portal_master SET active = @active WHERE pmid = @pmid', { pmid, active });
  if (!updated) return res.status(404).json({ status: 'false', message: 'Shop not found' });
  if (active) announceProvider(pmid);
  res.json({ status: 'true', message: `Shop ${active ? 'activated' : 'suspended'}`, active });
}));

router.put('/api/admin/shops/:pmid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = parseInt(req.params.pmid, 10);
  const b = req.body || {};

  const validationErr = firstError([
    checkText(b.companyname, 'Shop name', { required: false, min: 2, max: 120 }),
    checkPhone(b.mobileno, { required: false }),
    checkEmail(b.comemailid, { required: false, max: 120 }),
    checkPincode(b.pincode, { required: false }),
    checkOptionalRegex(b.gst_number, 'GSTIN', /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/, '15 chars'),
    checkOptionalRegex(b.pan_number, 'PAN', /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/, '10 chars'),
    checkOptionalRegex(b.bank_ifsc, 'IFSC', /^[A-Z]{4}0[A-Z0-9]{6}$/, '11 chars'),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }

  await db.tx(DB, async (t) => {
    await t.query(
      `UPDATE portal_master
       SET companyname = COALESCE(@companyName, companyname),
           mobileno = COALESCE(@mobileno, mobileno),
           comemailid = COALESCE(@comemailid, comemailid),
           address = COALESCE(@address, address),
           pincode = COALESCE(@pincode, pincode),
           areaname = COALESCE(@areaName, areaname),
           companydesc = COALESCE(@companyDesc, companydesc)
       WHERE pmid = @pmid`,
      {
        pmid,
        companyName: b.companyname ?? null,
        mobileno: b.mobileno ?? null,
        comemailid: b.comemailid ?? null,
        address: b.address ?? null,
        pincode: b.pincode ?? null,
        areaName: b.areaname ?? null,
        companyDesc: b.companydesc ?? null,
      }
    );

    await t.query(
      `INSERT INTO commerza_shop_details (
         pmid, shop_category, gst_number, pan_number, fssai_or_license,
         bank_account_name, bank_account_number, bank_ifsc, upi_id,
         opening_time, closing_time, working_days, city, state, landmark,
         is_profile_completed, updated_at
       ) VALUES (
         @pmid, @cat, @gst, @pan, @fssai,
         @bankName, @bankAcc, @ifsc, @upi,
         @openTime, @closeTime, @workDays, @city, @state, @landmark,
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
      }
    );
  });

  res.json({ status: 'true', message: 'Shop details updated' });
}));

// ---- Group Categories, Categories & Subcategories ------------------------------------------
router.get('/api/admin/image-specs', ...guard, (_req, res) => {
  res.json({ status: 'true', ...publicImageSpecs() });
});

router.post('/api/admin/categories/upload-image', ...guard, asyncHandler(async (req, res) => {
  const { dataUrl, fileName } = req.body || {};
  // field: web_icon | app_icon | web_image | app_image (older clients send none: treat as a card image).
  const field = ['web_icon', 'app_icon', 'web_image', 'app_image'].includes(String(req.body?.field))
    ? String(req.body.field)
    : 'web_image';
  const img = await normalizeImageUpload(dataUrl, field);
  const dir = path.join(config.uploadDir, 'categories');
  fs.mkdirSync(dir, { recursive: true });
  const safeName = `cat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${img.ext}`;
  fs.writeFileSync(path.join(dir, safeName), img.buffer);
  res.json({
    status: 'true',
    url: `/uploads/categories/${safeName}`,
    fileName: fileName || safeName,
    format: img.ext,
    width: img.width,
    height: img.height,
    size: img.size,
  });
}));

router.get('/api/admin/categories', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const paginate = String(req.query.paginate || '') === 'true';
  if (!paginate) {
    const [groups, categories, subcategories, subsubcategories] = await Promise.all([
      db.query(
        DB,
        `SELECT gmid, groupname, COALESCE(status, 1) AS status, COALESCE(show_in_nav, true) AS show_in_nav,
                COALESCE(nav_order, 0) AS nav_order, COALESCE(NULLIF(card_style, ''), 'normal') AS card_style,
                COALESCE(web_icon, '') AS web_icon, COALESCE(web_image, '') AS web_image,
                COALESCE(app_icon, '') AS app_icon, COALESCE(app_image, '') AS app_image
         FROM tbl_categorygroupmaster
         ORDER BY COALESCE(nav_order, 0) ASC, gmid ASC`
      ),
      db.query(
        DB,
        `SELECT c.catid, c.catname, c.catdesc, COALESCE(c.catactive, true) AS active, c.gmid, g.groupname,
                COALESCE(NULLIF(c.image_url, ''), c.catimgname, '') AS image_url,
                COALESCE(NULLIF(c.card_style, ''), 'normal') AS card_style,
                COALESCE(c.web_icon, '') AS web_icon,
                COALESCE(NULLIF(c.web_image, ''), NULLIF(c.image_url, ''), c.catimgname, '') AS web_image,
                COALESCE(c.app_icon, '') AS app_icon,
                COALESCE(NULLIF(c.app_image, ''), NULLIF(c.image_url, ''), c.catimgname, '') AS app_image
         FROM product_category c
         LEFT JOIN tbl_categorygroupmaster g ON g.gmid = c.gmid
         ORDER BY c.catid ASC`
      ),
      db.query(
        DB,
        `SELECT sc.scatid, sc.scatname, sc.scatdesc, COALESCE(sc.scatactive, true) AS active,
                sc.catid, c.catname, c.gmid, g.groupname,
                COALESCE(sc.image_url, '') AS image_url,
                COALESCE(NULLIF(sc.card_style, ''), 'normal') AS card_style,
                COALESCE(sc.web_icon, '') AS web_icon,
                COALESCE(NULLIF(sc.web_image, ''), sc.image_url, '') AS web_image,
                COALESCE(sc.app_icon, '') AS app_icon,
                COALESCE(NULLIF(sc.app_image, ''), sc.image_url, '') AS app_image
         FROM product_subcategory sc
         LEFT JOIN product_category c ON c.catid = sc.catid
         LEFT JOIN tbl_categorygroupmaster g ON g.gmid = c.gmid
         ORDER BY sc.scatid ASC`
      ),
      db.query(
        DB,
        `SELECT ssc.subcatid, ssc.subcatname, ssc.catid, ssc.maincatid,
                (COALESCE(ssc.status, 1) = 1) AS active,
                COALESCE(ssc.sub_cat_imgname, '') AS image_url,
                COALESCE(NULLIF(ssc.card_style, ''), 'normal') AS card_style,
                COALESCE(ssc.web_icon, '') AS web_icon,
                COALESCE(NULLIF(ssc.web_image, ''), ssc.sub_cat_imgname, '') AS web_image,
                COALESCE(ssc.app_icon, '') AS app_icon,
                COALESCE(NULLIF(ssc.app_image, ''), ssc.sub_cat_imgname, '') AS app_image,
                c.catname, sc.scatname
         FROM tbl_sub_category ssc
         LEFT JOIN product_category c ON c.catid = ssc.catid
         LEFT JOIN product_subcategory sc ON sc.scatid = ssc.maincatid
         WHERE COALESCE(ssc.isdelete, 0) = 0
         ORDER BY ssc.subcatid ASC`
      ).catch(() => []),
    ]);
    return res.json({ status: 'true', groups, categories, subcategories, subsubcategories });
  }

  const gPg = parsePagination({ page: req.query.groupPage, limit: req.query.groupLimit }, 25, 200);
  const cPg = parsePagination({ page: req.query.catPage, limit: req.query.catLimit }, 25, 200);
  const sPg = parsePagination({ page: req.query.subPage, limit: req.query.subLimit }, 25, 200);
  const search = String(req.query.search || '').trim();
  const gmid = req.query.gmid ? parseInt(req.query.gmid, 10) : null;
  const catid = req.query.catid ? parseInt(req.query.catid, 10) : null;

  const gConds = ['1=1'];
  const gParams = { limit: gPg.limit, offset: gPg.offset };
  if (search) { gConds.push('groupname ILIKE @q'); gParams.q = `%${search}%`; }

  const cConds = ['1=1'];
  const cParams = { limit: cPg.limit, offset: cPg.offset };
  if (search) { cConds.push('(c.catname ILIKE @q OR COALESCE(g.groupname, \'\') ILIKE @q)'); cParams.q = `%${search}%`; }
  if (gmid) { cConds.push('c.gmid = @gmid'); cParams.gmid = gmid; }

  const sConds = ['1=1'];
  const sParams = { limit: sPg.limit, offset: sPg.offset };
  if (search) { sConds.push('(sc.scatname ILIKE @q OR COALESCE(c.catname, \'\') ILIKE @q)'); sParams.q = `%${search}%`; }
  if (catid) { sConds.push('sc.catid = @catid'); sParams.catid = catid; }

  const [gTotal, groups, cTotal, categories, sTotal, subcategories] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM tbl_categorygroupmaster WHERE ${gConds.join(' AND ')}`, gParams),
    db.query(
      DB,
      `SELECT gmid, groupname, COALESCE(status, 1) AS status, COALESCE(show_in_nav, true) AS show_in_nav, COALESCE(nav_order, 0) AS nav_order
       FROM tbl_categorygroupmaster
       WHERE ${gConds.join(' AND ')}
       ORDER BY COALESCE(nav_order, 0) ASC, gmid ASC
       LIMIT @limit OFFSET @offset`,
      gParams
    ),
    db.scalar(DB, `SELECT COUNT(*)::int FROM product_category c LEFT JOIN tbl_categorygroupmaster g ON g.gmid = c.gmid WHERE ${cConds.join(' AND ')}`, cParams),
    db.query(
      DB,
      `SELECT c.catid, c.catname, c.catdesc, COALESCE(c.catactive, true) AS active, c.gmid, g.groupname,
              COALESCE(NULLIF(c.image_url, ''), c.catimgname, '') AS image_url
       FROM product_category c
       LEFT JOIN tbl_categorygroupmaster g ON g.gmid = c.gmid
       WHERE ${cConds.join(' AND ')}
       ORDER BY c.catid ASC
       LIMIT @limit OFFSET @offset`,
      cParams
    ),
    db.scalar(DB, `SELECT COUNT(*)::int FROM product_subcategory sc LEFT JOIN product_category c ON c.catid = sc.catid WHERE ${sConds.join(' AND ')}`, sParams),
    db.query(
      DB,
      `SELECT sc.scatid, sc.scatname, sc.scatdesc, COALESCE(sc.scatactive, true) AS active, sc.catid, c.catname,
              COALESCE(sc.image_url, '') AS image_url
       FROM product_subcategory sc
       LEFT JOIN product_category c ON c.catid = sc.catid
       WHERE ${sConds.join(' AND ')}
       ORDER BY sc.scatid ASC
       LIMIT @limit OFFSET @offset`,
      sParams
    ),
  ]);

  res.json({
    status: 'true',
    groups,
    groupsPagination: buildPagination(gPg.page, gPg.limit, gTotal),
    categories,
    categoriesPagination: buildPagination(cPg.page, cPg.limit, cTotal),
    subcategories,
    subcategoriesPagination: buildPagination(sPg.page, sPg.limit, sTotal),
  });
}));

router.post('/api/admin/category-groups', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const groupname = String(req.body?.groupname || '').trim();
  const cardStyle = req.body?.card_style === 'long' ? 'long' : 'normal';
  const webIcon = String(req.body?.web_icon || '').trim();
  const webImage = String(req.body?.web_image || '').trim();
  const appIcon = String(req.body?.app_icon || '').trim();
  const appImage = String(req.body?.app_image || '').trim();
  if (!groupname) return res.status(400).json({ status: 'false', message: 'groupname is required' });
  const nextId = await db.scalar(DB, 'SELECT COALESCE(MAX(gmid), 0) + 1 FROM tbl_categorygroupmaster');
  const nextOrder = await db.scalar(DB, 'SELECT COALESCE(MAX(nav_order), 0) + 1 FROM tbl_categorygroupmaster');
  await db.query(
    DB,
    `INSERT INTO tbl_categorygroupmaster (gmid, groupname, status, show_in_nav, nav_order, card_style, web_icon, web_image, app_icon, app_image)
     VALUES (@gmid, @groupname, 1, true, @navOrder, @cardStyle, @webIcon, @webImage, @appIcon, @appImage)`,
    { gmid: nextId, groupname, navOrder: nextOrder, cardStyle, webIcon: webIcon || '', webImage: webImage || '', appIcon: appIcon || '', appImage: appImage || '' }
  );
  res.status(201).json({
    status: 'true',
    group: {
      gmid: Number(nextId),
      groupname,
      status: 1,
      show_in_nav: true,
      nav_order: Number(nextOrder),
      card_style: cardStyle,
      web_icon: webIcon,
      web_image: webImage,
      app_icon: appIcon,
      app_image: appImage,
    },
  });
}));

router.patch('/api/admin/category-groups/:gmid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const gmid = parseInt(req.params.gmid, 10);
  const { groupname, status, show_in_nav, nav_order, card_style, web_icon, web_image, app_icon, app_image } = req.body || {};
  const nextStyle = card_style === 'long' ? 'long' : card_style === 'normal' ? 'normal' : null;
  const updated = await db.exec(
    DB,
    `UPDATE tbl_categorygroupmaster
     SET groupname = COALESCE(@groupname, groupname),
         status = COALESCE(@status, status),
         show_in_nav = COALESCE(@show_in_nav, show_in_nav),
         nav_order = COALESCE(@nav_order, nav_order),
         card_style = COALESCE(@card_style, card_style),
         web_icon = COALESCE(@web_icon, web_icon),
         web_image = COALESCE(@web_image, web_image),
         app_icon = COALESCE(@app_icon, app_icon),
         app_image = COALESCE(@app_image, app_image)
     WHERE gmid = @gmid`,
    {
      gmid,
      groupname: groupname ?? null,
      status: status !== undefined ? Number(status) : null,
      show_in_nav: show_in_nav !== undefined ? Boolean(show_in_nav) : null,
      nav_order: nav_order !== undefined && nav_order !== '' ? Number(nav_order) : null,
      card_style: nextStyle,
      web_icon: web_icon !== undefined ? String(web_icon).trim() : null,
      web_image: web_image !== undefined ? String(web_image).trim() : null,
      app_icon: app_icon !== undefined ? String(app_icon).trim() : null,
      app_image: app_image !== undefined ? String(app_image).trim() : null,
    }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Group category not found' });
  if (nextStyle) {
    await db.exec(DB, 'UPDATE product_category SET card_style = @card_style WHERE gmid = @gmid', {
      gmid,
      card_style: nextStyle,
    });
    await db.exec(
      DB,
      `UPDATE product_subcategory sc
       SET card_style = @card_style
       FROM product_category pc
       WHERE sc.catid = pc.catid AND pc.gmid = @gmid`,
      { gmid, card_style: nextStyle }
    );
  }
  res.json({ status: 'true', message: 'Group category updated' });
}));

router.post('/api/admin/category-groups/nav-visibility', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const showInNav = Boolean(req.body?.show_in_nav);
  await db.exec(DB, 'UPDATE tbl_categorygroupmaster SET show_in_nav = @showInNav', { showInNav });
  res.json({ status: 'true', message: showInNav ? 'All group categories shown in storefront header' : 'All group categories hidden from storefront header' });
}));

router.post('/api/admin/categories', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catname = String(req.body?.catname || '').trim();
  const gmid = req.body?.gmid ? parseInt(req.body.gmid, 10) : null;
  const cardStyle = req.body?.card_style === 'long' ? 'long' : 'normal';
  const imageUrl = String(req.body?.image_url || req.body?.web_image || '').trim();
  const webIcon = String(req.body?.web_icon || '').trim();
  const webImage = String(req.body?.web_image || imageUrl || '').trim();
  const appIcon = String(req.body?.app_icon || '').trim();
  const appImage = String(req.body?.app_image || imageUrl || '').trim();
  if (!catname) return res.status(400).json({ status: 'false', message: 'catname is required' });
  const nextId = await db.scalar(DB, 'SELECT COALESCE(MAX(catid), 0) + 1 FROM product_category');
  await db.query(
    DB,
    `INSERT INTO product_category (catid, catname, catactive, gmid, image_url, card_style, web_icon, web_image, app_icon, app_image)
     VALUES (@catid, @catname, true, @gmid, @imageUrl, @cardStyle, @webIcon, @webImage, @appIcon, @appImage)`,
    {
      catid: nextId,
      catname,
      gmid,
      imageUrl: imageUrl || '',
      cardStyle,
      webIcon: webIcon || '',
      webImage: webImage || '',
      appIcon: appIcon || '',
      appImage: appImage || '',
    }
  );
  res.status(201).json({
    status: 'true',
    category: { catid: Number(nextId), catname, gmid, image_url: imageUrl, card_style: cardStyle, web_icon: webIcon, web_image: webImage, app_icon: appIcon, app_image: appImage, active: true },
  });
}));

router.patch('/api/admin/categories/:catid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.params.catid, 10);
  const { catname, active, gmid, card_style, image_url, web_icon, web_image, app_icon, app_image } = req.body || {};
  const nextStyle = card_style === 'long' ? 'long' : card_style === 'normal' ? 'normal' : null;
  const updated = await db.exec(
    DB,
    `UPDATE product_category
     SET catname = COALESCE(@catname, catname),
         catactive = COALESCE(@active, catactive),
         gmid = COALESCE(@gmid, gmid),
         card_style = COALESCE(@card_style, card_style),
         image_url = COALESCE(@image_url, image_url),
         web_icon = COALESCE(@web_icon, web_icon),
         web_image = COALESCE(@web_image, web_image),
         app_icon = COALESCE(@app_icon, app_icon),
         app_image = COALESCE(@app_image, app_image)
     WHERE catid = @catid`,
    {
      catid,
      catname: catname ?? null,
      active: active !== undefined ? Boolean(active) : null,
      gmid: gmid !== undefined ? (gmid ? parseInt(gmid, 10) : null) : null,
      card_style: nextStyle,
      image_url: image_url !== undefined ? String(image_url).trim() : null,
      web_icon: web_icon !== undefined ? String(web_icon).trim() : null,
      web_image: web_image !== undefined ? String(web_image).trim() : null,
      app_icon: app_icon !== undefined ? String(app_icon).trim() : null,
      app_image: app_image !== undefined ? String(app_image).trim() : null,
    }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Category not found' });
  if (nextStyle) {
    await db.exec(DB, 'UPDATE product_subcategory SET card_style = @card_style WHERE catid = @catid', {
      catid,
      card_style: nextStyle,
    });
  }
  res.json({ status: 'true', message: 'Category updated' });
}));

router.post('/api/admin/subcategories', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const scatname = String(req.body?.scatname || '').trim();
  const catid = parseInt(req.body?.catid || 0, 10);
  const cardStyle = req.body?.card_style === 'long' ? 'long' : 'normal';
  const imageUrl = String(req.body?.image_url || req.body?.web_image || '').trim();
  const webIcon = String(req.body?.web_icon || '').trim();
  const webImage = String(req.body?.web_image || imageUrl || '').trim();
  const appIcon = String(req.body?.app_icon || '').trim();
  const appImage = String(req.body?.app_image || imageUrl || '').trim();
  if (!scatname || !catid) return res.status(400).json({ status: 'false', message: 'scatname and catid are required' });
  const nextId = await db.scalar(DB, 'SELECT COALESCE(MAX(scatid), 0) + 1 FROM product_subcategory');
  await db.query(
    DB,
    `INSERT INTO product_subcategory (scatid, scatname, scatactive, catid, image_url, card_style, web_icon, web_image, app_icon, app_image)
     VALUES (@scatid, @scatname, true, @catid, @imageUrl, @cardStyle, @webIcon, @webImage, @appIcon, @appImage)`,
    {
      scatid: nextId,
      scatname,
      catid,
      imageUrl: imageUrl || '',
      cardStyle,
      webIcon: webIcon || '',
      webImage: webImage || '',
      appIcon: appIcon || '',
      appImage: appImage || '',
    }
  );
  res.status(201).json({
    status: 'true',
    subcategory: { scatid: Number(nextId), scatname, catid, image_url: imageUrl, card_style: cardStyle, web_icon: webIcon, web_image: webImage, app_icon: appIcon, app_image: appImage, active: true },
  });
}));

router.patch('/api/admin/subcategories/:scatid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const scatid = parseInt(req.params.scatid, 10);
  const { scatname, active, catid, image_url, card_style, web_icon, web_image, app_icon, app_image } = req.body || {};
  const nextStyle = card_style === 'long' ? 'long' : card_style === 'normal' ? 'normal' : null;
  const updated = await db.exec(
    DB,
    `UPDATE product_subcategory
     SET scatname = COALESCE(@scatname, scatname),
         scatactive = COALESCE(@active, scatactive),
         catid = COALESCE(@catid, catid),
         image_url = COALESCE(@imageUrl, image_url),
         card_style = COALESCE(@card_style, card_style),
         web_icon = COALESCE(@web_icon, web_icon),
         web_image = COALESCE(@web_image, web_image),
         app_icon = COALESCE(@app_icon, app_icon),
         app_image = COALESCE(@app_image, app_image)
     WHERE scatid = @scatid`,
    {
      scatid,
      scatname: scatname ?? null,
      active: active !== undefined ? Boolean(active) : null,
      catid: catid !== undefined ? parseInt(catid, 10) : null,
      imageUrl: image_url !== undefined ? String(image_url).trim() : null,
      card_style: nextStyle,
      web_icon: web_icon !== undefined ? String(web_icon).trim() : null,
      web_image: web_image !== undefined ? String(web_image).trim() : null,
      app_icon: app_icon !== undefined ? String(app_icon).trim() : null,
      app_image: app_image !== undefined ? String(app_image).trim() : null,
    }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Subcategory not found' });
  res.json({ status: 'true', message: 'Subcategory updated' });
}));

router.post('/api/admin/subsubcategories', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const subcatname = String(req.body?.subcatname || '').trim();
  const catid = parseInt(req.body?.catid || 0, 10);
  const maincatid = parseInt(req.body?.maincatid || 0, 10);
  const cardStyle = req.body?.card_style === 'long' ? 'long' : 'normal';
  const imageUrl = String(req.body?.image_url || req.body?.web_image || '').trim();
  const webIcon = String(req.body?.web_icon || '').trim();
  const webImage = String(req.body?.web_image || imageUrl || '').trim();
  const appIcon = String(req.body?.app_icon || '').trim();
  const appImage = String(req.body?.app_image || imageUrl || '').trim();
  if (!subcatname || !catid) return res.status(400).json({ status: 'false', message: 'subcatname and catid are required' });
  const nextId = await db.scalar(DB, 'SELECT COALESCE(MAX(subcatid), 0) + 1 FROM tbl_sub_category');
  await db.query(
    DB,
    `INSERT INTO tbl_sub_category (subcatid, catid, maincatid, subcatname, status, isdelete, sub_cat_imgname, card_style, web_icon, web_image, app_icon, app_image)
     VALUES (@subcatid, @catid, @maincatid, @subcatname, true, false, @imageUrl, @cardStyle, @webIcon, @webImage, @appIcon, @appImage)`,
    {
      subcatid: nextId,
      catid,
      maincatid: maincatid || 0,
      subcatname,
      imageUrl: imageUrl || '',
      cardStyle,
      webIcon: webIcon || '',
      webImage: webImage || '',
      appIcon: appIcon || '',
      appImage: appImage || '',
    }
  );
  res.status(201).json({
    status: 'true',
    subsubcategory: { subcatid: Number(nextId), catid, maincatid, subcatname, active: true, card_style: cardStyle, web_icon: webIcon, web_image: webImage, app_icon: appIcon, app_image: appImage },
  });
}));

router.patch('/api/admin/subsubcategories/:subcatid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const subcatid = parseInt(req.params.subcatid, 10);
  const { subcatname, active, catid, maincatid, image_url, card_style, web_icon, web_image, app_icon, app_image } = req.body || {};
  const nextStyle = card_style === 'long' ? 'long' : card_style === 'normal' ? 'normal' : null;
  const updated = await db.exec(
    DB,
    `UPDATE tbl_sub_category
     SET subcatname = COALESCE(@subcatname, subcatname),
         status = COALESCE(@status, status),
         catid = COALESCE(@catid, catid),
         maincatid = COALESCE(@maincatid, maincatid),
         sub_cat_imgname = COALESCE(@imageUrl, sub_cat_imgname),
         card_style = COALESCE(@card_style, card_style),
         web_icon = COALESCE(@web_icon, web_icon),
         web_image = COALESCE(@web_image, web_image),
         app_icon = COALESCE(@app_icon, app_icon),
         app_image = COALESCE(@app_image, app_image)
     WHERE subcatid = @subcatid`,
    {
      subcatid,
      subcatname: subcatname ?? null,
      status: active !== undefined ? (active ? 1 : 0) : null,
      catid: catid !== undefined ? parseInt(catid, 10) : null,
      maincatid: maincatid !== undefined ? parseInt(maincatid, 10) : null,
      imageUrl: image_url !== undefined ? String(image_url).trim() : null,
      card_style: nextStyle,
      web_icon: web_icon !== undefined ? String(web_icon).trim() : null,
      web_image: web_image !== undefined ? String(web_image).trim() : null,
      app_icon: app_icon !== undefined ? String(app_icon).trim() : null,
      app_image: app_image !== undefined ? String(app_image).trim() : null,
    }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Sub-sub category not found' });
  res.json({ status: 'true', message: 'Sub-sub category updated' });
}));

// Delete a hierarchy item. Refused while children or products still use it,
// so nothing on the storefront is left pointing at a removed category.
function blockedDelete(res, what, parts) {
  const reasons = parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  if (!reasons.length) return false;
  res.status(409).json({ status: 'false', message: `Cannot delete this ${what}: it still has ${reasons.join(', ')}. Move or delete them first.` });
  return true;
}

router.delete('/api/admin/category-groups/:gmid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const gmid = parseInt(req.params.gmid, 10);
  const cats = Number(await db.scalar(DB, 'SELECT COUNT(*)::int FROM product_category WHERE gmid = @gmid', { gmid }) || 0);
  if (blockedDelete(res, 'department', [[cats, 'categories']])) return;
  const deleted = await db.exec(DB, 'DELETE FROM tbl_categorygroupmaster WHERE gmid = @gmid', { gmid });
  if (!deleted) return res.status(404).json({ status: 'false', message: 'Department not found' });
  res.json({ status: 'true', message: 'Department deleted' });
}));

router.delete('/api/admin/categories/:catid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.params.catid, 10);
  const [subs, subsubs, products] = await Promise.all([
    db.scalar(DB, 'SELECT COUNT(*)::int FROM product_subcategory WHERE catid = @catid', { catid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM tbl_sub_category WHERE catid = @catid', { catid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM ims_masterproduct WHERE catid = @catid', { catid }),
  ]);
  if (blockedDelete(res, 'category', [[Number(subs || 0), 'subcategories'], [Number(subsubs || 0), 'sub-sub categories'], [Number(products || 0), 'products']])) return;
  const deleted = await db.exec(DB, 'DELETE FROM product_category WHERE catid = @catid', { catid });
  if (!deleted) return res.status(404).json({ status: 'false', message: 'Category not found' });
  res.json({ status: 'true', message: 'Category deleted' });
}));

router.delete('/api/admin/subcategories/:scatid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const scatid = parseInt(req.params.scatid, 10);
  const [subsubs, products] = await Promise.all([
    db.scalar(DB, 'SELECT COUNT(*)::int FROM tbl_sub_category WHERE maincatid = @scatid', { scatid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM ims_masterproduct WHERE subcategoryid = @scatid', { scatid }),
  ]);
  if (blockedDelete(res, 'subcategory', [[Number(subsubs || 0), 'sub-sub categories'], [Number(products || 0), 'products']])) return;
  const deleted = await db.exec(DB, 'DELETE FROM product_subcategory WHERE scatid = @scatid', { scatid });
  if (!deleted) return res.status(404).json({ status: 'false', message: 'Subcategory not found' });
  res.json({ status: 'true', message: 'Subcategory deleted' });
}));

router.delete('/api/admin/subsubcategories/:subcatid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const subcatid = parseInt(req.params.subcatid, 10);
  const deleted = await db.exec(DB, 'DELETE FROM tbl_sub_category WHERE subcatid = @subcatid', { subcatid });
  if (!deleted) return res.status(404).json({ status: 'false', message: 'Sub-sub category not found' });
  res.json({ status: 'true', message: 'Sub-sub category deleted' });
}));

/** The variants a review to `isverified` really changes: the seller is not notified again about the others. */
async function variantsToReview(sprids, isverified) {
  const rows = await db.query(
    DB,
    'SELECT sprid FROM ims_subproduct WHERE sprid = ANY(@ids::bigint[]) AND COALESCE(isverified, 0) NOT IN (3, @isverified::int)',
    { ids: sprids, isverified }
  );
  return rows.map((r) => Number(r.sprid));
}

router.patch('/api/admin/products/bulk-review', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { sprids, pmid, catid, action, remark = '' } = req.body || {};
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  }
  const isverified = action === 'approve' ? 1 : 2;
  const isactive = action === 'approve';
  const cleanRemark = action === 'reject' ? String(remark || '') : '';

  let targetIds = Array.isArray(sprids)
    ? sprids.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0)
    : [];

  if (targetIds.length === 0 && (Number(pmid) > 0 || Number(catid) > 0)) {
    let where = 'COALESCE(sp.isverified, 0) = 0';
    const params = {};
    if (Number(pmid) > 0) { where += ' AND mp.companyid = @pmid'; params.pmid = Number(pmid); }
    if (Number(catid) > 0) { where += ' AND mp.catid = @catid'; params.catid = Number(catid); }
    const rows = await db.query(
      DB,
      `SELECT sp.sprid FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid WHERE ${where}`,
      params
    );
    targetIds = rows.map((r) => Number(r.sprid));
  }

  if (targetIds.length === 0) {
    return res.status(400).json({ status: 'false', message: 'No matching products selected to update' });
  }

  const changed = await variantsToReview(targetIds, isverified);
  const updated = await db.exec(
    DB,
    'UPDATE ims_subproduct SET isverified = @isverified, isactive = @isactive, seller_off = false, modifydate = NOW() WHERE sprid = ANY(@ids::bigint[]) AND COALESCE(isverified, 0) <> 3',
    { isverified, isactive, ids: targetIds }
  );
  await db.query(
    DB,
    'UPDATE commerza_product_meta SET reject_remark = @remark, updated_at = NOW() WHERE sprid = ANY(@ids::bigint[])',
    { remark: cleanRemark, ids: targetIds }
  ).catch(() => { });
  announceProducts({ sprids: targetIds });
  productNotifications.productsReviewed({ sprids: changed, action, remark: cleanRemark });
  if (action === 'approve') await announceOffers(targetIds, { newProducts: true });

  res.json({
    status: 'true',
    count: updated,
    message: `${updated} product variant(s) ${action === 'approve' ? 'approved' : 'rejected'}`,
  });
}));

router.patch('/api/admin/products/:sprid/review', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const sprid = parseInt(req.params.sprid, 10);
  const { action, remark = '' } = req.body || {}; // 'approve' | 'reject'
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  }

  const isverified = action === 'approve' ? 1 : 2;
  const isactive = action === 'approve';
  const changed = await variantsToReview([sprid], isverified);
  const updated = await db.exec(
    DB,
    'UPDATE ims_subproduct SET isverified = @isverified, isactive = @isactive, seller_off = false, modifydate = NOW() WHERE sprid = @sprid AND COALESCE(isverified, 0) <> 3',
    { sprid, isverified, isactive }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Product not found' });

  await db.query(
    DB,
    `UPDATE commerza_product_meta SET reject_remark = @remark, updated_at = NOW() WHERE sprid = @sprid`,
    { sprid, remark: action === 'reject' ? String(remark) : '' }
  );
  announceProducts({ sprids: [sprid] });
  productNotifications.productsReviewed({ sprids: changed, action, remark });
  if (action === 'approve') await announceOffers([sprid], { newProducts: true });

  res.json({ status: 'true', message: `Product ${action === 'approve' ? 'approved' : 'rejected'}`, isverified });
}));

// ---- Price / offer changes of live products (lib/productPriceRequests.js) ------------------
// A seller's new price or offer on an approved variant waits here; the live price stays until approved.
router.get('/api/admin/product-price-requests', ...guard, asyncHandler(async (req, res) => {
  await Promise.all([ensureCommerzaSchema(), priceRequests.ensurePriceRequestSchema()]);
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
  const search = String(req.query.search || '').trim();
  const params = { status, limit, offset, like: `%${search}%` };
  const where = `r.status = @status${search ? ' AND (mp.producttitle ILIKE @like OR pm.companyname ILIKE @like OR sp.prskucode ILIKE @like)' : ''}`;
  const from = `FROM dbo.commerza_product_price_requests r
    JOIN ims_subproduct sp ON sp.sprid = r.sprid
    JOIN ims_masterproduct mp ON mp.mprid = r.mprid
    LEFT JOIN portal_master pm ON pm.pmid = r.pmid`;
  const [rows, total, pendingCount] = await Promise.all([
    db.query(DB, `SELECT r.*, mp.producttitle, sp.color, sp.size, sp.unit, sp.prskucode, sp.productimages,
                         sp.sellmrp AS live_mrp, sp.actualprice AS live_price, sp.dap AS live_dap,
                         sp.offer_type AS live_offer_type, sp.offer_value AS live_offer_value, sp.offer_end_at AS live_offer_end_at,
                         pm.companyname AS shop_name
                  ${from} WHERE ${where} ORDER BY r.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${from} WHERE ${where}`, params),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_product_price_requests WHERE status = 'pending'"),
  ]);
  res.json({
    status: 'true',
    requests: rows.map((r) => ({
      ...r,
      thumbnail: String(r.productimages || '').split(/[\^,|]+/).map((x) => x.trim()).filter(Boolean)[0] || '',
    })),
    pendingCount: Number(pendingCount || 0),
    pagination: buildPagination(page, limit, Number(total || 0)),
  });
}));

/** Tells the owning shops' open Products pages (WebSocket event products.changed) to reload after admin reviewed their products. */
function announceProducts({ sprids = [], pmids = [] }) {
  (async () => {
    const owners = new Set(pmids.map(Number).filter(Boolean));
    if (sprids.length) {
      const rows = await db.query(
        DB,
        'SELECT DISTINCT mp.companyid AS pmid FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid WHERE sp.sprid = ANY(@ids::bigint[])',
        { ids: sprids.map(Number) }
      );
      rows.forEach((r) => owners.add(Number(r.pmid)));
    }
    const live = require('../lib/live');
    owners.forEach((pmid) => live.publishToShop(pmid, 'products.changed', {}));
  })().catch(() => { /* live updates are best effort */ });
}

router.post('/api/admin/product-price-requests/:id/approve', ...guard, asyncHandler(async (req, res) => {
  await priceRequests.ensurePriceRequestSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const by = String(req.user.userName || 'admin').slice(0, 120);
  const out = await db.tx(DB, async (t) => {
    const r = await t.queryOne("SELECT * FROM dbo.commerza_product_price_requests WHERE id = @id AND status = 'pending' FOR UPDATE", { id });
    if (!r) return { code: 404, message: 'This request is no longer waiting (already reviewed or replaced by a newer one).' };
    if (r.kind === 'price') {
      await priceRequests.applyPrice(t, r);
    } else {
      const done = await priceRequests.applyOfferRequest(t, r);
      if (done.error) return { code: 400, message: done.error };
    }
    await t.exec("UPDATE dbo.commerza_product_price_requests SET status = 'approved', reviewed_by = @by, reviewed_at = NOW() WHERE id = @id", { id, by });
    return { kind: r.kind, pmid: r.pmid, sprid: r.sprid };
  });
  if (out.code) return res.status(out.code).json({ status: 'false', message: out.message });
  announceProducts({ pmids: [out.pmid] });
  productNotifications.priceReviewed({ id });
  if (out.kind === 'offer') await announceOffers([out.sprid]);
  res.json({ status: 'true', message: out.kind === 'price' ? 'Price change approved: the new price is live.' : 'Offer approved: it runs on its dates. Customers see a notification on the website.' });
}));

router.post('/api/admin/product-price-requests/:id/reject', ...guard, asyncHandler(async (req, res) => {
  await priceRequests.ensurePriceRequestSchema();
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (reason.length < 3) return res.status(400).json({ status: 'false', message: 'Enter the reason for rejecting (the seller sees it).' });
  const done = await db.query(
    DB,
    "UPDATE dbo.commerza_product_price_requests SET status = 'rejected', reject_reason = @reason, reviewed_by = @by, reviewed_at = NOW() WHERE id = @id AND status = 'pending' RETURNING pmid",
    { id: parseInt(req.params.id, 10) || 0, reason, by: String(req.user.userName || 'admin').slice(0, 120) }
  );
  if (!done.length) return res.status(404).json({ status: 'false', message: 'This request is no longer waiting.' });
  announceProducts({ pmids: [done[0].pmid] });
  productNotifications.priceReviewed({ id: parseInt(req.params.id, 10) });
  res.json({ status: 'true', message: 'Rejected: the product keeps its current price.' });
}));

// ---- Order list filters (Overall Order and Website Orders pages) ---------------------------
/** Selling-side sorts for order lists; default newest first. */
const ORDER_SORTS = {
  newest: 'o.created_at DESC',
  oldest: 'o.created_at ASC',
  amount_high: 'o.total_amount DESC',
  amount_low: 'o.total_amount ASC',
  customer: 'lower(o.customer_name) ASC',
};

/**
 * WHERE conditions for an order list from the query string (table alias o, shop alias pm).
 * search / q: order no., invoice no., customer, phone, email, pincode, state, shop
 * status, payment (paymentStatus), delivery (deliveryMethod), source, shop (pmid), state, invoice (yes|no),
 * from / to (order date), min / max (order total), sort.
 */
function orderListFilters(query) {
  const val = (...keys) => {
    for (const k of keys) {
      const v = typeof query[k] === 'string' ? query[k].trim() : '';
      if (v && v.toLowerCase() !== 'all') return v.slice(0, 120);
    }
    return '';
  };
  const conds = [];
  const params = {};
  const eq = (sql, key, v) => { if (v) { conds.push(`LOWER(COALESCE(${sql}, '')) = LOWER(@${key})`); params[key] = v; } };
  eq('o.fulfillment_status', 'fStatus', val('status'));
  eq('o.payment_status', 'fPayment', val('payment', 'paymentStatus'));
  eq('o.delivery_method', 'fDelivery', val('delivery', 'deliveryMethod'));
  eq('o.order_source', 'fSource', val('source'));
  eq('o.delivery_state', 'fState', val('state'));
  const shop = parseInt(val('shop'), 10);
  if (shop > 0) { conds.push('o.pmid = @fShop'); params.fShop = shop; }
  const invoice = val('invoice').toLowerCase();
  if (invoice === 'yes') conds.push('o.invoice_number IS NOT NULL');
  if (invoice === 'no') conds.push('o.invoice_number IS NULL');
  const date = (k) => (/^\d{4}-\d{2}-\d{2}$/.test(val(k)) ? val(k) : '');
  if (date('from')) { conds.push('o.created_at >= @fFrom::date'); params.fFrom = date('from'); }
  if (date('to')) { conds.push("o.created_at < @fTo::date + interval '1 day'"); params.fTo = date('to'); }
  const amount = (k) => { const n = Number(val(k)); return val(k) !== '' && Number.isFinite(n) && n >= 0 ? n : null; };
  if (amount('min') !== null) { conds.push('o.total_amount >= @fMin'); params.fMin = amount('min'); }
  if (amount('max') !== null) { conds.push('o.total_amount <= @fMax'); params.fMax = amount('max'); }
  const q = val('search', 'q');
  if (q) {
    conds.push(`concat_ws(' ', o.order_number, o.invoice_number, o.customer_name, o.customer_phone, o.customer_email,
      o.delivery_pincode, o.delivery_state, pm.companyname) ILIKE @fQ`);
    params.fQ = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  }
  const orderBy = ORDER_SORTS[val('sort')] || ORDER_SORTS.newest;
  return { conds, params, orderBy };
}

/** Dropdown choices for the order filters: values that occur in the orders. */
router.get('/api/admin/orders/filter-options', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const distinct = (col) => db.query(DB,
    `SELECT DISTINCT ${col} AS v FROM commerza_orders WHERE COALESCE(${col}, '') <> '' ORDER BY 1 LIMIT 200`).then((r) => r.map((x) => x.v));
  const [statuses, payments, deliveries, sources, states, shops] = await Promise.all([
    distinct('fulfillment_status'), distinct('payment_status'), distinct('delivery_method'), distinct('order_source'), distinct('delivery_state'),
    db.query(DB, `SELECT DISTINCT o.pmid AS value, COALESCE(NULLIF(pm.companyname, ''), 'Shop #' || o.pmid) AS label
      FROM commerza_orders o LEFT JOIN portal_master pm ON pm.pmid = o.pmid ORDER BY 2 LIMIT 500`),
  ]);
  res.json({
    status: 'true',
    statuses, payments, deliveries, sources, states,
    shops: shops.map((s) => ({ value: String(s.value), label: s.label })),
    sorts: [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['amount_high', 'Amount: high to low'], ['amount_low', 'Amount: low to high'], ['customer', 'Customer A–Z']],
  });
}));

// ---- Orders & Disputes ---------------------------------------------------------------------
router.get('/api/admin/orders', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || 25, 10) || 25));
  const offset = (page - 1) * limit;

  const f = orderListFilters(req.query);
  const where = ['1=1', ...f.conds].join(' AND ');
  const params = { ...f.params, limit, offset };
  const total = Number(await db.scalar(
    DB,
    `SELECT COUNT(*)::int FROM commerza_orders o LEFT JOIN portal_master pm ON pm.pmid = o.pmid WHERE ${where}`,
    params
  ) || 0);

  const orders = await db.query(
    DB,
    `SELECT o.*, pm.companyname,
            s.provider, s.awb_code, s.courier_name, s.status AS shipment_status, s.tracking_url
     FROM commerza_orders o
     LEFT JOIN portal_master pm ON pm.pmid = o.pmid
     LEFT JOIN LATERAL (
       SELECT * FROM commerza_shipments sh WHERE sh.order_id = o.id ORDER BY sh.id DESC LIMIT 1
     ) s ON TRUE
     WHERE ${where}
     ORDER BY ${f.orderBy}, o.id DESC
     LIMIT @limit OFFSET @offset`,
    params
  );
  res.json({
    status: 'true',
    orders,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
}));

/**
 * GST tax invoice of any order (the same page the shop and the customer see; src/lib/orderInvoice.js).
 * Opening it gives the order its invoice number if it has none yet. ?format=html returns just the page.
 */
router.get('/api/admin/orders/:id/invoice', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const out = await orderInvoice.invoiceForOrder(parseInt(req.params.id, 10) || 0, '1=1', {});
  if (out.error) return res.status(out.status).json({ status: 'false', message: out.error });
  if (req.query.format === 'html') return res.type('html').send(out.html);
  res.json({ status: 'true', invoice: out.invoice, html: out.html });
}));

// ---- ZzOON company tax invoices (CGPL/26-27/01 ...; src/lib/companyInvoice.js) ----------------
const companyInvoice = require('../lib/companyInvoice');
const ciStates = () => Array.from({ length: 38 }, (_, i) => orderInvoice.findState(String(i + 1))).filter(Boolean);
const ciView = (row) => ({ ...companyInvoice.normalize(row), createdBy: row.created_by, createdAt: row.created_at, cancelReason: row.cancel_reason, cancelledAt: row.cancelled_at, pmid: row.pmid });
const ciError = (res, e) => {
  if (e && e.status === 400) return res.status(400).json({ status: 'false', message: e.message });
  throw e;
};

/** Company details, GST rates, states, financial years in use and the next number for ?date=. */
router.get('/api/admin/company-invoices/meta', ...guard, asyncHandler(async (req, res) => {
  await companyInvoice.ensureCompanyInvoiceSchema();
  const [next, years] = await Promise.all([
    companyInvoice.nextNumber(req.query.date),
    db.query(DB, 'SELECT DISTINCT fin_year FROM dbo.commerza_company_invoices ORDER BY fin_year DESC'),
  ]);
  const { logoUrl, ...company } = companyInvoice.COMPANY;
  res.json({
    status: 'true', company, rates: companyInvoice.RATES, defaultSac: companyInvoice.DEFAULT_SAC, states: ciStates(),
    next, finYears: years.map((r) => ({ value: r.fin_year, label: `${r.fin_year.slice(0, 2)}-${r.fin_year.slice(2)}` })),
  });
}));

/** Shops to bill: login id (customer id), name, address, email, phone, GSTIN, state and their latest packages. */
router.get('/api/admin/company-invoices/customers', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 2) return res.json({ status: 'true', customers: [] });
  const rows = await db.query(DB, `
    SELECT pm.pmid, pm.companyname, pm.mobileno, pm.comemailid, pm.address, pm.pincode, pm.areaname,
           COALESCE(sd.gst_number, '') AS gstin, COALESCE(sd.city, '') AS city, COALESCE(sd.state, '') AS state, pl.login_id
      FROM portal_master pm
      LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
      LEFT JOIN LATERAL (SELECT COALESCE(NULLIF(loginid, ''), username, '') AS login_id FROM portal_login l WHERE l.pmid = pm.pmid ORDER BY plid ASC LIMIT 1) pl ON TRUE
     WHERE pm.companyname ILIKE @q OR pm.mobileno ILIKE @q OR pm.comemailid ILIKE @q OR pl.login_id ILIKE @q
           OR COALESCE(sd.gst_number, '') ILIKE @q OR pm.pmid::text = @exact
     ORDER BY pm.pmid DESC LIMIT 15`, { q: `%${q.replace(/[\\%_]/g, '\\$&')}%`, exact: q });
  const ids = rows.map((r) => Number(r.pmid));
  const subs = ids.length ? await db.query(DB, `
    SELECT id, pmid, package_name, amount_paid, amount_expected, status, created_at
      FROM commerza_partner_subscriptions WHERE pmid = ANY(@ids::bigint[]) ORDER BY id DESC`, { ids }) : [];
  const customers = rows.map((r) => {
    const gstin = String(r.gstin || '').toUpperCase().replace(/\s/g, '');
    const state = orderInvoice.findState(/^\d{2}/.test(gstin) ? gstin.slice(0, 2) : r.state) || null;
    const address = [r.address, r.areaname, r.city, r.state, r.pincode].map((s) => String(s || '').trim()).filter(Boolean)
      .filter((s, i, a) => a.findIndex((x) => x.toLowerCase() === s.toLowerCase()) === i).join(', ');
    return {
      pmid: Number(r.pmid), customerId: r.login_id || '', name: r.companyname || '', address, email: r.comemailid || '',
      phone: r.mobileno || '', gstin, stateCode: state ? state.code : '',
      packages: subs.filter((s) => Number(s.pmid) === Number(r.pmid)).slice(0, 5).map((s) => ({
        id: s.id, name: s.package_name, amount: Number(s.amount_paid) || Number(s.amount_expected) || 0, status: s.status, date: s.created_at,
      })),
    };
  });
  res.json({ status: 'true', customers });
}));

router.get('/api/admin/company-invoices', ...guard, asyncHandler(async (req, res) => {
  await companyInvoice.ensureCompanyInvoiceSchema();
  const { page, limit, offset } = parsePagination(req.query, 20, 100);
  const conds = ['1=1'];
  const params = { limit, offset };
  const search = String(req.query.search || '').trim().slice(0, 80);
  if (search) {
    conds.push('(invoice_number ILIKE @q OR customer_name ILIKE @q OR customer_id ILIKE @q OR gstin ILIKE @q OR phone ILIKE @q OR email ILIKE @q)');
    params.q = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
  }
  if (/^\d{4}$/.test(String(req.query.fy || ''))) { conds.push('fin_year = @fy'); params.fy = String(req.query.fy); }
  if (['active', 'cancelled'].includes(req.query.status)) { conds.push('status = @status'); params.status = req.query.status; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || ''))) { conds.push('invoice_date >= @from::date'); params.from = req.query.from; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || ''))) { conds.push('invoice_date <= @to::date'); params.to = req.query.to; }
  const where = conds.join(' AND ');
  const [total, rows, sums] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_company_invoices WHERE ${where}`, params),
    db.query(DB, `SELECT * FROM dbo.commerza_company_invoices WHERE ${where} ORDER BY invoice_date DESC, fin_year DESC, seq DESC LIMIT @limit OFFSET @offset`, params),
    db.queryOne(DB, `SELECT COALESCE(SUM(taxable_total), 0) AS taxable, COALESCE(SUM(cgst + sgst + igst), 0) AS gst, COALESCE(SUM(grand_total), 0) AS total
                       FROM dbo.commerza_company_invoices WHERE ${where} AND status = 'active'`, params),
  ]);
  res.json({
    status: 'true', invoices: rows.map(ciView), pagination: buildPagination(page, limit, total),
    totals: { taxable: Number(sums.taxable), gst: Number(sums.gst), total: Number(sums.total) },
  });
}));

/** Form preview: the printable page without saving or taking a number. */
router.post('/api/admin/company-invoices/preview', ...guard, asyncHandler(async (req, res) => {
  try {
    const inv = companyInvoice.computeInvoice(req.body || {});
    const next = await companyInvoice.nextNumber(inv.invoiceDate);
    res.json({ status: 'true', invoice: { ...inv, number: next.number }, html: companyInvoice.renderCompanyInvoiceHtml({ ...inv, number: next.number }, { preview: true }) });
  } catch (e) { ciError(res, e); }
}));

router.post('/api/admin/company-invoices', ...guard, asyncHandler(async (req, res) => {
  try {
    const row = await companyInvoice.createInvoice(req.body || {}, req.user?.userName || 'admin');
    res.status(201).json({ status: 'true', message: `Invoice ${row.invoice_number} created`, invoice: ciView(row), html: companyInvoice.renderCompanyInvoiceHtml(row) });
  } catch (e) { ciError(res, e); }
}));

router.get('/api/admin/company-invoices/:id', ...guard, asyncHandler(async (req, res) => {
  await companyInvoice.ensureCompanyInvoiceSchema();
  const row = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_company_invoices WHERE id = @id', { id: parseInt(req.params.id, 10) || 0 });
  if (!row) return res.status(404).json({ status: 'false', message: 'Invoice not found' });
  const html = companyInvoice.renderCompanyInvoiceHtml(row);
  if (req.query.format === 'html') return res.type('html').send(html);
  res.json({ status: 'true', invoice: ciView(row), html });
}));

/** Cancels an invoice. Its number stays used (never reissued), as GST requires. */
router.post('/api/admin/company-invoices/:id/cancel', ...guard, asyncHandler(async (req, res) => {
  await companyInvoice.ensureCompanyInvoiceSchema();
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!reason) return res.status(400).json({ status: 'false', message: 'Enter the reason for cancelling' });
  const row = await db.queryOne(DB, `
    UPDATE dbo.commerza_company_invoices SET status = 'cancelled', cancel_reason = @reason, cancelled_at = NOW()
     WHERE id = @id AND status = 'active' RETURNING *`, { id: parseInt(req.params.id, 10) || 0, reason });
  if (!row) return res.status(404).json({ status: 'false', message: 'Invoice not found or already cancelled' });
  res.json({ status: 'true', message: `Invoice ${row.invoice_number} cancelled`, invoice: ciView(row) });
}));

/** Allowed order steps. Delivered and cancelled are final. */
const ORDER_NEXT = {
  pending: ['accepted', 'cancelled'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['out_for_delivery', 'shipped', 'ready_for_pickup', 'cancelled'],
  ready_for_pickup: ['delivered', 'cancelled'], // pickup orders: delivered = collected at the shop
  shipped: ['out_for_delivery', 'delivered'],
  out_for_delivery: ['delivered'],
  on_hold: ['accepted', 'cancelled'],
  hold: ['accepted', 'cancelled'],
  delivered: [],
  cancelled: [],
};
router.patch('/api/admin/orders/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const status = String(req.body?.status || '').trim();
  if (!Number.isInteger(id) || !Object.hasOwn(ORDER_NEXT, status)) {
    return res.status(400).json({ status: 'false', message: 'Invalid order id or status' });
  }
  await orderStock.ensureOrderStockSchema();
  const result = await db.tx(DB, async (t) => {
    const order = await t.queryOne('SELECT fulfillment_status AS st, delivery_method AS method, payment_status, referral_member_regno FROM commerza_orders WHERE id = @id FOR UPDATE', { id });
    if (!order) return [404, 'Order not found'];
    if (!(ORDER_NEXT[order.st] || []).includes(status)) return [409, `An order that is "${order.st}" cannot become "${status}"`];
    // Pickup orders are collected at the shop: ready_for_pickup only for them, out for delivery / shipped never.
    const isPickup = String(order.method || '').toLowerCase() === 'pickup';
    if (isPickup && ['out_for_delivery', 'shipped'].includes(status)) return [409, 'A store pickup order cannot be sent out for delivery'];
    if (!isPickup && status === 'ready_for_pickup') return [409, 'Only store pickup orders can be marked ready for pickup'];
    // Refunds are paid manually, see /refund below.
    await t.exec(
      `UPDATE commerza_orders SET fulfillment_status = @status, updated_at = NOW(),
         payment_status = CASE WHEN NOT @cancel THEN payment_status
           WHEN payment_status = 'paid' THEN 'refund_pending'
           WHEN payment_status IN ('cod_pending', 'pending') THEN 'cancelled' ELSE payment_status END
       WHERE id = @id`,
      { id, status, cancel: status === 'cancelled' }
    );
    await orderStock.syncTx(t, id); // cancelled: the stock goes back
    return [200, 'Order status updated'];
  });
  if (result[0] === 200) {
    if (status === 'delivered') await require('../lib/referralCashback').settleReferralCashback(id);
    if (status === 'out_for_delivery') await require('../lib/orderSms').sendDeliveryOtp(id);
    if (status === 'delivered') require('../lib/orderSms').notifyDelivered(id); // customer SMS
    require('../lib/orderEmails').notifyOrderStatus(id, status);
  }
  res.status(result[0]).json({ status: result[0] === 200 ? 'true' : 'false', message: result[1] });
}));

/** Admin verifies an external payment before recording it as settled. This endpoint does not charge a card or collect money. */
router.patch('/api/admin/orders/:id/payment', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const reference = String(req.body?.reference || '').trim();
  if (!Number.isInteger(id) || !reference || reference.length > 120) {
    return res.status(400).json({ status: 'false', message: 'Enter the verified payment reference (up to 120 characters).' });
  }
  const updated = await db.exec(DB,
    `UPDATE commerza_orders SET payment_status = 'paid', payment_reference = @reference, updated_at = NOW()
      WHERE id = @id AND payment_status IN ('payment_pending', 'pending', 'cod_pending')`, { id, reference });
  if (!updated) return res.status(409).json({ status: 'false', message: 'Order is missing or payment is already settled.' });
  await require('../lib/referralCashback').settleReferralCashback(id);
  res.json({ status: 'true', message: 'Verified payment recorded.' });
}));

/** Records a refund already paid outside the app; no money moves here. */
router.patch('/api/admin/orders/:id/refund', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const reference = String(req.body?.reference || '').trim();
  if (!Number.isInteger(id) || !reference || reference.length > 120) {
    return res.status(400).json({ status: 'false', message: 'Enter the refund reference (up to 120 characters)' });
  }
  // 'paid' covers orders cancelled by the shop, the rider or Shiprocket.
  const updated = await db.exec(
    DB,
    `UPDATE commerza_orders SET payment_status = 'refunded', refund_reference = @reference, refunded_at = NOW(), updated_at = NOW()
     WHERE id = @id AND fulfillment_status = 'cancelled' AND payment_status IN ('refund_pending', 'paid')`,
    { id, reference }
  );
  if (!updated) return res.status(409).json({ status: 'false', message: 'No refund is due on this order' });
  require('../lib/orderEmails').notifyOrderRefunded(id);
  res.json({ status: 'true', message: 'Refund recorded' });
}));

router.get('/api/admin/disputes', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim();
  const conds = ['1=1'];
  const params = { limit, offset };
  if (statusFilter && statusFilter !== 'all') {
    conds.push('d.status = @statusFilter');
    params.statusFilter = statusFilter;
  }
  if (search) {
    conds.push('(d.subject ILIKE @q OR COALESCE(d.description, \'\') ILIKE @q OR COALESCE(pm.companyname, \'\') ILIKE @q OR COALESCE(o.order_number, \'\') ILIKE @q)');
    params.q = `%${search}%`;
  }
  const where = conds.join(' AND ');
  const [total, disputes] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int
       FROM commerza_disputes d
       LEFT JOIN portal_master pm ON pm.pmid = d.pmid
       LEFT JOIN commerza_orders o ON o.id = d.order_id
       WHERE ${where}`,
      params
    ),
    db.query(
      DB,
      `SELECT d.*, pm.companyname, o.order_number
       FROM commerza_disputes d
       LEFT JOIN portal_master pm ON pm.pmid = d.pmid
       LEFT JOIN commerza_orders o ON o.id = d.order_id
       WHERE ${where}
       ORDER BY d.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({ status: 'true', disputes, pagination: buildPagination(page, limit, total) });
}));

router.post('/api/admin/disputes', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { orderId, pmid, raisedBy = 'admin', subject, description = '' } = req.body || {};
  if (!subject) return res.status(400).json({ status: 'false', message: 'subject is required' });
  const row = await db.queryOne(
    DB,
    `INSERT INTO commerza_disputes (order_id, pmid, raised_by, subject, description)
     VALUES (@orderId, @pmid, @raisedBy, @subject, @description) RETURNING *`,
    { orderId: orderId || null, pmid: pmid || null, raisedBy, subject, description }
  );
  res.status(201).json({ status: 'true', dispute: row });
}));

router.patch('/api/admin/disputes/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const { status = 'resolved', resolutionNote = '' } = req.body || {};
  const updated = await db.exec(
    DB,
    `UPDATE commerza_disputes SET status = @status, resolution_note = @note, updated_at = NOW() WHERE id = @id`,
    { id, status, note: resolutionNote }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Dispute not found' });
  res.json({ status: 'true', message: 'Dispute updated' });
}));

// ---- Admin Staff Users & Roles -------------------------------------------------------------
router.get('/api/admin/users', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const roleFilter = String(req.query.role || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim();
  const conds = ['1=1'];
  const params = { limit, offset };
  if (roleFilter && roleFilter !== 'all') {
    conds.push('role = @roleFilter');
    params.roleFilter = roleFilter;
  }
  if (search) {
    conds.push('(full_name ILIKE @q OR email ILIKE @q OR phone ILIKE @q)');
    params.q = `%${search}%`;
  }
  const where = conds.join(' AND ');
  const [total, users] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_admin_users WHERE ${where}`, params),
    db.query(
      DB,
      `SELECT id, full_name, email, phone, role, is_active, created_at
       FROM commerza_admin_users
       WHERE ${where}
       ORDER BY id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({ status: 'true', users, pagination: buildPagination(page, limit, total) });
}));

router.post('/api/admin/users', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { fullName, email, phone = '', password, role = 'moderator' } = req.body || {};
  const validationErr = firstError([
    checkText(fullName, 'Full name', { required: true, min: 2, max: 100 }),
    checkEmail(email, { required: true, max: 120 }),
    checkPhone(phone, { required: false }),
    checkPassword(password, { required: true, min: 6, max: 64 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }
  if (!ADMIN_ROLES.includes(role)) {
    return res.status(400).json({ status: 'false', message: `Invalid role. Allowed: ${ADMIN_ROLES.join(', ')}` });
  }
  const row = await db.queryOne(
    DB,
    `INSERT INTO commerza_admin_users (full_name, email, phone, password, role)
     VALUES (@name, @email, @phone, @pw, @role)
     RETURNING id, full_name, email, phone, role, is_active, created_at`,
    { name: String(fullName).trim(), email: String(email).trim(), phone: String(phone), pw: hashStaffPassword(password), role }
  );
  res.status(201).json({ status: 'true', user: row });
}));

/** Ends every open session of a staff account, so reactivating it later does not revive them. */
const revokeStaffSessions = (id) => (id > 0 ? db.exec(
  DB,
  "UPDATE commerza_refresh_tokens SET revoked_at = NOW() WHERE user_type = 'admin' AND subject_id = @id AND revoked_at IS NULL",
  { id }
) : 0);

router.patch('/api/admin/users/:id', ...guard, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { role, is_active } = req.body || {};
  if (role !== undefined && role !== null && !ADMIN_ROLES.includes(role)) {
    return res.status(400).json({ status: 'false', message: `Invalid role. Allowed: ${ADMIN_ROLES.join(', ')}` });
  }
  if (is_active !== undefined && typeof is_active !== 'boolean') {
    return res.status(400).json({ status: 'false', message: 'is_active must be true or false' });
  }
  const updated = await db.exec(
    DB,
    `UPDATE commerza_admin_users
     SET role = COALESCE(@role, role),
         is_active = COALESCE(@active, is_active)
     WHERE id = @id`,
    { id, role: role ?? null, active: is_active !== undefined ? Boolean(is_active) : null }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Admin user not found' });
  if (is_active === false) await revokeStaffSessions(id);
  res.json({ status: 'true', message: 'Admin user updated' });
}));

router.delete('/api/admin/users/:id', ...guard, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  await db.exec(DB, 'DELETE FROM commerza_admin_users WHERE id = @id', { id });
  await revokeStaffSessions(id);
  res.json({ status: 'true', message: 'Admin user removed' });
}));

// ---- Admin Coupons Monitor -----------------------------------------------------------------
router.get('/api/admin/coupons', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const search = String(req.query.search || '').trim();
  const isActiveParam = String(req.query.isActive || '').trim().toLowerCase();
  const conds = ['1=1'];
  const params = { limit, offset };
  if (search) {
    conds.push('(c.code ILIKE @q OR c.title ILIKE @q OR COALESCE(pm.companyname, \'\') ILIKE @q OR COALESCE(mp.producttitle, \'\') ILIKE @q)');
    params.q = `%${search}%`;
  }
  if (isActiveParam === 'true' || isActiveParam === 'false') {
    conds.push('c.is_active = @isActive');
    params.isActive = isActiveParam === 'true';
  }
  const where = conds.join(' AND ');
  const [total, coupons] = await Promise.all([
    db.scalar(
      DB,
      `SELECT COUNT(*)::int
       FROM commerza_coupons c
       LEFT JOIN portal_master pm ON pm.pmid = c.pmid
       LEFT JOIN ims_masterproduct mp ON mp.mprid = c.mprid
       WHERE ${where}`,
      params
    ),
    db.query(
      DB,
      `SELECT c.*, pm.companyname, mp.producttitle
       FROM commerza_coupons c
       LEFT JOIN portal_master pm ON pm.pmid = c.pmid
       LEFT JOIN ims_masterproduct mp ON mp.mprid = c.mprid
       WHERE ${where}
       ORDER BY c.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  res.json({ status: 'true', coupons, pagination: buildPagination(page, limit, total) });
}));

router.patch('/api/admin/coupons/:id/toggle', ...guard, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const active = Boolean(req.body?.is_active);
  const updated = await db.exec(DB, 'UPDATE commerza_coupons SET is_active = @active WHERE id = @id', { id, active });
  if (!updated) return res.status(404).json({ status: 'false', message: 'Coupon not found' });
  res.json({ status: 'true', message: 'Coupon updated' });
}));

// ---- Admin Top-Up Wallet Approvals ---------------------------------------------------------
router.get('/api/admin/topups', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim();

  const partnerConds = ['1=1'];
  const partnerParams = {};
  if (['pending', 'approved', 'rejected'].includes(statusFilter)) {
    partnerConds.push('t.status = @statusFilter');
    partnerParams.statusFilter = statusFilter;
  }
  if (search) {
    partnerConds.push("(pm.companyname ILIKE @q OR pm.comemailid ILIKE @q OR pm.mobileno ILIKE @q OR COALESCE(t.transaction_ref, '') ILIKE @q)");
    partnerParams.q = `%${search}%`;
  }

  const memberConds = ['1=1'];
  const memberParams = {};
  if (['pending', 'approved', 'rejected'].includes(statusFilter)) {
    memberConds.push('lower(COALESCE(d.status, \'\')) = @statusFilter');
    memberParams.statusFilter = statusFilter;
  }
  if (search) {
    memberConds.push("(COALESCE(m.loginid,'') ILIKE @q OR COALESCE(m.fname,'') ILIKE @q OR COALESCE(m.mobile,'') ILIKE @q OR COALESCE(m.emailid,'') ILIKE @q OR COALESCE(d.referencenumber,'') ILIKE @q OR COALESCE(d.transactionid,'') ILIKE @q)");
    memberParams.q = `%${search}%`;
  }

  const [partnerRows, memberRows] = await Promise.all([
    db.query(
      DB,
      `SELECT t.*, pm.companyname, pm.comemailid, pm.mobileno
       FROM commerza_partner_topup_requests t
       LEFT JOIN portal_master pm ON pm.pmid = t.pmid
       WHERE ${partnerConds.join(' AND ')}
       ORDER BY t.id DESC`,
      partnerParams
    ),
    db.query(
      'affiliate',
      `SELECT d.tfhid, d.regno, d.amount, d.remark, d.status, d.paymentmodename, d.challanimage,
              d.bankname, d.branchname, d.referencenumber, d.referencedate, d.remarkbymember, d.transactionid, d.created_on,
              m.loginid, m.username, m.mobile, m.emailid,
              TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname)) AS fullname
       FROM dbo.tbl_deposit_request d
       LEFT JOIN dbo.member_master m ON m.regno = d.regno
       WHERE ${memberConds.join(' AND ')}
       ORDER BY d.tfhid DESC`,
      memberParams
    ).catch(() => []),
  ]);

  const mappedPartner = partnerRows.map((r) => ({ ...r, source: 'partner' }));
  const mappedMember = memberRows.map((d) => ({
    id: `member-${d.tfhid}`,
    source: 'member',
    regno: d.regno,
    companyname: `${d.fullname || d.username || 'Member'} (${d.loginid || d.regno})`,
    comemailid: d.emailid || '',
    mobileno: d.mobile || '',
    amount: Number(d.amount || 0),
    payment_method: d.paymentmodename || 'Deposit',
    bank_name: d.bankname || '',
    branch_name: d.branchname || '',
    reference_date: d.referencedate || '',
    transaction_ref: d.referencenumber || d.transactionid || '',
    payment_proof_url: d.challanimage || '',
    notes: d.remarkbymember || '',
    status: String(d.status || 'pending').toLowerCase(),
    admin_remark: d.remark || '',
    created_at: d.created_on,
  }));

  const sourceFilter = String(req.query.source || 'all').trim().toLowerCase();
  const baseRows = sourceFilter === 'member'
    ? [...mappedMember]
    : sourceFilter === 'partner'
      ? [...mappedPartner]
      : [...mappedMember, ...mappedPartner];

  const allUnfiltered = await (async () => {
    if (statusFilter === 'all' && !search) return baseRows;
    if (sourceFilter === 'member') {
      const allMem = await db.query('affiliate', 'SELECT status, amount FROM dbo.tbl_deposit_request').catch(() => []);
      return allMem.map((d) => ({ status: String(d.status || 'pending').toLowerCase(), amount: Number(d.amount || 0) }));
    }
    return baseRows;
  })();

  const summary = {
    total: allUnfiltered.length,
    pending: allUnfiltered.filter((r) => r.status === 'pending').length,
    approved: allUnfiltered.filter((r) => r.status === 'approved').length,
    rejected: allUnfiltered.filter((r) => r.status === 'rejected').length,
    pendingAmount: allUnfiltered.filter((r) => r.status === 'pending').reduce((s, r) => s + Number(r.amount || 0), 0),
  };

  const combined = baseRows.sort(
    (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
  );
  const total = combined.length;
  const topups = combined.slice(offset, offset + limit);
  res.json({ status: 'true', topups, summary, pagination: buildPagination(page, limit, total) });
}));

router.patch('/api/admin/topups/:id/review', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rawId = String(req.params.id || '');
  const { action, verifiedAmount, remark: rawRemark, admin_remark } = req.body || {};
  const remark = String(rawRemark ?? admin_remark ?? '');
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  }

  if (rawId.startsWith('member-')) {
    const tfhid = parseInt(rawId.replace('member-', ''), 10);
    if (!Number.isFinite(tfhid) || tfhid <= 0) {
      return res.status(400).json({ status: 'false', message: 'Invalid member deposit request ID' });
    }
    const depRow = await db.queryOne('affiliate', 'SELECT * FROM tbl_deposit_request WHERE tfhid = @tfhid', { tfhid });
    if (!depRow) return res.status(404).json({ status: 'false', message: 'Member deposit request not found' });
    // Only a Pending request can be reviewed (no approve-after-reject, no double credit).
    if (String(depRow.status || '').toLowerCase() !== 'pending') {
      return res.status(409).json({ status: 'false', message: `Deposit request is already ${String(depRow.status || 'processed').toLowerCase()}` });
    }
    const requested = Number(depRow.amount || 0);
    const amount = verifiedAmount !== undefined && verifiedAmount !== null && verifiedAmount !== '' ? Number(verifiedAmount) : requested;
    if (action === 'approve' && (!Number.isFinite(amount) || amount <= 0 || amount > requested)) {
      return res.status(400).json({ status: 'false', message: 'Approved amount must be greater than 0 and not more than the requested amount' });
    }
    if (action === 'reject' && !String(remark || '').trim()) {
      return res.status(400).json({ status: 'false', message: 'A remark is required when rejecting a deposit' });
    }
    const adminTag = `[admin ${req.user?.username || req.user?.adminId || req.user?.id || req.user?.plid || '?'} @ ${new Date().toISOString()}]`;

    // Unqualified table names: the connection search_path is dbo,public, so this works whether the tables live in dbo or public.
    const done = await db.tx('affiliate', async (t) => {
      // Claim the row atomically: a concurrent second click finds no Pending row and credits nothing.
      const isApprove = action === 'approve';
      const remarkVal = `${String(remark || (isApprove ? 'Approved by Admin' : '')).trim()} ${adminTag}`.trim();
      const claimed = await t.query(
        isApprove
          ? `UPDATE tbl_deposit_request
             SET status = @st, isverifiedbyadmin = @iv, amount = @amount, remark = @remark
             WHERE tfhid = @tfhid AND lower(coalesce(status, '')) = 'pending'
             RETURNING tfhid`
          : `UPDATE tbl_deposit_request
             SET status = @st, isverifiedbyadmin = @iv, remark = @remark
             WHERE tfhid = @tfhid AND lower(coalesce(status, '')) = 'pending'
             RETURNING tfhid`,
        isApprove
          ? { tfhid, st: 'Approved', iv: 1, amount, remark: remarkVal }
          : { tfhid, st: 'Rejected', iv: 2, remark: remarkVal }
      );
      if (!claimed.length) return false;
      if (action === 'approve') {
        await t.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
        const nextPidRow = await t.query('SELECT COALESCE(MAX(processid), 0) + 1 AS pid FROM money_statements');
        const nextPid = Number(nextPidRow?.[0]?.pid || 1);
        const remarkText = [depRow.paymentmodename || 'Deposit Approved', depRow.bankname, depRow.referencenumber ? `Ref: ${depRow.referencenumber}` : '', remark].filter(Boolean).join(' · ');
        await t.query(
          `INSERT INTO money_statements (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, status, transactiontype, referencenumber)
           VALUES (@pid, @regno, NOW(), 'Cr', @amt, 0, @rem, true, 1, @refno)`,
          { pid: nextPid, regno: depRow.regno, amt: amount, rem: remarkText, refno: depRow.referencenumber || depRow.transactionid || '' }
        );
        const mpRes = await t.query('SELECT 1 FROM member_performance WHERE regno = @r LIMIT 1 FOR UPDATE', { r: depRow.regno });
        if (mpRes.length > 0) {
          await t.query('UPDATE member_performance SET available_fund = COALESCE(available_fund, 0) + @amt, credited_fund = COALESCE(credited_fund, 0) + @amt WHERE regno = @r', { amt: amount, r: depRow.regno });
        } else {
          await t.query('INSERT INTO member_performance (regno, available_fund, credited_fund) VALUES (@r, @amt, @amt)', { r: depRow.regno, amt: amount });
        }
      }
      return true;
    });
    if (!done) return res.status(409).json({ status: 'false', message: 'Deposit request was already processed' });

    return res.json({ status: 'true', message: `Member deposit ${action === 'approve' ? 'approved and credited to wallet' : 'rejected'}` });
  }

  const id = parseInt(rawId, 10);
  const reqRow = await db.queryOne(DB, 'SELECT * FROM commerza_partner_topup_requests WHERE id = @id', { id });
  if (!reqRow) return res.status(404).json({ status: 'false', message: 'Top-up request not found' });
  if (reqRow.status === 'approved') {
    return res.status(409).json({ status: 'false', message: 'Top-up request is already approved' });
  }

  await db.tx(DB, async (t) => {
    if (action === 'approve') {
      const amount = verifiedAmount !== undefined ? Number(verifiedAmount) : Number(reqRow.amount);
      await t.query(
        `UPDATE commerza_partner_topup_requests
         SET status = 'approved', amount = @amount, admin_remark = @remark, verified_by = @admin, updated_at = NOW()
         WHERE id = @id`,
        { id, amount, remark: String(remark), admin: req.user.userName || 'admin' }
      );
      await t.query(
        `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, status)
         VALUES (@pmid, 'topup', 'credit', 'topup', @amount, @desc, 'completed')`,
        {
          pmid: reqRow.pmid,
          amount,
          desc: `Wallet Top-Up approved (Ref: ${reqRow.transaction_ref})`,
        }
      );
    } else {
      await t.query(
        `UPDATE commerza_partner_topup_requests
         SET status = 'rejected', admin_remark = @remark, verified_by = @admin, updated_at = NOW()
         WHERE id = @id`,
        { id, remark: String(remark || 'Payment verification failed'), admin: req.user.userName || 'admin' }
      );
    }
  });

  res.json({ status: 'true', message: `Top-up ${action === 'approve' ? 'approved and credited to wallet' : 'rejected'}` });
}));

// ---- Unified Member & Shop Management (Every Shop IS a Member) ------------------------------
router.get('/api/admin/members', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const filter = String(req.query.filter || 'all').toLowerCase();
  const kycStatus = String(req.query.kycStatus || 'ALL').toUpperCase();
  const search = String(req.query.search || '').trim();
  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || 25, 10) || 25));
  const offset = (page - 1) * limit;

  let where = '1=1';
  if (filter === 'paid') {
    where += " AND sub.status = 'approved' AND COALESCE(pm.active, true) = true";
  } else if (filter === 'free') {
    where += " AND COALESCE(sub.status, '') != 'approved' AND COALESCE(pm.active, true) = true";
  } else if (filter === 'blocked') {
    where += ' AND COALESCE(pm.active, true) = false';
  }
  if (['PENDING', 'APPROVED', 'REJECTED'].includes(kycStatus)) {
    where += " AND COALESCE(sd.kyc_all_status, 'PENDING') = @kycStatus";
  }
  if (search) {
    where += ` AND (
      pm.pmid::text ILIKE @q OR COALESCE(pl.referalcode, '') ILIKE @q
      OR pm.companyname ILIKE @q OR pm.mobileno ILIKE @q
      OR COALESCE(pm.comemailid, '') ILIKE @q OR COALESCE(pl.emailid, '') ILIKE @q
    )`;
  }

  const params = { kycStatus, q: `%${search}%`, limit, offset };
  const total = Number(await db.scalar(
    DB,
    `SELECT COUNT(*)::int
     FROM portal_master pm
     LEFT JOIN LATERAL (
       SELECT plid, pmid, emailid, referalcode
       FROM portal_login l WHERE l.pmid = pm.pmid ORDER BY l.plid ASC LIMIT 1
     ) pl ON TRUE
     LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN LATERAL (
       SELECT status FROM commerza_partner_subscriptions s
       WHERE s.pmid = pm.pmid AND s.status = 'approved' ORDER BY s.id DESC LIMIT 1
     ) sub ON TRUE
     WHERE ${where}`,
    params
  ) || 0);

  const members = await db.query(
    DB,
    `SELECT pm.pmid,
            COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pm.pmid::text) AS username,
            pm.companyname AS shop_name,
            TRIM(CONCAT(COALESCE(pl.fname, ''), ' ', COALESCE(pl.lname, ''))) AS owner_name,
            pm.mobileno,
            COALESCE(NULLIF(pm.comemailid, ''), pl.emailid, '') AS email,
            pm.address,
            pm.pincode,
            pm.areaname,
            COALESCE(pm.active, true) AS active,
            COALESCE(pm.isverified, 0) AS isverified,
            pm.doc AS join_date,
            COALESCE(NULLIF(pl.refral_id, ''), sp_ref.referalcode, '') AS sponsor_username,
            COALESCE(sp_ref.referalcode, NULLIF(pl.refral_id, ''), '') AS parent_username,
            sd.city, sd.state, sd.gst_number, sd.pan_number, sd.fssai_or_license,
            sd.bank_account_name, sd.bank_account_number, sd.bank_ifsc, sd.upi_id,
            sd.shop_logo_url, sd.shop_banner_url, sd.is_profile_completed,
            COALESCE(sd.block_remark, '') AS block_remark,
            COALESCE(sd.kyc_mode, 'ONLINE') AS kyc_mode,
            COALESCE(sd.kyc_photo_status, 'PENDING') AS kyc_photo_status,
            COALESCE(sd.kyc_id_status, 'PENDING') AS kyc_id_status,
            COALESCE(sd.kyc_tax_status, 'PENDING') AS kyc_tax_status,
            COALESCE(sd.kyc_bank_status, 'PENDING') AS kyc_bank_status,
            COALESCE(sd.kyc_profile_status, 'PENDING') AS kyc_profile_status,
            COALESCE(sd.kyc_all_status, 'PENDING') AS kyc_all_status,
            sd.kyc_approved_at,
            COALESCE(sd.kyc_remark, '') AS kyc_remark,
            sub.id AS subscription_id,
            sub.package_id,
            COALESCE(sub.package_name, '') AS package_name,
            COALESCE(sub.amount_paid, 0)::numeric(12,2) AS package_amount,
            sub.status AS subscription_status,
            sub.starts_at AS activation_date,
            COALESCE(wt.topup_balance, 0)::numeric(12,2) AS topup_balance,
            COALESCE(wt.income_balance, 0)::numeric(12,2) AS income_balance,
            COALESCE(wt.cp_points, 0)::numeric(12,2) AS cp_points
     FROM portal_master pm
     LEFT JOIN LATERAL (
       SELECT plid, pmid, emailid, fname, lname, referalcode, intro_plid, refral_id
       FROM portal_login l
       WHERE l.pmid = pm.pmid
       ORDER BY l.plid ASC LIMIT 1
     ) pl ON TRUE
     LEFT JOIN portal_login sp_ref ON sp_ref.plid = pl.intro_plid
     LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN LATERAL (
       SELECT id, package_id, package_name, amount_paid, status, starts_at
       FROM commerza_partner_subscriptions s
       WHERE s.pmid = pm.pmid AND s.status = 'approved'
       ORDER BY s.id DESC LIMIT 1
     ) sub ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         COALESCE(SUM(CASE WHEN wallet_type = 'topup' AND status != 'rejected' THEN (CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END) ELSE 0 END), 0) AS topup_balance,
         COALESCE(SUM(CASE WHEN wallet_type = 'income' AND status != 'rejected' THEN (CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END) ELSE 0 END), 0) AS income_balance,
         COALESCE(SUM(CASE WHEN wallet_type = 'income' AND tx_type = 'credit' AND status != 'rejected' THEN amount ELSE 0 END), 0) AS cp_points
       FROM commerza_partner_wallet_tx w
       WHERE w.pmid = pm.pmid
     ) wt ON TRUE
     WHERE ${where}
     ORDER BY pm.pmid DESC
     LIMIT @limit OFFSET @offset`,
    params
  );

  res.json({
    status: 'true',
    members,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
}));

router.patch('/api/admin/members/:pmid/block', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = parseInt(req.params.pmid, 10);
  const { active, remark = '' } = req.body || {};
  const isActive = Boolean(active);

  await db.tx(DB, async (t) => {
    const updated = await t.exec('UPDATE portal_master SET active = @active WHERE pmid = @pmid', { pmid, active: isActive });
    if (!updated) {
      const err = new Error('Shop/Member not found');
      err.status = 404;
      throw err;
    }
    await t.query('UPDATE portal_login SET active = @active, isactive = @active WHERE pmid = @pmid', { pmid, active: isActive });
    await t.query(
      `INSERT INTO commerza_shop_details (pmid, block_remark, updated_at)
       VALUES (@pmid, @remark, NOW())
       ON CONFLICT (pmid) DO UPDATE SET block_remark = @remark, updated_at = NOW()`,
      { pmid, remark: isActive ? '' : String(remark || 'Blocked by admin') }
    );
  });

  res.json({ status: 'true', message: `Member/Shop ${isActive ? 'unblocked' : 'blocked'}`, active: isActive });
}));

router.patch('/api/admin/members/:pmid/kyc', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = parseInt(req.params.pmid, 10);
  const b = req.body || {};
  const action = String(b.action || 'update');

  const existing = await db.queryOne(DB, 'SELECT * FROM commerza_shop_details WHERE pmid = @pmid', { pmid });
  const norm = (val, fallback) => {
    const u = String(val || fallback || 'PENDING').toUpperCase();
    return ['PENDING', 'APPROVED', 'REJECTED'].includes(u) ? u : 'PENDING';
  };

  let photo = norm(b.photo, existing?.kyc_photo_status);
  let idProof = norm(b.id_proof, existing?.kyc_id_status);
  let tax = norm(b.tax, existing?.kyc_tax_status);
  let bank = norm(b.bank, existing?.kyc_bank_status);
  let profile = norm(b.profile, existing?.kyc_profile_status);

  if (action === 'approve_all') {
    photo = idProof = tax = bank = profile = 'APPROVED';
  } else if (action === 'reject_all') {
    photo = idProof = tax = bank = profile = 'REJECTED';
  }

  const statuses = [photo, idProof, tax, bank, profile];
  const allStatus = statuses.every((s) => s === 'APPROVED')
    ? 'APPROVED'
    : statuses.some((s) => s === 'REJECTED')
      ? 'REJECTED'
      : 'PENDING';

  const kycMode = String(b.kycMode || existing?.kyc_mode || 'ONLINE').toUpperCase();
  const remark = String(b.remark ?? existing?.kyc_remark ?? '');
  const approvedAt = allStatus === 'APPROVED' ? (existing?.kyc_approved_at || new Date()) : null;

  await db.tx(DB, async (t) => {
    await t.query(
      `INSERT INTO commerza_shop_details (
         pmid, kyc_mode, kyc_photo_status, kyc_id_status, kyc_tax_status,
         kyc_bank_status, kyc_profile_status, kyc_all_status, kyc_approved_at, kyc_remark, updated_at
       ) VALUES (
         @pmid, @kycMode, @photo, @idProof, @tax,
         @bank, @profile, @allStatus, @approvedAt, @remark, NOW()
       )
       ON CONFLICT (pmid) DO UPDATE SET
         kyc_mode = EXCLUDED.kyc_mode,
         kyc_photo_status = EXCLUDED.kyc_photo_status,
         kyc_id_status = EXCLUDED.kyc_id_status,
         kyc_tax_status = EXCLUDED.kyc_tax_status,
         kyc_bank_status = EXCLUDED.kyc_bank_status,
         kyc_profile_status = EXCLUDED.kyc_profile_status,
         kyc_all_status = EXCLUDED.kyc_all_status,
         kyc_approved_at = EXCLUDED.kyc_approved_at,
         kyc_remark = EXCLUDED.kyc_remark,
         updated_at = NOW()`,
      { pmid, kycMode, photo, idProof, tax, bank, profile, allStatus, approvedAt, remark }
    );
    if (allStatus === 'APPROVED') {
      await t.query('UPDATE portal_master SET isverified = 1 WHERE pmid = @pmid', { pmid });
    }
  });

  // Tell the seller when a document was approved or rejected now (saving without a change sends nothing).
  const docs = [
    ['Photo', photo, existing?.kyc_photo_status], ['ID proof', idProof, existing?.kyc_id_status], ['Tax / PAN', tax, existing?.kyc_tax_status],
    ['Bank', bank, existing?.kyc_bank_status], ['Profile', profile, existing?.kyc_profile_status],
  ];
  if (docs.some(([, now, before]) => now !== 'PENDING' && now !== String(before || 'PENDING').toUpperCase())) {
    const named = (s) => docs.filter(([, now]) => now === s).map(([name]) => name);
    productNotifications.kycReviewed({
      pmid, status: allStatus === 'PENDING' ? 'partial' : allStatus.toLowerCase(), remark: String(b.remark ?? ''),
      documents: { approved: named('APPROVED'), rejected: named('REJECTED'), waiting: named('PENDING') },
    });
  }

  res.json({
    status: 'true',
    message: `KYC updated (${allStatus})`,
    kyc: { photo, id_proof: idProof, tax, bank, profile, all_status: allStatus },
  });
}));

router.get('/api/admin/businesskyc/:pmid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmid = parseInt(req.params.pmid, 10);
  if (!Number.isFinite(pmid) || pmid <= 0) {
    return res.status(400).json({ status: 'false', message: 'Invalid merchant ID' });
  }
  const pm = await db.queryOne(DB, 'SELECT * FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid });
  if (!pm) return res.status(404).json({ status: 'false', message: 'Merchant not found' });

  const [sd, pl] = await Promise.all([
    db.queryOne(DB, 'SELECT * FROM commerza_shop_details WHERE pmid = @pmid LIMIT 1', { pmid }).catch(() => null),
    db.queryOne(DB, 'SELECT * FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1', { pmid }).catch(() => null),
  ]);
  const bk = await db.queryOne(DB, 'SELECT * FROM tbl_businesskycdetails WHERE plid = @plid ORDER BY tbkdid DESC LIMIT 1', { plid: Number(pl?.plid || pm.plid || 0) }).catch(() => null);

  res.json({
    status: 'true',
    business: {
      pmid: Number(pm.pmid),
      username: pl?.referalcode || pl?.loginid || `CMZ-P${pm.pmid}`,
      companyName: pm.companyname || '',
      noOfEmployees: pm.noofemployee || '',
      websiteUrl: pm.url || '',
      establishmentYear: pm.yearofestable || '',
      aboutBusiness: pm.companydesc || '',
      gstNo: pm.gstno || sd?.gst_number || '',
      cinNo: pm.cinno || '',
      address: pm.address || '',
      areaName: pm.areaname || '',
      landmark: pm.lankmark || '',
      state: pm.state || '',
      city: pm.city || '',
      pincode: pm.pincode || '',
      phoneNo: pm.mobileno || pl?.phone || '',
      emailId: pm.comemailid || pl?.emailid || '',
    },
    kyc: {
      entityType: bk?.entitytype || 'Sole Proprietor',
      panNo: bk?.panno || sd?.pan_number || pl?.panno || '',
      doi: bk?.doi || '',
      panImage: sd?.pan_image_url || '',
      addressType: pl?.idtype || 'Passport / Business Address Proof',
      addressTypeNo: pl?.idrefno || '',
      addressImage: sd?.id_proof_url || '',
      bankImage: sd?.bank_proof_url || '',
      accountHolderName: sd?.bank_account_name || [pl?.fname, pl?.lname].filter(Boolean).join(' ').trim() || pm.companyname || '',
      accountNo: sd?.bank_account_no || '',
      ifscCode: sd?.bank_ifsc || '',
      bankName: sd?.bank_name || '',
      branchName: sd?.bank_branch || '',
      bankAddress: pm.address || '',
      bankState: pm.state || '',
      bankCity: pm.city || '',
      photoStatus: sd?.kyc_photo_status || 'PENDING',
      idStatus: sd?.kyc_id_status || 'PENDING',
      taxStatus: sd?.kyc_tax_status || 'PENDING',
      bankStatus: sd?.kyc_bank_status || 'PENDING',
      profileStatus: sd?.kyc_profile_status || 'PENDING',
      allStatus: sd?.kyc_all_status || 'PENDING',
      remark: sd?.kyc_remark || '',
    },
  });
}));

// ---- Affiliate Member KYC Review (Step 2 before Partner creation) ----------------------------
router.get('/api/admin/member-kyc', ...guard, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const kycStatus = String(req.query.kycStatus || 'ALL').toUpperCase();
  const search = String(req.query.search || '').trim();

  const rows = await db.query(
    'affiliate',
    `SELECT mm.regno, mm.loginid, mm.username, mm.fname, mm.lname, mm.mobile, mm.emailid,
            mm.address, mm.cityname, mm.statename, mm.pincode, mm.dob,
            mm.panno, mm.kycidtype, mm.kycidnumber, mm.kycstatus, mm.doc,
            k.allstatus, k.idfruntimgno, k.pcidno, k.bankname, k.accountno, k.ifsccode,
            k.accountholdername, k.branchname, k.photoimage, k.fruntimg, k.backimg, k.pancardimg, k.bankimg,
            to_jsonb(k) ->> 'pancardbackimg' AS pancardbackimg, to_jsonb(k) ->> 'bankbackimg' AS bankbackimg,
            to_jsonb(k) ->> 'gstno' AS gstno, to_jsonb(k) ->> 'gstimg' AS gstimg,
            to_jsonb(k) ->> 'gststatus' AS gststatus, to_jsonb(k) ->> 'gstremark' AS gstremark,
            k.photostatus, k.idfruntimgstatus, k.panstatus, k.bankstatus,
            COALESCE(k.idfruntimgremark, k.panremark, k.bankremark, '') AS remark
     FROM dbo.member_master mm
     LEFT JOIN dbo.tbl_member_kyc_details k ON k.regno = mm.regno
     WHERE (
       mm.kycstatus = true
       OR COALESCE(mm.panno, '') <> ''
       OR COALESCE(mm.kycidnumber, '') <> ''
       OR COALESCE(k.allstatus, 0) > 0
       OR COALESCE(k.panstatus, 0) > 0
       OR COALESCE(k.bankstatus, 0) > 0
       OR COALESCE(k.idfruntimgstatus, 0) > 0
       OR COALESCE(k.photostatus, 0) > 0
       OR COALESCE(k.pcidno, '') <> ''
       OR COALESCE(k.accountno, '') <> ''
     )
     ORDER BY mm.regno DESC`
  );

  const allMapped = rows.map((r) => {
    // Approved = member_master.kycstatus (set by approve below and by online-KYC auto-approval); rejected = allstatus 3
    // (set by reject below). Anything else (0 nothing sent, 1 submitted) is waiting for review. allstatus 5 = an approved
    // member sent changed documents (member/kyc-check.js SendToAdmin): waiting for review, the member stays approved.
    const updateSent = r.kycstatus === true && Number(r.allstatus) === 5;
    const status = updateSent ? 'PENDING'
      : r.kycstatus === true ? 'APPROVED' : (Number(r.allstatus) === 3 ? 'REJECTED' : 'PENDING');
    return {
      regno: Number(r.regno),
      loginid: r.loginid || r.username || `CG${r.regno}`,
      fullname: [r.fname, r.lname].filter(Boolean).join(' ').trim() || r.loginid || `CG${r.regno}`,
      mobile: r.mobile || '',
      emailid: r.emailid || '',
      address: r.address || '',
      cityname: r.cityname || '',
      statename: r.statename || '',
      pincode: r.pincode || '',
      dob: r.dob || null,
      panno: r.panno || r.pcidno || '',
      kycidtype: r.kycidtype || '',
      kycidnumber: r.kycidnumber || r.idfruntimgno || '',
      bankname: r.bankname || '',
      accountholdername: r.accountholdername || '',
      accountno: r.accountno || '',
      ifsccode: r.ifsccode || '',
      branchname: r.branchname || '',
      photoimage: r.photoimage || '',
      fruntimg: r.fruntimg || '',
      backimg: r.backimg || '',
      pancardimg: r.pancardimg || '',
      pancardbackimg: r.pancardbackimg || '',
      bankimg: r.bankimg || '',
      bankbackimg: r.bankbackimg || '',
      gstno: r.gstno || '',
      gstimg: r.gstimg || '',
      // GST is optional; when added it is reviewed with the KYC (lib/member/kycGst.js)
      gst_status: !r.gstno ? '' : ({ 1: 'APPROVED', 3: 'REJECTED', 5: 'PENDING' }[Number(r.gststatus)]
        || (Number(r.gststatus) === 2 ? (r.kycstatus === true ? 'APPROVED' : 'PENDING') : 'NOT SENT')),
      kyc_status: status,
      // true when an already approved member sent changes; changed_docs lists them
      kyc_update: updateSent,
      changed_docs: updateSent
        ? [['idfruntimgstatus', 'FSSAI Licence'], ['panstatus', 'PAN Card'], ['bankstatus', 'Bank'], ['gststatus', 'GST']].filter(([c]) => Number(r[c]) === 5).map(([, l]) => l)
        : [],
      remark: r.remark || '',
      created_at: r.doc || null,
    };
  });

  const summary = {
    total: allMapped.length,
    pending: allMapped.filter((m) => m.kyc_status === 'PENDING').length,
    approved: allMapped.filter((m) => m.kyc_status === 'APPROVED').length,
    rejected: allMapped.filter((m) => m.kyc_status === 'REJECTED').length,
  };

  const mapped = allMapped
    .filter((item) => {
      if (['PENDING', 'APPROVED', 'REJECTED'].includes(kycStatus) && item.kyc_status !== kycStatus) return false;
      if (search) {
        const q = search.toLowerCase();
        return [item.loginid, item.fullname, item.mobile, item.emailid, item.panno, item.kycidnumber, item.gstno]
          .some((v) => String(v || '').toLowerCase().includes(q));
      }
      return true;
    });

  const total = mapped.length;
  res.json({
    status: 'true',
    members: mapped.slice(offset, offset + limit),
    summary,
    pagination: buildPagination(page, limit, total),
  });
}));

router.patch('/api/admin/member-kyc/:regno', ...guard, asyncHandler(async (req, res) => {
  const regno = parseInt(req.params.regno, 10);
  if (!Number.isFinite(regno) || regno <= 0) {
    return res.status(400).json({ status: 'false', message: 'Invalid member regno' });
  }
  const action = String(req.body?.action || '').trim().toLowerCase();
  const remark = String(req.body?.remark || '').trim();
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  }

  const approved = action === 'approve';
  await ensureGstColumns(); // the review below writes gststatus / gstremark
  // tbl_member_kyc_details status codes (public.cmz_kyc_word, member dashboard): 0 PENDING, 1 INPROCESS, 2 APPROVED, 3 REJECTED.
  const allst = approved ? 2 : 3;
  const finalRemark = remark || (approved ? 'Approved by Admin' : 'Rejected by Admin');
  const updated = await db.tx('affiliate', async (t) => {
    const member = await t.queryOne(
      'SELECT regno, panno, kycidnumber, dob FROM dbo.member_master WHERE regno = @regno FOR UPDATE',
      { regno }
    );
    if (!member) return false;

    // An approved member's changes (allstatus 5): rejecting them keeps the KYC approved and marks only the changed
    // documents rejected, so the member corrects them and sends them again.
    const update = await t.queryOne(
      `SELECT 1 AS v FROM dbo.tbl_member_kyc_details k JOIN dbo.member_master m ON m.regno = k.regno
        WHERE k.regno = @regno AND k.allstatus = 5 AND m.kycstatus IS TRUE LIMIT 1`,
      { regno }
    );
    if (update && !approved) {
      await t.exec(
        `UPDATE dbo.tbl_member_kyc_details
         SET idfruntimgstatus = CASE WHEN idfruntimgstatus = 5 THEN 3 ELSE idfruntimgstatus END,
             idfruntimgremark = CASE WHEN idfruntimgstatus = 5 THEN @remark ELSE idfruntimgremark END,
             panstatus = CASE WHEN panstatus = 5 THEN 3 ELSE panstatus END,
             panremark = CASE WHEN panstatus = 5 THEN @remark ELSE panremark END,
             bankstatus = CASE WHEN bankstatus = 5 THEN 3 ELSE bankstatus END,
             bankremark = CASE WHEN bankstatus = 5 THEN @remark ELSE bankremark END,
             gststatus = CASE WHEN gststatus = 5 THEN 3 ELSE gststatus END,
             gstremark = CASE WHEN gststatus = 5 THEN @remark ELSE gstremark END,
             allstatus = 2,
             updateddate = NOW()
         WHERE regno = @regno`,
        { remark: finalRemark, regno }
      );
      return 'update-rejected';
    }

    await t.exec('UPDATE dbo.member_master SET kycstatus = @approved WHERE regno = @regno', { approved, regno });
    const existingKyc = await t.queryOne(
      'SELECT mkdid FROM dbo.tbl_member_kyc_details WHERE regno = @regno LIMIT 1 FOR UPDATE',
      { regno }
    );
    if (existingKyc) {
      await t.exec(
        `UPDATE dbo.tbl_member_kyc_details
         SET allstatus = @allst,
             photostatus = @allst,
             idfruntimgstatus = @allst,
             panstatus = @allst,
             bankstatus = @allst,
             gststatus = CASE WHEN TRIM(COALESCE(gstno, '')) = '' THEN 0 ELSE @allst END,
             gstremark = CASE WHEN TRIM(COALESCE(gstno, '')) = '' THEN gstremark ELSE COALESCE(NULLIF(@remark, ''), gstremark) END,
             allapproveddate = CASE WHEN @allst = 2 THEN NOW() ELSE allapproveddate END,
             photoremark = COALESCE(NULLIF(@remark, ''), photoremark),
             idfruntimgremark = COALESCE(NULLIF(@remark, ''), idfruntimgremark),
             panremark = COALESCE(NULLIF(@remark, ''), panremark),
             bankremark = COALESCE(NULLIF(@remark, ''), bankremark),
             updateddate = NOW()
         WHERE regno = @regno`,
        { allst, remark: finalRemark, regno }
      );
    } else {
      await t.query('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: 'member-kyc-mkdid' });
      const nextMkd = await t.scalar('SELECT COALESCE(MAX(mkdid), 0) + 1 FROM dbo.tbl_member_kyc_details');
      await t.exec(
        `INSERT INTO dbo.tbl_member_kyc_details
           (mkdid, regno, idfruntimgno, pcidno, dob, photostatus, idfruntimgstatus, panstatus, bankstatus, allstatus, photoremark, idfruntimgremark, panremark, bankremark, createdate, updateddate)
         VALUES
           (@mkdid, @regno, @idno, @pan, @dob, @allst, @allst, @allst, @allst, @allst, @remark, @remark, @remark, @remark, NOW(), NOW())`,
        {
          mkdid: Number(nextMkd || 1),
          regno,
          idno: member.kycidnumber || '',
          pan: member.panno || '',
          dob: member.dob || null,
          allst,
          remark: finalRemark,
        }
      );
    }
    return true;
  });
  if (!updated) return res.status(404).json({ status: 'false', message: 'Member not found' });
  productNotifications.kycReviewed({ regno, status: updated === 'update-rejected' ? 'changes_rejected' : approved ? 'approved' : 'rejected', remark });
  if (updated === 'update-rejected') {
    return res.json({ status: 'true', kyc_status: 'APPROVED', message: 'The changes were rejected. The member KYC stays approved.' });
  }

  res.json({
    status: 'true',
    kyc_status: approved ? 'APPROVED' : 'REJECTED',
    message: approved ? 'Member KYC approved. Member can now create a Partner login.' : 'Member KYC rejected.',
  });
}));

router.post('/api/admin/members/change-password', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { username, passwordType = 'login', newPassword } = req.body || {};
  const uname = String(username || '').trim();
  const validationErr = firstError([
    checkText(uname, 'Username', { required: true, min: 2, max: 100 }),
    checkPassword(newPassword, { required: true, min: 6, max: 64 }),
  ]);
  if (validationErr) {
    return res.status(400).json({ status: 'false', message: validationErr });
  }

  const loginRow = await db.queryOne(
    DB,
    `SELECT plid, pmid, loginid, emailid, referalcode
     FROM portal_login
     WHERE upper(COALESCE(referalcode, '')) = upper(@u)
        OR lower(COALESCE(loginid, '')) = lower(@u)
        OR lower(COALESCE(emailid, '')) = lower(@u)
        OR ('CMZ-P' || pmid::text) = upper(@u)
        OR pmid::text = @u
     LIMIT 1`,
    { u: uname }
  );
  if (!loginRow) {
    return res.status(404).json({ status: 'false', message: `Member/Shop '${uname}' not found` });
  }

  const enc = Encryptword(String(newPassword)) || String(newPassword);
  await db.exec(DB, 'UPDATE portal_login SET password = @enc WHERE plid = @plid', { enc, plid: loginRow.plid });

  res.json({
    status: 'true',
    message: `${passwordType === 'transaction' ? 'Transaction' : 'Login'} password updated for ${loginRow.referalcode || `CMZ-P${loginRow.pmid}`}`,
  });
}));

router.get('/api/admin/members/downline', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmidParam = String(req.query.pmid || '').trim();
  const pmid = pmidParam && pmidParam !== 'all' ? parseInt(pmidParam, 10) : null;

  const downline = await db.query(
    DB,
    `SELECT pm.pmid,
            pm.companyname AS name,
            COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pm.pmid::text) AS username,
            COALESCE(sub.amount_paid, 0)::numeric(12,2) AS amount,
            COALESCE(sd.state, '') AS statename,
            COALESCE(sd.city, pm.areaname, '') AS cityname,
            pm.mobileno AS mobile_no,
            pm.doc AS joining_date,
            sub.starts_at AS activation_date,
            COALESCE(cp.cp_points, 0)::numeric(12,2) AS c_points,
            COALESCE(parent_pl.referalcode, NULLIF(pl.refral_id, ''), '') AS sponsor_username
     FROM portal_login pl
     JOIN portal_master pm ON pm.pmid = pl.pmid
     LEFT JOIN portal_login parent_pl ON parent_pl.plid = pl.intro_plid
     LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN LATERAL (
       SELECT amount_paid, starts_at
       FROM commerza_partner_subscriptions s
       WHERE s.pmid = pm.pmid AND s.status = 'approved'
       ORDER BY s.id DESC LIMIT 1
     ) sub ON TRUE
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(amount), 0) AS cp_points
       FROM commerza_partner_wallet_tx w
       WHERE w.pmid = pm.pmid AND w.wallet_type = 'income' AND w.tx_type = 'credit' AND w.status != 'rejected'
     ) cp ON TRUE
     WHERE (@pmid::bigint IS NULL AND pl.intro_plid IS NOT NULL)
        OR (@pmid::bigint IS NOT NULL AND parent_pl.pmid = @pmid::bigint)
     ORDER BY pm.pmid DESC`,
    { pmid }
  );

  const totalBv = downline.reduce((sum, r) => sum + Number(r.amount || 0), 0);
  res.json({ status: 'true', downline, totalBv });
}));

router.get('/api/admin/members/generation', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rootPmidParam = String(req.query.pmid || '').trim();
  const rootPmid = rootPmidParam && rootPmidParam !== 'all' ? parseInt(rootPmidParam, 10) : null;

  const generations = await db.query(
    DB,
    `WITH RECURSIVE tree AS (
       SELECT pl.plid, pl.pmid, pl.intro_plid,
              COALESCE(NULLIF(pl.referalcode, ''), 'CMZ-P' || pl.pmid::text) AS username,
              CAST(COALESCE(parent_pl.referalcode, NULLIF(pl.refral_id, ''), '') AS VARCHAR(120)) AS parent_username,
              1 AS level
       FROM portal_login pl
       LEFT JOIN portal_login parent_pl ON parent_pl.plid = pl.intro_plid
       WHERE (@rootPmid::bigint IS NULL AND pl.intro_plid IS NULL)
          OR (@rootPmid::bigint IS NOT NULL AND parent_pl.pmid = @rootPmid::bigint)
       UNION ALL
       SELECT c.plid, c.pmid, c.intro_plid,
              COALESCE(NULLIF(c.referalcode, ''), 'CMZ-P' || c.pmid::text) AS username,
              CAST(t.username AS VARCHAR(120)) AS parent_username,
              t.level + 1 AS level
       FROM portal_login c
       JOIN tree t ON c.intro_plid = t.plid
       WHERE t.level < 10
     )
     SELECT t.pmid AS userid,
            t.username,
            pm.companyname AS name,
            t.parent_username,
            t.level,
            pm.doc AS join_date,
            sub.starts_at AS activation_date,
            COALESCE(sub.package_name, 'Free') AS package_name,
            COALESCE(sub.amount_paid, 0)::numeric(12,2) AS package_amount,
            COALESCE(cp.cp_points, 0)::numeric(12,2) AS cp_points
     FROM tree t
     JOIN portal_master pm ON pm.pmid = t.pmid
     LEFT JOIN LATERAL (
       SELECT package_name, amount_paid, starts_at
       FROM commerza_partner_subscriptions s
       WHERE s.pmid = pm.pmid AND s.status = 'approved'
       ORDER BY s.id DESC LIMIT 1
     ) sub ON TRUE
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(amount), 0) AS cp_points
       FROM commerza_partner_wallet_tx w
       WHERE w.pmid = pm.pmid AND w.wallet_type = 'income' AND w.tx_type = 'credit' AND w.status != 'rejected'
     ) cp ON TRUE
     ORDER BY t.level ASC, t.pmid DESC`,
    { rootPmid }
  );

  res.json({ status: 'true', generations });
}));

router.get('/api/admin/members/binary-tree', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const pmidParam = String(req.query.pmid || '').trim();
  let rootRow = null;
  if (pmidParam && pmidParam !== 'all') {
    rootRow = await db.queryOne(
      DB,
      'SELECT plid, pmid FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1',
      { pmid: parseInt(pmidParam, 10) }
    );
  } else {
    rootRow = await db.queryOne(
      DB,
      'SELECT plid, pmid FROM portal_login ORDER BY plid ASC LIMIT 1'
    );
  }
  if (!rootRow) return res.json({ status: 'true', rootPlid: null, nodes: [], summary: { leftCount: 0, rightCount: 0, leftBv: 0, rightBv: 0 } });

  const nodes = await db.query(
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
            pm.companyname AS shop_name, pm.isverified, COALESCE(pm.active, true) AS active,
            COALESCE(sp.referalcode, '') AS sponsor_username,
            COALESCE(sub.package_name, 'Free') AS package_name,
            COALESCE(sub.amount_paid, 0)::numeric(12,2) AS package_amount
     FROM btree bt
     JOIN portal_master pm ON pm.pmid = bt.pmid
     LEFT JOIN portal_login sp ON sp.plid = bt.intro_plid
     LEFT JOIN LATERAL (
       SELECT package_name, amount_paid
       FROM commerza_partner_subscriptions s
       WHERE s.pmid = pm.pmid AND s.status = 'approved'
       ORDER BY s.id DESC LIMIT 1
     ) sub ON TRUE
     ORDER BY bt.level ASC, bt.side ASC, bt.plid ASC`,
    { rootPlid: rootRow.plid }
  );

  const descendants = nodes.filter((n) => n.level > 0);
  const leftNodes = descendants.filter((n) => String(n.root_leg).toLowerCase() === 'left');
  const rightNodes = descendants.filter((n) => String(n.root_leg).toLowerCase() === 'right');

  res.json({
    status: 'true',
    rootPlid: Number(rootRow.plid),
    rootPmid: Number(rootRow.pmid),
    summary: {
      leftCount: leftNodes.length,
      rightCount: rightNodes.length,
      leftBv: leftNodes.reduce((s, n) => s + Number(n.package_amount || 0), 0),
      rightBv: rightNodes.reduce((s, n) => s + Number(n.package_amount || 0), 0),
    },
    nodes,
  });
}));

// ---- Units & Category Attributes Master ----------------------------------------------------
router.get('/api/admin/units', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const search = String(req.query.search || '').trim();
  const where = search ? 'WHERE (code ILIKE @q OR name ILIKE @q OR symbol ILIKE @q OR unit_group ILIKE @q)' : '';
  const params = search ? { q: `%${search}%`, limit, offset } : { limit, offset };
  const [total, units] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_units ${where}`, params),
    db.query(DB, `SELECT * FROM commerza_units ${where} ORDER BY sort_order ASC, id ASC LIMIT @limit OFFSET @offset`, params),
  ]);
  res.json({ status: 'true', units, pagination: buildPagination(page, limit, total) });
}));

router.post('/api/admin/units', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const {
    code,
    name,
    symbol,
    unit_group = 'count',
    base_unit_code = '',
    conversion_factor = 1,
    sort_order = 0,
  } = req.body || {};
  const cleanCode = String(code || '').trim().toLowerCase();
  if (!cleanCode || !name) {
    return res.status(400).json({ status: 'false', message: 'code and name are required' });
  }
  const unit = await db.queryOne(
    DB,
    `INSERT INTO commerza_units (code, name, symbol, unit_group, base_unit_code, conversion_factor, sort_order)
     VALUES (@code, @name, @symbol, @group, @base, @factor, @order)
     RETURNING *`,
    {
      code: cleanCode,
      name: String(name).trim(),
      symbol: String(symbol || cleanCode).trim(),
      group: String(unit_group || 'count'),
      base: String(base_unit_code || ''),
      factor: Number(conversion_factor || 1),
      order: parseInt(sort_order || 0, 10),
    }
  );
  res.status(201).json({ status: 'true', unit });
}));

router.put('/api/admin/units/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const { name, symbol, unit_group, base_unit_code, conversion_factor, sort_order, is_active } = req.body || {};
  const unit = await db.queryOne(
    DB,
    `UPDATE commerza_units
     SET name = COALESCE(@name, name),
         symbol = COALESCE(@symbol, symbol),
         unit_group = COALESCE(@group, unit_group),
         base_unit_code = COALESCE(@base, base_unit_code),
         conversion_factor = COALESCE(@factor, conversion_factor),
         sort_order = COALESCE(@order, sort_order),
         is_active = COALESCE(@active, is_active)
     WHERE id = @id
     RETURNING *`,
    {
      id,
      name: name ?? null,
      symbol: symbol ?? null,
      group: unit_group ?? null,
      base: base_unit_code ?? null,
      factor: conversion_factor !== undefined ? Number(conversion_factor) : null,
      order: sort_order !== undefined ? parseInt(sort_order, 10) : null,
      active: is_active !== undefined ? Boolean(is_active) : null,
    }
  );
  if (!unit) return res.status(404).json({ status: 'false', message: 'Unit not found' });
  res.json({ status: 'true', unit });
}));

router.patch('/api/admin/units/:id/toggle', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const active = Boolean(req.body?.is_active);
  const updated = await db.exec(DB, 'UPDATE commerza_units SET is_active = @active WHERE id = @id', { id, active });
  if (!updated) return res.status(404).json({ status: 'false', message: 'Unit not found' });
  res.json({ status: 'true', message: 'Unit status updated' });
}));

router.get('/api/admin/categories/:catid/catalog-rules', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.params.catid, 10);
  const [unitLinks, sizeLinks, attributes] = await Promise.all([
    db.query(
      DB,
      `SELECT cu.unit_id, cu.is_default, u.code, u.name, u.symbol
       FROM commerza_category_units cu
       JOIN commerza_units u ON u.id = cu.unit_id
       WHERE cu.catid = @catid
       ORDER BY u.sort_order ASC, u.id ASC`,
      { catid }
    ),
    db.query(
      DB,
      `SELECT cs.size_id, cs.is_default, s.code, s.name, s.size_group
       FROM commerza_category_sizes cs
       JOIN commerza_sizes s ON s.id = cs.size_id
       WHERE cs.catid = @catid
       ORDER BY s.sort_order ASC, s.id ASC`,
      { catid }
    ),
    db.query(
      DB,
      `SELECT * FROM commerza_category_attributes
       WHERE catid = @catid
       ORDER BY sort_order ASC, id ASC`,
      { catid }
    ),
  ]);
  res.json({ status: 'true', catid, unitLinks, sizeLinks, attributes });
}));

// ---- Product Sizes (admin → Raw Products → Product Sizes): the sizes sellers tick in Add Product, by size type.
// A size's type is size_group; older rows use apparel / numeric / general / pack, read through lib/sizeTypes.js.
const cleanSize = (body = {}) => ({
  code: String(body.code ?? '').trim().replace(/\s+/g, ' '),
  name: String(body.name ?? '').trim().replace(/\s+/g, ' '),
  type: String(body.size_type ?? body.size_group ?? '').trim().toLowerCase(),
  sort: body.sort_order === undefined || body.sort_order === '' ? null : Number(body.sort_order),
});
function sizeProblem(v) {
  if (!v.code) return 'Enter the size, e.g. XL, 4-5 Years, 50ml.';
  if (v.code.length > 40) return 'Size can be up to 40 characters.';
  if (v.name.length > 80) return 'Display name can be up to 80 characters.';
  if (!sizeTypes.KEYS.includes(v.type)) return `Choose a size type: ${sizeTypes.TYPES.map((t) => t.label).join(', ')}.`;
  if (v.sort !== null && (!Number.isInteger(v.sort) || v.sort < 0 || v.sort > 100000)) return 'Sort order must be a whole number from 0.';
  return '';
}
const sizeRow = (r) => ({ ...r, size_type: sizeTypes.typeOf(r.size_group) });

router.get('/api/admin/sizes', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 50, 500);
  const search = String(req.query.search || '').trim();
  const type = String(req.query.type || '').trim().toLowerCase();
  const status = String(req.query.status || 'all');
  const conds = [];
  const params = { limit, offset };
  if (search) { conds.push('(code ILIKE @q OR name ILIKE @q)'); params.q = `%${search}%`; }
  if (sizeTypes.KEYS.includes(type)) {
    if (type === 'other') {
      // 'other' also holds any group that is not a known type or alias.
      const known = sizeTypes.KEYS.filter((k) => k !== 'other').flatMap(sizeTypes.groupsOf);
      conds.push(`LOWER(size_group) <> ALL(@known::text[])`); params.known = known;
    } else {
      conds.push('LOWER(size_group) = ANY(@groups::text[])'); params.groups = sizeTypes.groupsOf(type);
    }
  }
  if (status === 'active') conds.push('is_active = true');
  if (status === 'inactive') conds.push('is_active = false');
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const [total, sizes, groupCounts] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_sizes ${where}`, params),
    db.query(DB, `SELECT * FROM commerza_sizes ${where} ORDER BY sort_order ASC, id ASC LIMIT @limit OFFSET @offset`, params),
    db.query(DB, `SELECT LOWER(size_group) AS g, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE is_active)::int AS active FROM commerza_sizes GROUP BY 1`),
  ]);
  const counts = Object.fromEntries(sizeTypes.KEYS.map((k) => [k, { total: 0, active: 0 }]));
  for (const r of groupCounts) {
    const c = counts[sizeTypes.typeOf(r.g)];
    c.total += r.n; c.active += r.active;
  }
  res.json({
    status: 'true',
    types: sizeTypes.TYPES,
    counts,
    standard: sizeTypes.STANDARD,
    sizes: sizes.map(sizeRow),
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/admin/sizes', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const v = cleanSize(req.body);
  const problem = sizeProblem(v);
  if (problem) return res.status(400).json({ status: 'false', message: problem });
  const taken = await db.queryOne(DB, 'SELECT id, code FROM commerza_sizes WHERE LOWER(code) = LOWER(@code)', { code: v.code });
  if (taken) return res.status(409).json({ status: 'false', message: `Size "${taken.code}" already exists. Edit it instead.` });
  // No sort order given: after the last size of its type, so it shows at the end of that tab.
  const sort = v.sort ?? Number(await db.scalar(
    DB, 'SELECT COALESCE(MAX(sort_order), 0) + 1 FROM commerza_sizes WHERE LOWER(size_group) = ANY(@groups::text[])',
    { groups: sizeTypes.groupsOf(v.type) },
  ));
  const size = await db.queryOne(
    DB,
    `INSERT INTO commerza_sizes (code, name, size_group, sort_order, is_active)
     VALUES (@code, @name, @group, @order, @active)
     RETURNING *`,
    { code: v.code, name: v.name || v.code, group: v.type, order: sort, active: req.body?.is_active === undefined ? true : Boolean(req.body.is_active) }
  );
  res.status(201).json({ status: 'true', message: `Size ${size.code} added.`, size: sizeRow(size) });
}));

router.put('/api/admin/sizes/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const current = await db.queryOne(DB, 'SELECT * FROM commerza_sizes WHERE id = @id', { id });
  if (!current) return res.status(404).json({ status: 'false', message: 'Size not found' });
  const v = cleanSize({ ...current, size_type: sizeTypes.typeOf(current.size_group), ...req.body });
  const problem = sizeProblem(v);
  if (problem) return res.status(400).json({ status: 'false', message: problem });
  const taken = await db.queryOne(DB, 'SELECT code FROM commerza_sizes WHERE LOWER(code) = LOWER(@code) AND id <> @id', { code: v.code, id });
  if (taken) return res.status(409).json({ status: 'false', message: `Size "${taken.code}" already exists.` });
  const size = await db.queryOne(
    DB,
    `UPDATE commerza_sizes
        SET code = @code, name = @name, size_group = @group, sort_order = @order,
            is_active = COALESCE(@active, is_active)
      WHERE id = @id
      RETURNING *`,
    {
      id, code: v.code, name: v.name || v.code,
      // Type unchanged: keep the stored group (an old name such as 'apparel' stays as it was).
      group: sizeTypes.typeOf(current.size_group) === v.type ? current.size_group : v.type,
      order: v.sort ?? current.sort_order,
      active: req.body?.is_active === undefined ? null : Boolean(req.body.is_active),
    }
  );
  res.json({ status: 'true', message: `Size ${size.code} saved.`, size: sizeRow(size) });
}));

router.patch('/api/admin/sizes/:id/toggle', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const active = Boolean(req.body?.is_active);
  const updated = await db.exec(DB, 'UPDATE commerza_sizes SET is_active = @active WHERE id = @id', { id, active });
  if (!updated) return res.status(404).json({ status: 'false', message: 'Size not found' });
  res.json({ status: 'true', message: active ? 'Size shown to sellers.' : 'Size hidden from sellers.' });
}));

/** Adds the standard sizes of a type that are missing (existing sizes, hidden ones included, are left as they are). */
router.post('/api/admin/sizes/load-standard', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const type = String(req.body?.type || '').trim().toLowerCase();
  if (!sizeTypes.KEYS.includes(type)) return res.status(400).json({ status: 'false', message: 'Choose a size type.' });
  const list = sizeTypes.STANDARD[type] || [];
  const existing = new Set((await db.query(DB, 'SELECT LOWER(code) AS c FROM commerza_sizes')).map((r) => r.c));
  const missing = list.filter((c) => !existing.has(c.toLowerCase()));
  if (!missing.length) return res.json({ status: 'true', added: 0, message: 'All standard sizes of this type are already there.' });
  let order = Number(await db.scalar(
    DB, 'SELECT COALESCE(MAX(sort_order), 0) FROM commerza_sizes WHERE LOWER(size_group) = ANY(@groups::text[])',
    { groups: sizeTypes.groupsOf(type) },
  ));
  await db.tx(DB, async (t) => {
    for (const code of missing) {
      order += 1;
      await t.query(
        `INSERT INTO commerza_sizes (code, name, size_group, sort_order) VALUES (@code, @code, @group, @order)
         ON CONFLICT (code) DO NOTHING`,
        { code, group: type, order }
      );
    }
  });
  res.json({ status: 'true', added: missing.length, message: `Added ${missing.length} size${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}.` });
}));

router.put('/api/admin/categories/:catid/sizes', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.params.catid, 10);
  const { sizeIds = [], defaultSizeId = null } = req.body || {};
  await db.tx(DB, async (t) => {
    await t.query('DELETE FROM commerza_category_sizes WHERE catid = @catid', { catid });
    for (const sid of sizeIds) {
      const numId = parseInt(sid, 10);
      if (!numId) continue;
      await t.query(
        `INSERT INTO commerza_category_sizes (catid, size_id, is_default)
         VALUES (@catid, @sid, @isDef)
         ON CONFLICT (catid, size_id) DO UPDATE SET is_default = EXCLUDED.is_default`,
        { catid, sid: numId, isDef: Number(defaultSizeId) === numId }
      );
    }
  });
  res.json({ status: 'true', message: 'Category allowed sizes updated' });
}));

router.put('/api/admin/categories/:catid/units', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.params.catid, 10);
  const { unitIds = [], defaultUnitId = null } = req.body || {};

  await db.tx(DB, async (t) => {
    await t.query('DELETE FROM commerza_category_units WHERE catid = @catid', { catid });
    for (const uid of unitIds) {
      const numId = parseInt(uid, 10);
      if (!numId) continue;
      await t.query(
        `INSERT INTO commerza_category_units (catid, unit_id, is_default)
         VALUES (@catid, @uid, @isDef)
         ON CONFLICT (catid, unit_id) DO UPDATE SET is_default = EXCLUDED.is_default`,
        { catid, uid: numId, isDef: Number(defaultUnitId) === numId }
      );
    }
  });
  res.json({ status: 'true', message: 'Category allowed units updated' });
}));

router.post('/api/admin/categories/:catid/attributes', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.params.catid, 10);
  const { attr_name, input_type = 'text', options = [], is_required = false, sort_order = 0 } = req.body || {};
  if (!attr_name || !String(attr_name).trim()) {
    return res.status(400).json({ status: 'false', message: 'attr_name is required' });
  }
  const opts = Array.isArray(options)
    ? options.map((s) => String(s).trim()).filter(Boolean)
    : String(options || '').split(',').map((s) => s.trim()).filter(Boolean);

  const row = await db.queryOne(
    DB,
    `INSERT INTO commerza_category_attributes (catid, attr_name, input_type, options_json, is_required, sort_order)
     VALUES (@catid, @name, @type, @opts::jsonb, @req, @order)
     RETURNING *`,
    {
      catid,
      name: String(attr_name).trim(),
      type: ['text', 'select', 'number', 'boolean'].includes(input_type) ? input_type : 'text',
      opts: JSON.stringify(opts),
      req: Boolean(is_required),
      order: parseInt(sort_order || 0, 10),
    }
  );
  res.status(201).json({ status: 'true', attribute: row });
}));

router.delete('/api/admin/category-attributes/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  await db.exec(DB, 'DELETE FROM commerza_category_attributes WHERE id = @id', { id });
  res.json({ status: 'true', message: 'Attribute template deleted' });
}));

// ---- Admin Franchise Hub & Courier Operations ------------------------------------------------
function genFrCode(prefix) {
  const d = new Date();
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}${y}${m}${day}${rand}`;
}

// ---- Town Franchise packages ---------------------------------------------------------------
router.get('/api/admin/franchise-packages', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const packages = await db.query(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')}
     FROM dbo.commerza_franchise_packages p ORDER BY p.price, p.id`
  );
  res.json({ status: 'true', packages });
}));

router.post('/api/admin/franchise-packages', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const b = req.body || {};
  const code = String(b.code || '').trim().toUpperCase();
  const name = String(b.name || '').trim();
  const description = String(b.description || '').trim();
  const price = Number(b.price);
  const durationDays = Number(b.durationDays ?? 365);
  const bonusDays = Number(b.bonusDays ?? 0);
  const commissionRate = Number(b.commissionRate ?? 10);
  const maxProducts = Number(b.maxProducts);
  const features = Array.isArray(b.features) ? b.features.map((feature) => String(feature).trim()).filter(Boolean) : [];
  const offer = resolveOfferChange(b, price);
  const referral = readPackageCommissions(b);
  const tax = readPackageTax(b);
  const error = firstError([
    tax.error || null,
    checkText(code, 'Package code', { required: true, min: 2, max: 40 }),
    checkText(name, 'Package name', { required: true, min: 2, max: 120 }),
    checkText(description, 'Description', { required: false, max: 500 }),
    checkNumber(price, 'Price', { required: true, min: 0, max: 10000000 }),
    checkNumber(durationDays, 'Duration (days)', { required: true, min: 1, max: 3650 }),
    checkNumber(bonusDays, 'Bonus days', { required: true, min: 0, max: 3650 }),
    Number.isInteger(bonusDays) ? null : 'Bonus days must be a whole number',
    checkNumber(commissionRate, 'Commission rate', { required: true, min: 0, max: 50 }),
    Number.isInteger(maxProducts) && maxProducts >= 1 && maxProducts <= 100000 ? null : 'Maximum products is required (1 to 100000)',
    offer.error || null,
    referral.error || null,
  ]);
  if (error) return res.status(400).json({ status: 'false', message: error });
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_packages
       (code, name, price, duration_days, bonus_days, offer_price, offer_starts_at, offer_ends_at,
        features_json, commission_rate, quick_delivery_included, description, is_active,
        referral_commission_type, referral_commission_value,
        generation_commission_type, generation_commission_value,
        buyer_cashback_type, buyer_cashback_value, hsn_code, gst_rate, max_products)
     VALUES (@code, @name, @price, @days, @bonus, @offerPrice,
       CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() END,
       CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() + (@offerDays || ' days')::interval END,
       @features::jsonb, @commission, @quick, @description, @active, @refType, @refValue,
       @genType, @genValue, @cbType, @cbValue, @hsn, @gst, @maxProducts)
     RETURNING *`,
    {
      hsn: tax.hsnCode, gst: tax.gstRate, maxProducts,
      code, name, price, days: durationDays, bonus: bonusDays, offerPrice: offer.offerPrice, offerDays: offer.offerDays,
      features: JSON.stringify(features), commission: commissionRate,
      quick: Boolean(b.quickDeliveryIncluded), description, active: b.isActive !== false,
      refType: referral.type, refValue: referral.value,
      genType: referral.generationType, genValue: referral.generationValue,
      cbType: referral.cashbackType, cbValue: referral.cashbackValue,
    }
  );
  res.status(201).json({ status: 'true', pkg: row });
}));

router.put('/api/admin/franchise-packages/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const code = b.code === undefined ? null : String(b.code || '').trim().toUpperCase();
  const name = b.name === undefined ? null : String(b.name || '').trim();
  const description = b.description === undefined ? null : String(b.description || '').trim();
  const price = b.price === undefined ? null : Number(b.price);
  const durationDays = b.durationDays === undefined ? null : Number(b.durationDays);
  const bonusDays = b.bonusDays === undefined ? null : Number(b.bonusDays);
  const features = Array.isArray(b.features) ? JSON.stringify(b.features.map((feature) => String(feature).trim()).filter(Boolean)) : null;
  const commissionRate = b.commissionRate === undefined ? null : Number(b.commissionRate);
  const maxProducts = b.maxProducts === undefined ? null : Number(b.maxProducts);
  const current = await db.queryOne(
    DB,
    `SELECT price, offer_price, referral_commission_type, referral_commission_value,
            (offer_price IS NOT NULL AND offer_starts_at <= NOW() AND offer_ends_at > NOW()) AS offer_active
     FROM dbo.commerza_franchise_packages WHERE id = @id`,
    { id }
  );
  if (!current) return res.status(404).json({ status: 'false', message: 'Package not found' });
  const referral = referralCommissionUpdate(current, b);
  if (referral.error) return res.status(400).json({ status: 'false', message: referral.error });
  const regularPrice = price === null ? Number(current.price) : price;
  const offer = resolveOfferChange(b, regularPrice);
  if (offer.error) return res.status(400).json({ status: 'false', message: offer.error });
  const resultingOfferPrice = offer.changed
    ? offer.offerPrice
    : (current.offer_active ? Number(current.offer_price) : null);
  if (resultingOfferPrice !== null && resultingOfferPrice >= regularPrice) {
    return res.status(400).json({ status: 'false', message: 'Update or clear the offer price before lowering the regular package price' });
  }
  const tax = readPackageTax(b, { partial: true });
  const error = firstError([
    tax.error || null,
    code !== null ? checkText(code, 'Package code', { required: true, min: 2, max: 40 }) : null,
    name !== null ? checkText(name, 'Package name', { required: true, min: 2, max: 120 }) : null,
    description !== null ? checkText(description, 'Description', { required: false, max: 500 }) : null,
    price !== null ? checkNumber(price, 'Price', { required: true, min: 0, max: 10000000 }) : null,
    durationDays !== null ? checkNumber(durationDays, 'Duration (days)', { required: true, min: 1, max: 3650 }) : null,
    bonusDays !== null ? checkNumber(bonusDays, 'Bonus days', { required: true, min: 0, max: 3650 }) : null,
    bonusDays !== null && !Number.isInteger(bonusDays) ? 'Bonus days must be a whole number' : null,
    commissionRate !== null ? checkNumber(commissionRate, 'Commission rate', { required: true, min: 0, max: 50 }) : null,
    maxProducts !== null && !(Number.isInteger(maxProducts) && maxProducts >= 1 && maxProducts <= 100000)
      ? 'Maximum products is required (1 to 100000)' : null,
  ]);
  if (error) return res.status(400).json({ status: 'false', message: error });
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_packages
     SET code = COALESCE(@code, code), name = COALESCE(@name, name),
         description = COALESCE(@description, description), price = COALESCE(@price, price),
         duration_days = COALESCE(@days, duration_days),
         bonus_days = COALESCE(@bonus, bonus_days),
         offer_price = CASE WHEN @offerChanged THEN @offerPrice ELSE offer_price END,
         offer_starts_at = CASE WHEN @offerChanged THEN CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() END ELSE offer_starts_at END,
         offer_ends_at = CASE WHEN @offerChanged THEN CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() + (@offerDays || ' days')::interval END ELSE offer_ends_at END,
         features_json = COALESCE(@features::jsonb, features_json),
         commission_rate = COALESCE(@commission, commission_rate),
         quick_delivery_included = COALESCE(@quick, quick_delivery_included),
         max_products = COALESCE(@maxProducts::int, max_products),
         is_active = COALESCE(@active, is_active),
         referral_commission_type = COALESCE(referral_commission_type, @refType),
         referral_commission_value = CASE WHEN referral_commission_type IS NULL THEN @refValue ELSE referral_commission_value END,
         generation_commission_type = CASE WHEN @genChanged THEN @genType ELSE generation_commission_type END,
         generation_commission_value = CASE WHEN @genChanged THEN @genValue ELSE generation_commission_value END,
         buyer_cashback_type = CASE WHEN @cbChanged THEN @cbType ELSE buyer_cashback_type END,
         buyer_cashback_value = CASE WHEN @cbChanged THEN @cbValue ELSE buyer_cashback_value END,
         hsn_code = COALESCE(@hsn, hsn_code),
         gst_rate = COALESCE(@gst::numeric, gst_rate)
     WHERE id = @id RETURNING *`,
    {
      hsn: tax.hsnCode, gst: tax.gstRate,
      id, code, name, description, price, days: durationDays, bonus: bonusDays,
      offerChanged: offer.changed, offerPrice: offer.offerPrice, offerDays: offer.offerDays,
      features, commission: commissionRate, maxProducts,
      quick: b.quickDeliveryIncluded === undefined ? null : Boolean(b.quickDeliveryIncluded),
      active: b.isActive === undefined ? null : Boolean(b.isActive),
      refType: referral.type ?? null, refValue: referral.value ?? null,
      genChanged: referral.generationType !== undefined,
      genType: referral.generationType ?? null, genValue: referral.generationValue ?? null,
      cbChanged: referral.cashbackType !== undefined,
      cbType: referral.cashbackType ?? null, cbValue: referral.cashbackValue ?? null,
    }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Package not found' });
  res.json({ status: 'true', pkg: row });
}));

router.get('/api/admin/franchises', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query(
    DB,
    `SELECT f.id, f.code, f.name, f.tier, f.status, f.parent_franchise_id,
            p.code AS parent_code, p.name AS parent_name,
            f.state_name, f.zone_name, f.district_name,
            f.member_regno, f.requested_pincode, f.package_name, f.package_amount,
            f.payment_status, f.approval_status, f.approved_at, f.starts_at, f.expires_at, f.reject_reason,
            f.owner_name, f.phone, f.email,
            f.counter_address, f.place, f.pincode, f.facility_name,
            f.quick_delivery_enabled, f.commission_rate, f.created_at,
            COALESCE(
              (SELECT array_agg(fp.pincode ORDER BY fp.pincode)
               FROM dbo.commerza_franchise_pincodes fp
               WHERE fp.franchise_id = f.id AND fp.is_active = true),
              ARRAY[]::text[]
            ) AS extra_pincodes,
            (SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments s WHERE s.franchise_id = f.id) AS shipment_count,
            (SELECT COUNT(*)::int FROM dbo.commerza_franchise_pickups pk WHERE pk.franchise_id = f.id AND pk.status = 'REQUESTED') AS pending_pickups
     FROM dbo.commerza_franchises f
     LEFT JOIN dbo.commerza_franchises p ON p.id = f.parent_franchise_id
     ORDER BY CASE f.tier WHEN 'State' THEN 1 WHEN 'Zonal' THEN 2 WHEN 'District' THEN 3 WHEN 'Hub' THEN 4 ELSE 5 END, f.id ASC`
  );
  res.json({ status: 'true', franchises: rows });
}));

const FR_TIERS = ['State', 'Zonal', 'District', 'Hub', 'Town'];
const PIN_TIERS = ['Hub', 'Town'];
const frBad = (res, message) => res.status(400).json({ status: 'false', message });

/**
 * Validates an Admin create (isCreate) or edit body. On edit only the fields sent are checked.
 * Returns { error } or { v } with cleaned values (undefined = not sent).
 */
async function readFranchiseBody(b, { isCreate, id = 0, current = null }) {
  const has = (k) => isCreate || b[k] !== undefined;
  const v = {
    code: has('code') ? fv.str(b.code).toUpperCase() : undefined,
    name: has('name') ? fv.str(b.name) : undefined,
    tier: has('tier') ? (fv.str(b.tier) || 'Town') : undefined,
    status: b.status !== undefined ? fv.str(b.status).toUpperCase() : undefined,
    parentId: b.parent_franchise_id !== undefined ? (b.parent_franchise_id ? Number(b.parent_franchise_id) : null) : undefined,
    stateName: has('state_name') ? (fv.str(b.state_name) || (isCreate ? 'Kerala' : '')) : undefined,
    zoneName: has('zone_name') ? fv.str(b.zone_name) : undefined,
    distName: has('district_name') ? fv.str(b.district_name) : undefined,
    owner: has('owner_name') ? fv.str(b.owner_name) : undefined,
    phone: has('phone') ? fval.cleanMobile(b.phone) : undefined,
    email: has('email') ? fv.str(b.email).toLowerCase() : undefined,
    addr: has('counter_address') ? fv.str(b.counter_address) : undefined,
    place: has('place') ? fv.str(b.place) : undefined,
    pin: has('pincode') ? fv.str(b.pincode) : undefined,
    facility: has('facility_name') ? fv.str(b.facility_name) : undefined,
    quick: typeof b.quick_delivery_enabled === 'boolean' ? b.quick_delivery_enabled : (isCreate ? false : undefined),
    comm: has('commission_rate') ? (b.commission_rate === '' || b.commission_rate === undefined ? 10 : Number(b.commission_rate)) : undefined,
  };
  const tier = v.tier ?? current?.tier ?? 'Town';
  const needsPin = PIN_TIERS.includes(tier);
  const extra = b.extra_pincodes !== undefined ? fval.parsePincodes(b.extra_pincodes) : null;

  const err = fv.firstError([
    v.code !== undefined && !/^[A-Z0-9-]{3,30}$/.test(v.code) ? 'Franchise code must be 3-30 letters, digits or hyphens' : null,
    v.name !== undefined ? fv.checkText(v.name, 'Franchise name', { required: true, min: 3, max: 150 }) : null,
    v.tier !== undefined && !FR_TIERS.includes(v.tier) ? `Tier must be one of: ${FR_TIERS.join(', ')}` : null,
    v.status !== undefined && !['ACTIVE', 'INACTIVE'].includes(v.status) ? 'Status must be ACTIVE or INACTIVE' : null,
    v.parentId !== undefined && v.parentId !== null && !(Number.isInteger(v.parentId) && v.parentId > 0) ? 'Parent franchise is invalid' : null,
    v.parentId !== undefined && v.parentId !== null && v.parentId === id ? 'A franchise cannot be its own parent' : null,
    v.stateName !== undefined ? fv.checkText(v.stateName, 'State', { required: false, max: 100 }) : null,
    v.zoneName !== undefined ? fv.checkText(v.zoneName, 'Zone', { required: false, max: 100 }) : null,
    v.distName !== undefined ? fv.checkText(v.distName, 'District', { required: false, max: 100 }) : null,
    v.owner !== undefined ? fval.checkPersonName(v.owner, 'Owner name', { required: isCreate }) : null,
    v.phone !== undefined ? fval.checkMobile(v.phone, 'Phone', { required: isCreate }) : null,
    v.email !== undefined ? fv.checkEmail(v.email, { required: false, max: 150 }) : null,
    v.addr !== undefined ? fv.checkText(v.addr, 'Counter address', { required: false, max: 300 }) : null,
    v.place !== undefined ? fv.checkText(v.place, 'Place', { required: false, max: 100 }) : null,
    v.pin !== undefined ? fval.checkPin(v.pin, 'Primary pincode', { required: needsPin && isCreate }) : null,
    v.facility !== undefined ? fv.checkText(v.facility, 'Facility name', { required: false, max: 180 }) : null,
    v.comm !== undefined ? fv.checkNumber(v.comm, 'Commission rate', { required: true, min: 0, max: 50 }) : null,
    extra && extra.bad.length ? `Invalid pincode(s): ${extra.bad.slice(0, 5).join(', ')}` : null,
    isCreate ? checkStrongPassword(String(b.password || ''), { required: true }) : null,
  ]);
  if (err) return { error: err };

  if (v.code !== undefined) {
    const dup = await db.queryOne(DB, 'SELECT id FROM dbo.commerza_franchises WHERE UPPER(code) = @code AND id <> @id', { code: v.code, id });
    if (dup) return { error: `Franchise code ${v.code} is already in use` };
  }
  if (v.parentId) {
    const parent = await db.queryOne(DB, 'SELECT id, tier FROM dbo.commerza_franchises WHERE id = @pid', { pid: v.parentId });
    if (!parent) return { error: 'Parent franchise not found' };
    if (FR_TIERS.indexOf(parent.tier) >= FR_TIERS.indexOf(tier)) return { error: `A ${parent.tier} franchise cannot be the parent of a ${tier} franchise` };
  }
  const taken = await fval.identifierTaken({ phone: v.phone, email: v.email, exceptId: id });
  if (taken) return { error: taken };
  const pins = [...new Set([...(v.pin ? [v.pin] : []), ...(extra ? extra.pins : [])])];
  if (needsPin && pins.length) {
    const clash = await fval.pincodeClash(pins, id);
    if (clash) return { error: clash };
  }
  return { v, extraPins: extra ? extra.pins : null };
}

async function savePincodes(id, primary, extraPins) {
  const pins = [...new Set([...(primary ? [primary] : []), ...extraPins])];
  await db.exec(DB, 'DELETE FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @id', { id });
  for (const p of pins) {
    await db.query(DB, 'INSERT INTO dbo.commerza_franchise_pincodes (franchise_id, pincode) VALUES (@id, @pin) ON CONFLICT DO NOTHING', { id, pin: p });
  }
}

router.post('/api/admin/franchises', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const b = req.body || {};
  const r = await readFranchiseBody(b, { isCreate: true });
  if (r.error) return frBad(res, r.error);
  const v = r.v;
  const fr = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchises
      (code, name, tier, status, parent_franchise_id, state_name, zone_name, district_name,
       owner_name, phone, email, counter_address, place, pincode,
       facility_name, quick_delivery_enabled, commission_rate, password_hash)
     VALUES
      (@code, @name, @tier, 'ACTIVE', @parentId, @stateName, @zoneName, @distName,
       @owner, @phone, @email, @addr, @place, @pin,
       @facility, @quick, @comm, @pwHash)
     RETURNING id, code, name, tier, status, parent_franchise_id, state_name, zone_name, district_name, owner_name, phone, email, counter_address, place, pincode, facility_name, quick_delivery_enabled, commission_rate`,
    {
      ...v,
      parentId: v.parentId ?? null,
      facility: v.facility || `${v.name} Delivery Centre`,
      pwHash: hashStaffPassword(String(b.password)),
    }
  );
  if (PIN_TIERS.includes(v.tier)) await savePincodes(fr.id, v.pin, r.extraPins || []);
  res.status(201).json({ status: 'true', message: `Franchise ${fr.code} created`, franchise: fr });
}));

router.put('/api/admin/franchises/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const current = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchises WHERE id = @id', { id });
  if (!current) return res.status(404).json({ status: 'false', message: 'Franchise not found' });
  const b = req.body || {};
  if (b.password !== undefined) return frBad(res, 'Use "Reset password" to change a franchise password');
  const r = await readFranchiseBody(b, { isCreate: false, id, current });
  if (r.error) return frBad(res, r.error);
  const v = r.v;
  if (v.status === 'ACTIVE' && current.approval_status !== 'approved') {
    return frBad(res, `This application is ${current.approval_status}. Approve it instead of activating it.`);
  }
  const nn = (x) => (x === undefined ? null : x);
  await db.exec(
    DB,
    `UPDATE dbo.commerza_franchises
     SET name = COALESCE(@name, name),
         tier = COALESCE(@tier, tier),
         status = COALESCE(@status, status),
         parent_franchise_id = CASE WHEN @hasParent THEN @parentId ELSE parent_franchise_id END,
         state_name = COALESCE(@stateName, state_name),
         zone_name = COALESCE(@zoneName, zone_name),
         district_name = COALESCE(@distName, district_name),
         owner_name = COALESCE(@owner, owner_name),
         phone = COALESCE(@phone, phone),
         email = COALESCE(@email, email),
         counter_address = COALESCE(@addr, counter_address),
         place = COALESCE(@place, place),
         pincode = COALESCE(@pin, pincode),
         facility_name = COALESCE(@facility, facility_name),
         quick_delivery_enabled = COALESCE(@quick, quick_delivery_enabled),
         commission_rate = COALESCE(@comm, commission_rate),
         updated_at = NOW()
     WHERE id = @id`,
    {
      id,
      name: nn(v.name), tier: nn(v.tier), status: nn(v.status),
      hasParent: v.parentId !== undefined, parentId: v.parentId ?? null,
      stateName: nn(v.stateName), zoneName: nn(v.zoneName), distName: nn(v.distName),
      owner: nn(v.owner), phone: nn(v.phone), email: nn(v.email), addr: nn(v.addr), place: nn(v.place),
      pin: nn(v.pin), facility: nn(v.facility), quick: nn(v.quick), comm: nn(v.comm),
    }
  );
  if (r.extraPins) await savePincodes(id, v.pin ?? current.pincode, r.extraPins);
  res.json({ status: 'true', message: 'Franchise updated' });
}));

router.post('/api/admin/franchises/:id/approve', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const fr = await db.queryOne(
    DB,
    `SELECT f.*, purchase.id AS purchase_id,
            COALESCE(purchase.effective_days, p.duration_days + p.bonus_days, 365) AS activation_days,
            COALESCE(purchase.package_id, f.package_id) AS commission_package_id,
            COALESCE(purchase.package_name, f.package_name, p.name) AS commission_package_name,
            COALESCE(purchase.amount, f.package_amount, 0) AS commission_amount_paid,
            COALESCE(purchase.list_price, p.price, purchase.amount, f.package_amount, 0) AS commission_base_amount,
            p.referral_commission_type, p.referral_commission_value
     FROM dbo.commerza_franchises f
     LEFT JOIN LATERAL (
       SELECT id, package_id, package_name, amount, list_price, effective_days
       FROM dbo.commerza_franchise_purchases
       WHERE franchise_id = f.id AND status IN ('applied', 'approved')
       ORDER BY id DESC LIMIT 1
     ) purchase ON TRUE
     LEFT JOIN dbo.commerza_franchise_packages p ON p.id = COALESCE(purchase.package_id, f.package_id)
     WHERE f.id = @id`,
    { id }
  );
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });
  if (fr.approval_status === 'rejected') return frBad(res, 'This application was rejected (and refunded). The member can apply again.');
  if (fr.member_regno && fr.payment_status !== 'paid_wallet') {
    return frBad(res, 'Cannot approve: Member has not purchased a Town Franchise package.');
  }

  const parsed = fval.parsePincodes(req.body?.pincodes || fr.requested_pincode || fr.pincode || '');
  if (parsed.bad.length) return frBad(res, `Invalid pincode(s): ${parsed.bad.slice(0, 5).join(', ')}`);
  const uniquePins = parsed.pins;
  if (uniquePins.length === 0) return frBad(res, 'Provide at least one valid 6-digit pincode to assign to this Town Franchise');
  if (uniquePins.length > 50) return frBad(res, 'At most 50 pincodes can be assigned to one franchise');
  const clash = await fval.pincodeClash(uniquePins, id);
  if (clash) return frBad(res, clash);

  await db.exec(
    DB,
    `UPDATE dbo.commerza_franchises
     SET status = 'ACTIVE', approval_status = 'approved', approved_at = NOW(), starts_at = NOW(),
         expires_at = NOW() + (@days || ' days')::interval, pincode = @primaryPin, updated_at = NOW()
     WHERE id = @id`,
    { id, primaryPin: uniquePins[0], days: Number(fr.activation_days || 365) }
  );
  await db.exec(DB, "UPDATE dbo.commerza_franchise_purchases SET status = 'approved' WHERE franchise_id = @id AND status = 'applied'", { id });
  let commissionStatus = null;
  if (fr.purchase_id) {
    await payReferralCommission({
      source: 'town_franchise',
      purchaseId: Number(fr.purchase_id),
      buyerRegno: Number(fr.member_regno || 0),
      package: {
        id: Number(fr.commission_package_id || 0),
        name: fr.commission_package_name,
        referral_commission_type: fr.referral_commission_type,
        referral_commission_value: fr.referral_commission_value,
      },
      amountPaid: Number(fr.commission_amount_paid || 0),
      commissionBaseAmount: Number(fr.commission_base_amount || 0),
    });
    const commission = await db.queryOne(
      DB,
      'SELECT status FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @purchaseId',
      { source: 'town_franchise', purchaseId: Number(fr.purchase_id) }
    );
    commissionStatus = commission?.status || null;
  }
  await savePincodes(id, uniquePins[0], uniquePins);

  const commissionNeedsAttention = ['failed', 'pending'].includes(String(commissionStatus))
    || (fr.referral_commission_type && Number(fr.referral_commission_value) > 0 && !commissionStatus);
  res.json({
    status: 'true',
    message: `Town Franchise ${fr.code} approved & assigned pincode(s): ${uniquePins.join(', ')}${commissionNeedsAttention ? '. Referral commission needs admin attention' : ''}`,
    commissionStatus,
    pincodes: uniquePins,
  });
}));

/**
 * Rejects a pending application. If the member paid from the E-Wallet, the package amount goes back to the wallet
 * (with a statement row) and the purchase is marked refunded, so the member can buy and apply again.
 */
router.post('/api/admin/franchises/:id/reject', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const reason = fv.str(req.body?.reason);
  const rErr = fv.checkText(reason, 'Reason', { required: true, min: 5, max: 300 });
  if (rErr) return frBad(res, rErr);

  // Claim the row first: only a pending application can be rejected, and only once (no double refund).
  const fr = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchises
     SET status = 'INACTIVE', approval_status = 'rejected', reject_reason = @reason, updated_at = NOW()
     WHERE id = @id AND approval_status = 'pending'
     RETURNING *`,
    { id, reason }
  );
  if (!fr) {
    const cur = await db.queryOne(DB, 'SELECT approval_status FROM dbo.commerza_franchises WHERE id = @id', { id });
    if (!cur) return res.status(404).json({ status: 'false', message: 'Franchise not found' });
    return frBad(res, `Only a pending application can be rejected (this one is ${cur.approval_status}). Use Edit → Inactive to stop an active franchise.`);
  }

  const amount = Number(fr.package_amount || 0);
  if (!fr.member_regno || fr.payment_status !== 'paid_wallet' || !(amount > 0)) {
    return res.json({ status: 'true', message: 'Town Franchise application rejected' });
  }
  const regno = Number(fr.member_regno);
  try {
    const balance = await db.tx('affiliate', async (t) => {
      const row = await t.queryOne(
        `UPDATE member_performance SET available_fund = COALESCE(available_fund, 0) + @amt, used_fund = GREATEST(COALESCE(used_fund, 0) - @amt, 0)
         WHERE regno = @regno RETURNING available_fund`,
        { regno, amt: amount }
      );
      if (!row) throw new Error(`Member ${regno} wallet not found`);
      await t.exec(
        `INSERT INTO tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
         VALUES (@regno, 'Cr', @amt, 0, NOW(), @remark, 1, 1, 1, 1, @bal, 'TOWN FRANCHISE REFUND')`,
        { regno, amt: amount, bal: Number(row.available_fund), remark: `Refund: Town Franchise application ${fr.code} rejected (${reason.slice(0, 150)})` }
      );
      return Number(row.available_fund);
    });
    await db.exec(DB, "UPDATE dbo.commerza_franchises SET payment_status = 'refunded' WHERE id = @id", { id });
    await db.exec(DB, "UPDATE dbo.commerza_franchise_purchases SET status = 'refunded' WHERE franchise_id = @id", { id });
    res.json({ status: 'true', message: `Application ${fr.code} rejected. ₹${amount.toLocaleString('en-IN')} refunded to the member's E-Wallet (balance ₹${balance.toLocaleString('en-IN')}).` });
  } catch (e) {
    // Refund failed: put the application back to pending so Admin can retry, instead of rejecting without a refund.
    await db.exec(DB, "UPDATE dbo.commerza_franchises SET approval_status = 'pending', reject_reason = '', updated_at = NOW() WHERE id = @id", { id });
    console.error('[admin] franchise refund failed', e.message);
    return res.status(500).json({ status: 'false', message: `Refund to the member's wallet failed, so the application is still pending: ${e.message}` });
  }
}));

/** Admin sets a new password (e.g. the franchise forgot it and has no email on file). */
router.post('/api/admin/franchises/:id/password', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const newPassword = String(req.body?.newPassword || '');
  const err = checkStrongPassword(newPassword, { required: true });
  if (err) return frBad(res, err);
  const fr = await db.queryOne(DB, 'UPDATE dbo.commerza_franchises SET password_hash = @h, updated_at = NOW() WHERE id = @id RETURNING code', { id, h: hashStaffPassword(newPassword) });
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });
  res.json({ status: 'true', message: `Password reset for ${fr.code}. Share it with the franchise and ask them to change it from Profile.` });
}));

router.get('/api/admin/franchises/:id/overview', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const fr = await db.queryOne(
    DB,
    `SELECT id, code, name, tier, status, owner_name, phone, email, counter_address, place, pincode,
            facility_name, quick_delivery_enabled, commission_rate
     FROM dbo.commerza_franchises WHERE id = @fid`,
    { fid }
  );
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });

  const pinRows = await db.query(
    DB,
    'SELECT pincode FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @fid AND is_active = true ORDER BY pincode',
    { fid }
  );
  const pincodes = [...new Set([fr.pincode, ...pinRows.map((p) => p.pincode)].map((x) => String(x || '').trim()).filter(Boolean))];

  const [
    shipments,
    pickups,
    bags,
    agents,
    withAgentsCod,
    withYouCod,
    remittedThisMonth,
    earningsThisMonth,
    partners,
  ] = await Promise.all([
    db.query(
      DB,
      `SELECT s.*, a.name AS agent_name
       FROM dbo.commerza_franchise_shipments s
       LEFT JOIN dbo.commerza_franchise_agents a ON a.id = s.agent_id
       WHERE s.franchise_id = @fid
       ORDER BY s.created_at DESC LIMIT 150`,
      { fid }
    ),
    db.query(
      DB,
      `SELECT p.*, a.name AS agent_name, s.awb
       FROM dbo.commerza_franchise_pickups p
       LEFT JOIN dbo.commerza_franchise_agents a ON a.id = p.agent_id
       LEFT JOIN dbo.commerza_franchise_shipments s ON s.id = p.shipment_id
       WHERE p.franchise_id = @fid
       ORDER BY p.created_at DESC LIMIT 150`,
      { fid }
    ),
    db.query(
      DB,
      `SELECT b.*, (SELECT COUNT(*)::int FROM dbo.commerza_franchise_bag_items bi WHERE bi.bag_id = b.id) AS item_count
       FROM dbo.commerza_franchise_bags b
       WHERE b.franchise_id = @fid
       ORDER BY b.created_at DESC LIMIT 100`,
      { fid }
    ),
    db.query(DB, 'SELECT * FROM dbo.commerza_franchise_agents WHERE franchise_id = @fid ORDER BY name ASC', { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(cod_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status = 'with_agent'", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(cod_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status = 'with_franchise'", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_cod_remittances WHERE franchise_id = @fid AND date_trunc('month', remitted_at) = date_trunc('month', NOW())", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(commission_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'delivered' AND date_trunc('month', updated_at) = date_trunc('month', NOW())", { fid }),
    pincodes.length > 0
      ? db.query(
        DB,
        `SELECT pm.pmid, pm.companyname,
                  COALESCE(NULLIF(pm.seller_name, ''), '') AS contactperson,
                  COALESCE(NULLIF(pm.mobileno, ''), pm.seller_contactno, '') AS mobileno,
                  pm.address, pm.pincode, COALESCE(sd.city, pm.city, '') AS city,
                  COALESCE(pm.active, true) AS active,
                  (SELECT COUNT(*)::int FROM dbo.ims_masterproduct mp WHERE mp.companyid = pm.pmid) AS product_count,
                  (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.pmid = pm.pmid) AS order_count
           FROM dbo.portal_master pm
           LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
           WHERE TRIM(COALESCE(pm.pincode, '')) = ANY(@pincodes::text[])
           ORDER BY pm.companyname ASC`,
        { pincodes }
      )
      : Promise.resolve([]),
  ]);

  const kpis = {
    pendingPickups: pickups.filter((p) => p.status === 'REQUESTED').length,
    inHand: shipments.filter((s) => ['picked_up', 'in_hub'].includes(s.status)).length,
    outForDelivery: shipments.filter((s) => s.status === 'out_for_delivery').length,
    deliveredToday: shipments.filter((s) => s.status === 'delivered' && String(s.updated_at || '').slice(0, 10) === new Date().toISOString().slice(0, 10)).length,
    ndr: shipments.filter((s) => s.status === 'ndr').length,
    openBags: bags.filter((b) => b.status === 'OPEN').length,
    activeAgents: agents.filter((a) => a.is_active).length,
    bookedThisMonth: shipments.length,
  };

  res.json({
    status: 'true',
    franchise: fr,
    pincodes,
    kpis,
    codPosition: {
      withAgents: Number(withAgentsCod || 0),
      withYou: Number(withYouCod || 0),
      remittedThisMonth: Number(remittedThisMonth || 0),
    },
    earningsThisMonth: Number(earningsThisMonth || 0),
    shipments,
    pickups,
    bags,
    agents,
    partners,
  });
}));

router.post('/api/admin/franchises/:id/bookings', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const fr = await db.queryOne(DB, 'SELECT pincode, commission_rate FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });

  const actualKg = Math.max(0.1, Number(b.actualWeightKg || 0.5));
  const len = Number(b.lengthCm || 0);
  const br = Number(b.breadthCm || 0);
  const ht = Number(b.heightCm || 0);
  const volKg = len > 0 && br > 0 && ht > 0 ? Number(((len * br * ht) / 5000).toFixed(3)) : 0;
  const chargeableKg = Math.max(actualKg, volKg);
  const paymentMode = String(b.paymentMode || 'prepaid').toLowerCase() === 'cod' ? 'cod' : 'prepaid';
  const codAmount = paymentMode === 'cod' ? Math.max(0, Number(b.codAmount || b.declaredValue || 0)) : 0;
  const freightAmount = Number((Math.max(50, chargeableKg * 60) + (paymentMode === 'cod' ? 25 : 0)).toFixed(2));
  const commissionAmount = Number(((freightAmount * Number(fr.commission_rate || 10)) / 100).toFixed(2));
  const awb = genFrCode('CG');
  const edd = new Date();
  edd.setDate(edd.getDate() + 3);

  const shipment = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_shipments
      (awb, franchise_id, booking_source, payment_mode, sender_json, receiver_json, origin_pincode, dest_pincode,
       pieces, actual_weight_kg, volumetric_weight_kg, chargeable_weight_kg, declared_value, contents,
       is_fragile, freight_amount, cod_amount, status, edd, commission_amount)
     VALUES
      (@awb, @fid, @src, @mode, @sender::jsonb, @receiver::jsonb, @orig, @dest,
       @pieces, @act, @vol, @chg, @decl, @contents, @fragile, @freight, @cod, 'booked', @edd, @comm)
     RETURNING *`,
    {
      awb, fid, src: String(b.bookingSource || 'walk_in'), mode: paymentMode,
      sender: JSON.stringify(b.sender || {}), receiver: JSON.stringify(b.receiver || {}),
      orig: String(b.sender?.pincode || fr.pincode || ''), dest: String(b.receiver?.pincode || ''),
      pieces: Math.max(1, parseInt(b.pieces || 1, 10) || 1),
      act: actualKg, vol: volKg, chg: chargeableKg, decl: Number(b.declaredValue || 0),
      contents: String(b.contents || ''), fragile: Boolean(b.isFragile),
      freight: freightAmount, cod: codAmount, edd: edd.toISOString().slice(0, 10), comm: commissionAmount,
    }
  );
  res.json({ status: 'true', shipment, message: `Booking created (${awb})` });
}));

router.post('/api/admin/franchises/:id/shipments/:sid/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const sid = parseInt(req.params.sid, 10) || 0;
  const { status, agentId } = req.body || {};
  const nextStatus = String(status || '').toLowerCase();
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_shipments
     SET status = @status::text,
         agent_id = COALESCE(@agentId, agent_id),
         cod_status = CASE WHEN payment_mode = 'cod' AND @status::text = 'delivered' THEN 'with_agent' ELSE cod_status END,
         updated_at = NOW()
     WHERE id = @sid AND franchise_id = @fid RETURNING *`,
    { sid, fid, status: nextStatus, agentId: agentId ? parseInt(agentId, 10) : null }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Shipment not found' });
  res.json({ status: 'true', shipment: updated });
}));

router.post('/api/admin/franchises/:id/pickups', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_pickups
      (pickup_code, franchise_id, seller_name, contact_phone, address, pincode, slot, expected_pieces)
     VALUES (@code, @fid, @seller, @phone, @addr, @pin, @slot, @pieces) RETURNING *`,
    {
      code: genFrCode('PK'), fid,
      seller: String(b.seller_name || '').trim(), phone: String(b.contact_phone || '').trim(),
      addr: String(b.address || '').trim(), pin: String(b.pincode || '').trim(),
      slot: String(b.slot || 'Any time'), pieces: Math.max(1, parseInt(b.expected_pieces || 1, 10) || 1),
    }
  );
  res.json({ status: 'true', pickup: row });
}));

router.post('/api/admin/franchises/:id/pickups/:pid/action', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const pid = parseInt(req.params.pid, 10) || 0;
  const { agentId, status, collectedPieces } = req.body || {};
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_pickups
     SET agent_id = COALESCE(@agentId, agent_id),
         status = COALESCE(@status, status),
         collected_pieces = COALESCE(@collected, collected_pieces),
         updated_at = NOW()
     WHERE id = @pid AND franchise_id = @fid RETURNING *`,
    {
      pid, fid,
      agentId: agentId ? parseInt(agentId, 10) : null,
      status: status ? String(status).toUpperCase() : null,
      collected: collectedPieces !== undefined ? parseInt(collectedPieces, 10) : null,
    }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Pickup not found' });
  if (updated.status === 'COMPLETED' && updated.shipment_id) {
    await db.exec(
      DB,
      `UPDATE dbo.commerza_franchise_shipments
       SET status = CASE WHEN status = 'booked' THEN 'picked_up' ELSE status END,
           agent_id = COALESCE(@agentId, agent_id),
           updated_at = NOW()
       WHERE id = @sid AND franchise_id = @fid`,
      { sid: updated.shipment_id, fid, agentId: updated.agent_id || null }
    );
  }
  res.json({ status: 'true', pickup: updated });
}));

router.post('/api/admin/franchises/:id/bags', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const bag = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_bags (bag_code, franchise_id, direction, from_hub, to_hub, vehicle_no, status)
     VALUES (@code, @fid, @dir, @fromHub, @toHub, @veh, 'OPEN') RETURNING *`,
    {
      code: genFrCode('BAG'), fid, dir: String(b.direction || 'outbound'),
      fromHub: String(b.from_hub || ''), toHub: String(b.to_hub || ''), veh: String(b.vehicle_no || ''),
    }
  );
  res.json({ status: 'true', bag });
}));

router.post('/api/admin/franchises/:id/bags/:bid/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const bid = parseInt(req.params.bid, 10) || 0;
  const { status } = req.body || {};
  const updated = await db.queryOne(
    DB,
    'UPDATE dbo.commerza_franchise_bags SET status = @status, updated_at = NOW() WHERE id = @bid AND franchise_id = @fid RETURNING *',
    { bid, fid, status: String(status || 'OPEN').toUpperCase() }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  res.json({ status: 'true', bag: updated });
}));

router.post('/api/admin/franchises/:id/agents', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const { name, phone = '', vehicle_no = '' } = req.body || {};
  if (!String(name || '').trim()) return res.status(400).json({ status: 'false', message: 'Agent name is required' });
  const agent = await db.queryOne(
    DB,
    'INSERT INTO dbo.commerza_franchise_agents (franchise_id, name, phone, vehicle_no) VALUES (@fid, @name, @phone, @veh) RETURNING *',
    { fid, name: String(name).trim(), phone: String(phone).trim(), veh: String(vehicle_no).trim() }
  );
  res.json({ status: 'true', agent });
}));

router.post('/api/admin/franchises/:id/cod/remit', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = parseInt(req.params.id, 10) || 0;
  const amount = Number(req.body?.amount || 0);
  if (!(amount > 0)) return res.status(400).json({ status: 'false', message: 'Amount must be > 0' });
  const row = await db.queryOne(
    DB,
    'INSERT INTO dbo.commerza_franchise_cod_remittances (franchise_id, amount, reference_no, notes) VALUES (@fid, @amt, @ref, @notes) RETURNING *',
    { fid, amt: amount, ref: String(req.body?.reference_no || ''), notes: String(req.body?.notes || '') }
  );
  res.json({ status: 'true', remittance: row });
}));

// ---- Website Manager: All Customer Orders & Logged-In Customers ----------------------------
router.get('/api/admin/website/orders', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const q = String(req.query.q || '').trim();
  const franchiseOnly = String(req.query.franchiseOnly || 'false') === 'true';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const offset = (page - 1) * limit;

  // Shared order filters (status, payment, delivery, source, shop, state, invoice, dates, amount, sort); the search
  // here also matches the franchise AWB.
  const f = orderListFilters({ ...req.query, q: '', search: '' });
  const conds = ['1=1', ...f.conds];
  const params = { ...f.params, limit, offset };
  if (q) {
    conds.push(`(
      concat_ws(' ', o.order_number, o.invoice_number, o.customer_name, o.customer_phone, o.customer_email,
        o.delivery_pincode, o.delivery_state, pm.companyname) ILIKE @q
      OR COALESCE(fs.awb, '') ILIKE @q
    )`);
    params.q = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  }
  if (franchiseOnly) {
    conds.push('(fs.id IS NOT NULL OR r.franchise_id IS NOT NULL OR r.routing_status = \'franchise_escalated\')');
  }

  const fromSql = `
    FROM dbo.commerza_orders o
    LEFT JOIN dbo.portal_master pm ON pm.pmid = o.pmid
    LEFT JOIN dbo.commerza_franchise_shipments fs ON fs.order_id = o.id
    LEFT JOIN dbo.commerza_franchises f ON f.id = fs.franchise_id
    LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
    LEFT JOIN dbo.commerza_franchises routed_franchise ON routed_franchise.id = r.franchise_id
    WHERE ${conds.join(' AND ')}
  `;

  const [total, orders] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int ${fromSql}`, params),
    db.query(
      DB,
      `SELECT o.id, o.order_number, o.pmid, o.customer_name, o.customer_phone, o.customer_email,
              o.delivery_address, o.delivery_pincode, o.delivery_method, o.delivery_fee,
              o.delivery_distance_km, o.delivery_breakdown_json, o.warehouse_snapshot_json,
              o.subtotal, o.total_amount, o.payment_status, o.fulfillment_status,
              o.items_json, o.created_at, r.routing_mode, r.routing_status, r.routed_at,
              r.reviewed_at, r.review_note, r.sla_due_at,
              COALESCE(pm.companyname, 'ZzOON Store') AS shop_name,
              COALESCE(pm.pincode, '') AS shop_pincode,
              fs.awb AS franchise_awb,
              fs.status AS franchise_shipment_status,
              COALESCE(f.code, routed_franchise.code, '') AS franchise_code,
              COALESCE(f.name, routed_franchise.name, '') AS franchise_name
       ${fromSql}
       ORDER BY ${f.orderBy}, o.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);

  res.json({
    status: 'true',
    orders,
    pagination: { page, limit, total: total || 0, totalPages: Math.max(1, Math.ceil((total || 0) / limit)) },
  });
}));

router.get('/api/admin/order-routing/exceptions', ...guard, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const orders = await db.query(
    DB,
    `SELECT o.id, o.order_number, o.pmid, o.customer_name, o.customer_phone, o.delivery_pincode,
            o.delivery_method, o.delivery_fee, o.total_amount, o.payment_status, o.fulfillment_status,
            o.warehouse_snapshot_json, r.routing_mode, r.franchise_id, r.routing_status, r.routed_at,
            r.review_note, r.sla_due_at, r.escalated_at, f.name AS franchise_name, f.code AS franchise_code,
            pm.companyname AS shop_name
     FROM dbo.commerza_order_routing r
     JOIN dbo.commerza_orders o ON o.id = r.order_id
     LEFT JOIN dbo.commerza_franchises f ON f.id = r.franchise_id
     LEFT JOIN dbo.portal_master pm ON pm.pmid = o.pmid
     WHERE r.routing_status IN ('franchise_rejected', 'franchise_escalated', 'expired')
        OR (r.routing_status = 'awaiting_franchise_approval' AND r.sla_due_at <= NOW())
     ORDER BY r.sla_due_at ASC NULLS FIRST, o.created_at ASC`
  );
  res.json({ status: 'true', orders });
}));

router.post('/api/admin/order-routing/:id/resolve', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const action = String(req.body?.action || '').trim().toLowerCase();
  const reason = String(req.body?.reason || '').trim();
  const franchiseId = Number(req.body?.franchiseId || 0);
  if (!['direct_to_shop', 'assign_franchise'].includes(action)) {
    return res.status(400).json({ status: 'false', message: 'action must be direct_to_shop or assign_franchise' });
  }
  if (!reason) return res.status(400).json({ status: 'false', message: 'A resolution reason is required' });
  if (reason.length > 1000) return res.status(400).json({ status: 'false', message: 'Resolution reason cannot exceed 1000 characters' });

  const adminId = Number(req.user?.adminId || req.user?.id || 0) || null;
  const result = await db.tx(DB, async (t) => {
    const row = await t.queryOne(
      `SELECT r.*, o.pmid, o.delivery_method, o.warehouse_snapshot_json, o.order_number
       FROM dbo.commerza_order_routing r
       JOIN dbo.commerza_orders o ON o.id = r.order_id
       WHERE r.order_id = @id FOR UPDATE`,
      { id }
    );
    if (!row) return { error: 'NOT_FOUND' };
    const isOverdue = row.routing_status === 'awaiting_franchise_approval'
      && row.sla_due_at && new Date(row.sla_due_at).getTime() <= Date.now();
    if (!['franchise_rejected', 'franchise_escalated', 'expired'].includes(row.routing_status) && !isOverdue) {
      return { error: 'CONFLICT', status: row.routing_status };
    }

    let targetFranchise = null;
    let nextStatus = 'sent_to_shop';
    let routingMode = 'direct_to_shop';
    if (action === 'assign_franchise') {
      if (!Number.isInteger(franchiseId) || franchiseId <= 0) return { error: 'INVALID_FRANCHISE' };
      const warehousePin = String(row.warehouse_snapshot_json?.pincode || '').trim();
      targetFranchise = await t.queryOne(
        `SELECT f.id, f.name, f.code
         FROM dbo.commerza_franchises f
         LEFT JOIN dbo.commerza_franchise_pincodes fp
           ON fp.franchise_id = f.id AND fp.is_active = TRUE AND fp.pincode = @pin
         WHERE f.id = @franchiseId AND UPPER(f.status) = 'ACTIVE'
           AND LOWER(COALESCE(f.approval_status, 'approved')) = 'approved'
           AND (f.expires_at IS NULL OR f.expires_at > NOW())
           AND (f.pincode = @pin OR fp.pincode = @pin)
         LIMIT 1`,
        { franchiseId, pin: warehousePin }
      );
      if (!targetFranchise) return { error: 'INVALID_FRANCHISE' };
      nextStatus = 'awaiting_franchise_approval';
      routingMode = 'town_franchise';
    }
    const quick = String(row.delivery_method || '').toLowerCase() === 'local';
    const slaMinutes = action === 'assign_franchise' ? (quick ? 5 : 15) : (quick ? 5 : 10);
    const updated = await t.queryOne(
      `UPDATE dbo.commerza_order_routing
       SET routing_mode = @mode, franchise_id = @franchiseId, routing_status = @status,
           sent_to_shop_at = CASE WHEN @status = 'sent_to_shop' THEN NOW() ELSE NULL END,
           sla_due_at = NOW() + (@minutes::int * INTERVAL '1 minute'),
           escalated_at = NULL, updated_at = NOW()
       WHERE order_id = @id RETURNING *`,
      {
        id,
        mode: routingMode,
        franchiseId: targetFranchise?.id || null,
        status: nextStatus,
        minutes: slaMinutes,
      }
    );
    await t.exec(
      `INSERT INTO dbo.commerza_order_routing_events
         (order_id, actor_type, actor_id, action, from_status, to_status, reason, metadata)
       VALUES (@id, 'admin', @adminId, 'resolved', @fromStatus, @toStatus, @reason, @metadata::jsonb)`,
      {
        id,
        adminId,
        fromStatus: row.routing_status,
        toStatus: nextStatus,
        reason,
        metadata: JSON.stringify({ routingMode, franchiseId: targetFranchise?.id || null }),
      }
    );
    return { route: updated, orderId: id, pmid: Number(row.pmid), orderNumber: row.order_number };
  });
  if (result.error === 'NOT_FOUND') return res.status(404).json({ status: 'false', message: 'Routing record not found' });
  if (result.error === 'CONFLICT') return res.status(409).json({ status: 'false', message: `Order routing is ${result.status}` });
  if (result.error === 'INVALID_FRANCHISE') {
    return res.status(400).json({ status: 'false', message: 'Select an active approved franchise covering the order warehouse pincode' });
  }
  if (action === 'direct_to_shop') {
    const order = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_orders WHERE id = @id', { id });
    if (order) {
      emitShopOrderEvent(result.pmid, 'new_order', {
        id: order.id,
        orderNumber: order.order_number,
        customerName: order.customer_name,
        totalAmount: Number(order.total_amount || 0),
        deliveryMethod: order.delivery_method,
        createdAt: order.created_at,
      });
      orderEmails.notifyOrderPlaced([order], { paymentMethod: order.payment_status });
    }
  }
  res.json({ status: 'true', message: 'Order routing resolved', routing: result.route });
}));

router.get('/api/admin/website/customers', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const q = String(req.query.q || '').trim();
  const onlineOnly = String(req.query.onlineOnly || 'false') === 'true';
  const cityPin = String(req.query.cityPin || '').trim();
  const hasOrders = String(req.query.hasOrders || 'all').trim().toLowerCase();
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const offset = (page - 1) * limit;

  const conds = ['1=1'];
  const params = { limit, offset };
  if (q) {
    conds.push(`(
      COALESCE(c.fname, '') ILIKE @q
      OR COALESCE(c.lname, '') ILIKE @q
      OR COALESCE(c.phone, '') ILIKE @q
      OR COALESCE(c.emailid, '') ILIKE @q
      OR COALESCE(c.username, '') ILIKE @q
    )`);
    params.q = `%${q}%`;
  }
  if (onlineOnly) {
    conds.push('COALESCE(lh.active_sessions, 0) > 0');
  }
  if (cityPin) {
    conds.push('(COALESCE(addr.default_pincode, \'\') ILIKE @cityPin OR COALESCE(addr.default_city, \'\') ILIKE @cityPin)');
    params.cityPin = `%${cityPin}%`;
  }
  if (hasOrders === 'with_orders') {
    conds.push('COALESCE(ord.order_count, 0) > 0');
  } else if (hasOrders === 'no_orders') {
    conds.push('COALESCE(ord.order_count, 0) = 0');
  }
  if (from) {
    conds.push('c.doc::date >= @from::date');
    params.from = from;
  }
  if (to) {
    conds.push('c.doc::date <= @to::date');
    params.to = to;
  }

  const fromSql = `
    FROM dbo.tbl_customerlogin c
    LEFT JOIN LATERAL (
      SELECT MAX(h.date) AS last_login_at,
             MAX(h.ipaddress) AS last_ip,
             COUNT(*) FILTER (WHERE h.status = 1)::int AS active_sessions,
             COUNT(*)::int AS total_logins
      FROM dbo.tbl_customerloginhistory h
      WHERE h.plid = c.clid
    ) lh ON true
    LEFT JOIN LATERAL (
      SELECT a.pincode AS default_pincode, COALESCE(NULLIF(a.cityname, ''), a.districtname, '') AS default_city
      FROM dbo.ims_customeraddress a
      WHERE a.tousertype = 'Customer' AND a.touserid = c.clid
      ORDER BY a.isdefault DESC, a.id ASC
      LIMIT 1
    ) addr ON true
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS order_count,
             COALESCE(SUM(o.total_amount), 0)::numeric(12,2) AS total_spent
      FROM dbo.commerza_orders o
      WHERE (COALESCE(c.phone, '') <> '' AND RIGHT(REGEXP_REPLACE(o.customer_phone, '\\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(c.phone, '\\D', '', 'g'), 10))
         OR (COALESCE(c.emailid, '') <> '' AND LOWER(o.customer_email) = LOWER(c.emailid))
    ) ord ON true
    WHERE ${conds.join(' AND ')}
  `;

  const [total, customers] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int ${fromSql}`, params),
    db.query(
      DB,
      `SELECT c.clid, c.username, c.fname, c.lname, c.phone, c.emailid, c.referalcode,
              c.doc AS registered_at, c.lastlogin, c.active,
              lh.last_login_at, lh.last_ip,
              COALESCE(lh.active_sessions, 0) AS active_sessions,
              COALESCE(lh.total_logins, 0) AS total_logins,
              COALESCE(addr.default_pincode, '') AS default_pincode,
              COALESCE(addr.default_city, '') AS default_city,
              COALESCE(ord.order_count, 0) AS order_count,
              COALESCE(ord.total_spent, 0) AS total_spent
       ${fromSql}
       ORDER BY COALESCE(lh.last_login_at, c.lastlogin::timestamp, c.doc::timestamp) DESC NULLS LAST, c.clid DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);

  res.json({
    status: 'true',
    customers,
    pagination: { page, limit, total: total || 0, totalPages: Math.max(1, Math.ceil((total || 0) / limit)) },
  });
}));

router.get('/api/admin/website/offers', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const q = String(req.query.q || '').trim();
  const category = String(req.query.category || 'all').trim();
  const offerStatus = String(req.query.offerStatus || 'all').trim().toLowerCase();

  const conds = [
    // An offer: set from Offer Products / Add Product (offer_type), or an older offer price below the selling price.
    '(sp.offer_type IS NOT NULL OR (sp.dap > 0 AND sp.dap < COALESCE(NULLIF(sp.actualprice, 0), sp.sellmrp, 0)))',
    'COALESCE(sp.isverified, 0) <> 3', // deleted by the seller
  ];
  const params = {};
  if (q) {
    conds.push(`(mp.producttitle ILIKE @q OR COALESCE(pm.companyname, '') ILIKE @q OR COALESCE(pc.catname, '') ILIKE @q)`);
    params.q = `%${q}%`;
  }
  if (category && category !== 'all') {
    conds.push('COALESCE(pc.catname, \'\') = @category');
    params.category = category;
  }

  const rows = await db.query(
    DB,
    `SELECT sp.sprid, sp.mprid, mp.producttitle, pc.catname, pm.companyname AS shop_name,
            sp.color, sp.size, sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage,
            sp.offer_start_at, sp.offer_end_at, sp.stocknet, sp.offer_type, sp.offer_value,
            to_char(sp.offer_daily_start, 'HH24:MI') AS offer_daily_start,
            to_char(sp.offer_daily_end, 'HH24:MI') AS offer_daily_end
     FROM dbo.ims_subproduct sp
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN dbo.product_category pc ON pc.catid = mp.catid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     WHERE ${conds.join(' AND ')}
     ORDER BY sp.sprid DESC
     LIMIT 300`,
    params
  );

  const nowMs = Date.now();
  const mapped = rows
    .map((r) => {
      // mrp = the normal selling price the offer is taken from.
      const mrp = Number(r.actualprice || r.sellmrp || 0);
      const offerPrice = Number(r.dap || r.actualprice || r.sellmrp || 0);
      const discountPercent = mrp > offerPrice ? Math.round(((mrp - offerPrice) / mrp) * 100) : 0;
      // active (offer price now) | paused (outside today's time window) | scheduled | expired
      const state = productOffers.offerState(r, nowMs);
      return {
        ...r, mrp, offerPrice, discountPercent,
        offerStatus: state === 'live' || state === 'none' ? 'active' : state,
        dailyStart: r.offer_daily_start || null,
        dailyEnd: r.offer_daily_end || null,
        dailyWindow: r.offer_daily_start ? `${productOffers.timeLabel(r.offer_daily_start)} – ${productOffers.timeLabel(r.offer_daily_end)}` : '',
      };
    })
    .filter((r) => offerStatus === 'all' || r.offerStatus === offerStatus);

  const categories = [...new Set(rows.map((r) => r.catname).filter(Boolean))].sort();
  res.json({ status: 'true', offers: mapped, categories });
}));

/** Admin ends an offer now: the variant goes back to its normal selling price. */
router.delete('/api/admin/website/offers/:sprid', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const sprid = parseInt(req.params.sprid, 10) || 0;
  const n = await db.exec(DB, `UPDATE dbo.ims_subproduct sp SET ${productOffers.RESET_SET}, modifydate = NOW() WHERE sp.sprid = @sprid`, { sprid });
  if (!n) return res.status(404).json({ status: 'false', message: 'Product variant not found' });
  res.json({ status: 'true', message: 'Offer ended. The product is back to its normal selling price.' });
}));

router.get('/api/admin/website/stores', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || 'all').trim().toLowerCase();
  const deliveryType = String(req.query.deliveryType || 'all').trim().toLowerCase();

  const conds = ['1=1'];
  const params = {};
  if (q) {
    conds.push(`(pm.companyname ILIKE @q OR COALESCE(pm.pincode, '') ILIKE @q OR COALESCE(sd.city, pm.city, '') ILIKE @q)`);
    params.q = `%${q}%`;
  }
  if (status === 'active') conds.push('COALESCE(pm.active, true) = true');
  else if (status === 'inactive') conds.push('COALESCE(pm.active, true) = false');
  if (deliveryType === 'local') conds.push('COALESCE(ds.local_delivery_enabled, true) = true');
  else if (deliveryType === 'shiprocket') conds.push('COALESCE(ds.shiprocket_enabled, false) = true');

  const stores = await db.query(
    DB,
    `SELECT pm.pmid, pm.companyname, ${shopLogoSql('pm.pmid')} AS shop_logo, pm.pincode, pm.address,
            COALESCE(NULLIF(pm.mobileno, ''), pm.seller_contactno, '') AS phone,
            COALESCE(sd.city, pm.city, '') AS city,
            COALESCE(pm.active, true) AS active,
            COALESCE(ds.local_delivery_enabled, true) AS local_delivery_enabled,
            COALESCE(ds.shiprocket_enabled, false) AS shiprocket_enabled,
            COALESCE(ds.local_fee, 30) AS local_fee,
            COALESCE(ds.local_radius_km, 10) AS local_radius_km,
            (SELECT COUNT(*)::int FROM dbo.ims_masterproduct mp WHERE mp.companyid = pm.pmid) AS product_count,
            (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.pmid = pm.pmid) AS order_count
     FROM dbo.portal_master pm
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN dbo.commerza_shop_delivery_settings ds ON ds.pmid = pm.pmid
     WHERE ${conds.join(' AND ')}
     ORDER BY order_count DESC, pm.pmid DESC
     LIMIT 200`,
    params
  );
  res.json({ status: 'true', stores });
}));

// Customer service booking endpoints live in src/modules/services-professionals-admin.js.

// ---- Seller C-Point Top-Up Requests (Admin approves -> Partner CP Wallet credited) -------
router.get('/api/admin/cashback/cp-requests', ...guard, asyncHandler(async (req, res) => {
  await require('./partnerCashback').ensureCashbackSchema();
  const status = String(req.query.status || 'all').trim();
  const where = status && status.toLowerCase() !== 'all' ? 'WHERE lower(r.status) = lower(@status)' : '';
  const requests = await db.query(
    DB,
    `SELECT r.*, pm.companyname AS shop_name, pl.loginid AS shop_code
       FROM dbo.commerza_seller_cp_requests r
       LEFT JOIN dbo.portal_master pm ON pm.pmid = r.pmid
       LEFT JOIN LATERAL (SELECT loginid FROM dbo.portal_login WHERE pmid = r.pmid ORDER BY plid ASC LIMIT 1) pl ON TRUE
       ${where}
      ORDER BY CASE WHEN lower(r.status) = 'pending' THEN 0 ELSE 1 END, r.id DESC
      LIMIT 200`,
    { status }
  );
  res.json({ status: 'true', requests });
}));

router.post('/api/admin/cashback/cp-requests/:id/review', ...guard, asyncHandler(async (req, res) => {
  await require('./partnerCashback').ensureCashbackSchema();
  const id = parseInt(req.params.id, 10);
  const action = String(req.body?.action || '').trim().toLowerCase();
  const remark = String(req.body?.remark || '').trim().slice(0, 500);
  if (!Number.isInteger(id) || id <= 0 || !['approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: 'Valid request id and action (approve or reject) required' });
  }

  const result = await db.tx(DB, async (t) => {
    const row = await t.queryOne('SELECT * FROM dbo.commerza_seller_cp_requests WHERE id = @id FOR UPDATE', { id });
    if (!row) return { code: 404, message: 'C-Point request not found' };
    if (String(row.status || '').toLowerCase() !== 'pending') {
      return { code: 409, message: `Request is already ${row.status}` };
    }
    const nextStatus = action === 'approve' ? 'Approved' : 'Rejected';
    await t.exec(
      `UPDATE dbo.commerza_seller_cp_requests
          SET status = @status, admin_remark = @remark, processed_at = NOW()
        WHERE id = @id`,
      { id, status: nextStatus, remark }
    );
    if (action === 'approve') {
      const cp = Number(row.cp_points || 0);
      await t.exec(
        `INSERT INTO dbo.commerza_seller_cp_wallet (pmid, credit_cp, used_cp, available_cp, updated_at)
         VALUES (@pmid, @cp, 0, @cp, NOW())
         ON CONFLICT (pmid) DO UPDATE
           SET credit_cp = dbo.commerza_seller_cp_wallet.credit_cp + @cp,
               available_cp = dbo.commerza_seller_cp_wallet.available_cp + @cp,
               updated_at = NOW()`,
        { pmid: Number(row.pmid), cp }
      );
    }
    return { code: 200, status: nextStatus, cpPoints: Number(row.cp_points || 0) };
  });

  if (result.code !== 200) return res.status(result.code).json({ status: 'false', message: result.message });
  res.json({
    status: 'true',
    message: result.status === 'Approved'
      ? `Approved and credited ${result.cpPoints.toFixed(2)} CP Points to Partner Wallet.`
      : 'C-Point request rejected.',
    ...result,
  });
}));

// ---- Complete Cashback & Split Distribution Reports (scoped by Admin Role limits) -------
function cashbackRoleLimits(role) {
  const r = String(role || '').toLowerCase();
  const isFullFinance = r === 'super_admin' || r === 'finance';
  const isModeratorOrAbove = isFullFinance || r === 'moderator';
  return {
    role: r || 'support',
    canViewFinancialPools: isFullFinance,
    canViewUplinePayoutDetails: isFullFinance,
    canViewPartnerWallets: isModeratorOrAbove,
    canExportReport: isModeratorOrAbove,
    canApproveCpRequests: isFullFinance,
  };
}

router.get('/api/admin/cashback/report', ...guard, asyncHandler(async (req, res) => {
  await require('./partnerCashback').ensureCashbackSchema();
  const limits = cashbackRoleLimits(req.user?.role);

  const status = String(req.query.status || 'all').trim();
  const requesterType = String(req.query.requesterType || 'all').trim().toLowerCase();
  const pmid = parseInt(req.query.pmid, 10) || 0;
  const fromDate = String(req.query.fromDate || '').trim();
  const toDate = String(req.query.toDate || '').trim();
  const search = String(req.query.search || '').trim();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);

  const conds = ['1=1'];
  const params = { limit, offset };
  if (status && status.toLowerCase() !== 'all') {
    conds.push('lower(r.status) = lower(@status)');
    params.status = status;
  }
  if (requesterType === 'customer' || requesterType === 'member') {
    conds.push('lower(r.requester_type) = @reqType');
    params.reqType = requesterType;
  }
  if (pmid > 0) {
    conds.push('r.pmid = @pmid');
    params.pmid = pmid;
  }
  if (fromDate) {
    conds.push('r.created_at >= @fromDate::date');
    params.fromDate = fromDate;
  }
  if (toDate) {
    conds.push("r.created_at < (@toDate::date + INTERVAL '1 day')");
    params.toDate = toDate;
  }
  if (search) {
    conds.push(`(
      r.shop_code ILIKE @q
      OR COALESCE(pm.companyname, '') ILIKE @q
      OR r.customer_username ILIKE @q
      OR r.customer_name ILIKE @q
      OR r.customer_mobile ILIKE @q
      OR r.order_no ILIKE @q
      OR COALESCE(r.direct_member_loginid, '') ILIKE @q
    )`);
    params.q = `%${search}%`;
  }

  const whereSql = conds.join(' AND ');
  const fromJoinSql = `
    FROM dbo.commerza_qr_cashback_requests r
    LEFT JOIN dbo.portal_master pm ON pm.pmid = r.pmid
    LEFT JOIN LATERAL (SELECT loginid FROM dbo.portal_login WHERE pmid = r.pmid ORDER BY plid ASC LIMIT 1) pl ON TRUE
  `;

  const [countRow, summaryRow, rawRows, approvedSummaryRows, shopRows] = await Promise.all([
    db.queryOne(DB, `SELECT COUNT(*)::int AS cnt ${fromJoinSql} WHERE ${whereSql}`, params),
    db.queryOne(
      DB,
      `SELECT
         COUNT(*)::int AS total_requests,
         COUNT(*) FILTER (WHERE lower(r.status) = 'pending')::int AS pending_count,
         COUNT(*) FILTER (WHERE lower(r.status) = 'approved')::int AS approved_count,
         COUNT(*) FILTER (WHERE lower(r.status) = 'rejected')::int AS rejected_count,
         COALESCE(SUM(r.bill_amount) FILTER (WHERE lower(r.status) = 'approved'), 0) AS approved_bill_amount,
         COALESCE(SUM(r.cp_points) FILTER (WHERE lower(r.status) = 'approved'), 0) AS approved_total_cp,
         COALESCE(SUM(r.self_net) FILTER (WHERE lower(r.status) = 'approved'), 0) AS approved_self_net,
         COALESCE(SUM(r.direct_pool) FILTER (WHERE lower(r.status) = 'approved'), 0) AS approved_direct_gross,
         COALESCE(SUM(r.direct_net) FILTER (WHERE lower(r.status) = 'approved'), 0) AS approved_direct_net,
         COALESCE(SUM(r.admin_charge + r.tds_amount) FILTER (WHERE lower(r.status) = 'approved'), 0) AS approved_self_deductions
       ${fromJoinSql}
       WHERE ${whereSql}`,
      params
    ),
    db.query(
      DB,
      `SELECT r.*, pm.companyname AS shop_name, COALESCE(NULLIF(r.shop_code, ''), pl.loginid, r.pmid::text) AS resolved_shop_code
       ${fromJoinSql}
       WHERE ${whereSql}
       ORDER BY r.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
    db.query(
      DB,
      `SELECT r.order_no, r.cp_points, r.direct_net, r.generation_pool, r.unallocated_admin_pool, r.admin_pool, r.status
       ${fromJoinSql}
       WHERE ${whereSql} AND lower(r.status) = 'approved'`,
      params
    ),
    db.query(
      DB,
      `SELECT DISTINCT r.pmid, COALESCE(NULLIF(pm.companyname, ''), 'Shop #' || r.pmid::text) AS shop_name,
              COALESCE(NULLIF(r.shop_code, ''), pl.loginid, r.pmid::text) AS shop_code
       FROM dbo.commerza_qr_cashback_requests r
       LEFT JOIN dbo.portal_master pm ON pm.pmid = r.pmid
       LEFT JOIN LATERAL (SELECT loginid FROM dbo.portal_login WHERE pmid = r.pmid ORDER BY plid ASC LIMIT 1) pl ON TRUE
       ORDER BY shop_name ASC`
    ),
  ]);

  const regnos = [...new Set(
    rawRows.flatMap((x) => [Number(x.referral_member_regno || 0), Number(x.direct_member_regno || 0), Number(x.customer_regno || 0)])
      .filter((n) => n > 0)
  )];
  let memberMap = {};
  if (regnos.length) {
    const members = await db.query(
      'affiliate',
      'SELECT regno, loginid, fname, lname FROM dbo.member_master WHERE regno = ANY(@ids::bigint[])',
      { ids: regnos }
    ).catch(() => []);
    memberMap = Object.fromEntries(members.map((m) => [
      Number(m.regno),
      { loginid: m.loginid, name: [m.fname, m.lname].filter(Boolean).join(' ').trim() || m.loginid },
    ]));
  }

  const orderNos = [...new Set([...rawRows, ...approvedSummaryRows].map((x) => String(x.order_no || '').trim()).filter(Boolean))];
  let genCountMap = {};
  if (orderNos.length) {
    const genAgg = await db.query(
      'affiliate',
      `SELECT REGEXP_REPLACE(li.remark, '^.*Order\\s+', '') AS ord_no,
              COUNT(*)::int AS lvl_cnt,
              COALESCE(SUM(ROUND((li.amount * COALESCE(li.comm_per, 2) / 100.0)::numeric, 2)), 0) AS gen_gross
         FROM dbo.level_income li
        WHERE COALESCE(li.levelincometype, 0) = 1
          AND REGEXP_REPLACE(li.remark, '^.*Order\\s+', '') = ANY(@ords::text[])
        GROUP BY 1`,
      { ords: orderNos }
    ).catch(() => []);
    genCountMap = Object.fromEntries(genAgg.map((g) => [String(g.ord_no), { cnt: Number(g.lvl_cnt || 0), gross: Number(g.gen_gross || 0) }]));
  }

  const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
  const reconcileSplit = (r) => {
    const cp = Number(r.cp_points || 0);
    const isApproved = String(r.status || '').toLowerCase() === 'approved';
    if (!isApproved) {
      return {
        allocGen: Number(r.generation_pool || 0),
        genLevelsCount: 0,
        unallocatedAdminPool: Number(r.unallocated_admin_pool || 0),
        adminPool: Number(r.admin_pool || 0),
      };
    }
    const ordKey = String(r.order_no || '').trim();
    const realGen = ordKey && genCountMap[ordKey] ? genCountMap[ordKey] : { cnt: 0, gross: 0 };
    const allocGen = round2(realGen.gross);
    const genLevelsCount = Math.min(10, realGen.cnt);
    const recordedUnalloc = Number(r.unallocated_admin_pool || 0);
    if (recordedUnalloc > 0) {
      return {
        allocGen,
        genLevelsCount,
        unallocatedAdminPool: recordedUnalloc,
        adminPool: Number(r.admin_pool || 0),
      };
    }
    const hasDirect = Number(r.direct_net || 0) > 0;
    const unallocDirect = hasDirect ? 0 : round2(cp * 0.20);
    const unallocGen = round2(Math.max(0, cp * 0.20 - allocGen));
    const unallocatedAdminPool = round2(unallocDirect + unallocGen);
    const adminPool = round2(cp * 0.10 + unallocatedAdminPool);
    return { allocGen, genLevelsCount, unallocatedAdminPool, adminPool };
  };

  const requests = rawRows.map((r) => {
    const cp = Number(r.cp_points || 0);
    const dirReg = Number(r.direct_member_regno || 0) || Number(r.referral_member_regno || 0);
    const dirInfo = dirReg ? memberMap[dirReg] : null;
    const rec = reconcileSplit(r);

    return {
      id: Number(r.id),
      pmid: Number(r.pmid),
      shopName: r.shop_name || `Shop #${r.pmid}`,
      shopCode: r.resolved_shop_code || '',
      requesterType: r.requester_type || 'member',
      customerClid: Number(r.customer_clid || 0),
      customerRegno: Number(r.customer_regno || 0),
      customerUsername: r.customer_username || '',
      customerName: r.customer_name || '',
      customerMobile: r.customer_mobile || '',
      orderNo: r.order_no || '',
      billAmount: Number(r.bill_amount || 0),
      cpPoints: cp,
      selfNet: Number(r.self_net || 0),
      selfGross: limits.canViewFinancialPools ? Number(r.self_gross || 0) : null,
      adminCharge: limits.canViewFinancialPools ? Number(r.admin_charge || 0) : null,
      tdsAmount: limits.canViewFinancialPools ? Number(r.tds_amount || 0) : null,
      directMemberRegno: dirReg,
      directMemberLoginid: r.direct_member_loginid || dirInfo?.loginid || '',
      directMemberName: dirInfo?.name || '',
      directPool: limits.canViewFinancialPools ? Number(r.direct_pool || 0) : null,
      directNet: limits.canViewFinancialPools ? Number(r.direct_net || 0) : null,
      generationLevelsCount: rec.genLevelsCount,
      generationPool: limits.canViewFinancialPools ? rec.allocGen : null,
      unallocatedAdminPool: limits.canViewFinancialPools ? rec.unallocatedAdminPool : null,
      adminPool: limits.canViewFinancialPools ? rec.adminPool : null,
      receiptUrl: r.receipt_url || '',
      note: r.note || '',
      status: r.status || 'Pending',
      deductedWallet: r.deducted_wallet || '',
      deductedAccount: r.deducted_account || '',
      adminRemark: r.admin_remark || '',
      createdAt: r.created_at,
      processedAt: r.processed_at,
    };
  });

  const s = summaryRow || {};
  const aggPools = approvedSummaryRows.reduce((acc, row) => {
    const rec = reconcileSplit(row);
    acc.gen = round2(acc.gen + rec.allocGen);
    acc.unalloc = round2(acc.unalloc + rec.unallocatedAdminPool);
    acc.admin = round2(acc.admin + rec.adminPool);
    return acc;
  }, { gen: 0, unalloc: 0, admin: 0 });
  const summary = {
    totalRequests: Number(s.total_requests || 0),
    pendingCount: Number(s.pending_count || 0),
    approvedCount: Number(s.approved_count || 0),
    rejectedCount: Number(s.rejected_count || 0),
    approvedBillAmount: Number(s.approved_bill_amount || 0),
    approvedTotalCp: Number(s.approved_total_cp || 0),
    approvedSelfNet: Number(s.approved_self_net || 0),
    approvedDirectGross: limits.canViewFinancialPools ? Number(s.approved_direct_gross || 0) : null,
    approvedDirectNet: limits.canViewFinancialPools ? Number(s.approved_direct_net || 0) : null,
    approvedGenAllocated: limits.canViewFinancialPools ? aggPools.gen : null,
    approvedUnallocatedAdmin: limits.canViewFinancialPools ? aggPools.unalloc : null,
    approvedAdminPoolTotal: limits.canViewFinancialPools ? aggPools.admin : null,
    approvedSelfDeductions: limits.canViewFinancialPools ? Number(s.approved_self_deductions || 0) : null,
  };

  res.json({
    status: 'true',
    limits,
    summary,
    shops: shopRows.map((sh) => ({
      pmid: Number(sh.pmid),
      shopName: sh.shop_name,
      shopCode: sh.shop_code,
    })),
    requests,
    pagination: buildPagination(page, limit, Number(countRow?.cnt || 0)),
  });
}));

router.get('/api/admin/cashback/report/:id', ...guard, asyncHandler(async (req, res) => {
  await require('./partnerCashback').ensureCashbackSchema();
  const limits = cashbackRoleLimits(req.user?.role);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ status: 'false', message: 'Valid cashback request id is required' });
  }

  const row = await db.queryOne(
    DB,
    `SELECT r.*, pm.companyname AS shop_name, COALESCE(NULLIF(r.shop_code, ''), pl.loginid, r.pmid::text) AS resolved_shop_code
       FROM dbo.commerza_qr_cashback_requests r
       LEFT JOIN dbo.portal_master pm ON pm.pmid = r.pmid
       LEFT JOIN LATERAL (SELECT loginid FROM dbo.portal_login WHERE pmid = r.pmid ORDER BY plid ASC LIMIT 1) pl ON TRUE
      WHERE r.id = @id
      LIMIT 1`,
    { id }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Cashback request not found' });

  const orderNo = String(row.order_no || '').trim();
  const [directRows, genRows] = orderNo ? await Promise.all([
    db.query(
      'affiliate',
      `SELECT d.diid, d.fromid, d.toid, COALESCE(TRIM(CONCAT(COALESCE(mm.fname, ''), ' ', COALESCE(mm.lname, ''))), d.toid) AS to_name,
              d.amount AS gross, d.admin_amt, d.tds_amt, d.income AS net, d.comm_per, d.date, d.remark
         FROM dbo.directincomes d
         LEFT JOIN dbo.member_master mm ON lower(mm.loginid) = lower(d.toid)
        WHERE d.opid = @ord
        ORDER BY d.diid ASC`,
      { ord: orderNo.slice(0, 30) }
    ).catch(() => []),
    db.query(
      'affiliate',
      `SELECT li.liid, li.level, li.fromid, li.toid, COALESCE(TRIM(CONCAT(COALESCE(mm.fname, ''), ' ', COALESCE(mm.lname, ''))), li.toid) AS to_name,
              ROUND((li.amount * COALESCE(li.comm_per, 2) / 100.0)::numeric, 2) AS gross,
              li.admin_amt, li.tds_amt, li.income AS net, li.comm_per, li.date, li.remark
         FROM dbo.level_income li
         LEFT JOIN dbo.member_master mm ON lower(mm.loginid) = lower(li.toid)
        WHERE COALESCE(li.levelincometype, 0) = 1
          AND li.remark LIKE @ordSuffix
        ORDER BY li.level ASC, li.liid ASC`,
      { ordSuffix: `%Order ${orderNo}` }
    ).catch(() => []),
  ]) : [[], []];

  const cp = Number(row.cp_points || 0);
  const baseAdmin = Math.round(cp * 10) / 100;
  const unalloc = Number(row.unallocated_admin_pool || 0);
  const recordedAdmin = Number(row.admin_pool || 0);
  const directPoolTheoretical = Math.round(cp * 20) / 100;
  const genPoolTheoretical = Math.round(cp * 20) / 100;
  const genAllocatedActual = Math.round(genRows.reduce((s, g) => s + Number(g.gross || 0), 0) * 100) / 100;
  const isApproved = String(row.status || '').toLowerCase() === 'approved';
  const unallocDirect = Number(row.direct_net || 0) > 0 || directRows.length > 0 ? 0 : (isApproved ? directPoolTheoretical : 0);
  const unallocGen = isApproved
    ? Math.max(0, Math.round((genPoolTheoretical - genAllocatedActual) * 100) / 100)
    : 0;
  const totalAdmin = unalloc > 0 ? recordedAdmin : (isApproved ? Math.round((baseAdmin + unallocDirect + unallocGen) * 100) / 100 : recordedAdmin);

  res.json({
    status: 'true',
    limits,
    detail: {
      id: Number(row.id),
      pmid: Number(row.pmid),
      shopName: row.shop_name || `Shop #${row.pmid}`,
      shopCode: row.resolved_shop_code || '',
      requesterType: row.requester_type || 'member',
      customerUsername: row.customer_username || '',
      customerName: row.customer_name || '',
      customerMobile: row.customer_mobile || '',
      customerEmail: row.customer_email || '',
      orderNo,
      billAmount: Number(row.bill_amount || 0),
      cpPoints: cp,
      receiptUrl: row.receipt_url || '',
      note: row.note || '',
      status: row.status || 'Pending',
      adminRemark: row.admin_remark || '',
      createdAt: row.created_at,
      processedAt: row.processed_at,
      selfBreakdown: {
        gross: limits.canViewFinancialPools ? Number(row.self_gross || 0) : null,
        adminCharge: limits.canViewFinancialPools ? Number(row.admin_charge || 0) : null,
        tdsAmount: limits.canViewFinancialPools ? Number(row.tds_amount || 0) : null,
        net: Number(row.self_net || 0),
        targetWallet: String(row.requester_type || '').toLowerCase() === 'customer' ? 'Customer Wallet' : 'Member Income Wallet',
      },
      directReferralBreakdown: directRows.length > 0 ? directRows.map((d) => ({
        loginid: d.toid,
        name: d.to_name,
        percent: Number(d.comm_per || 20),
        gross: limits.canViewFinancialPools ? Number(d.gross || 0) : null,
        adminCharge: limits.canViewFinancialPools ? Number(d.admin_amt || 0) : null,
        tdsAmount: limits.canViewFinancialPools ? Number(d.tds_amt || 0) : null,
        net: limits.canViewUplinePayoutDetails ? Number(d.net || 0) : null,
      })) : (row.direct_member_loginid ? [{
        loginid: row.direct_member_loginid,
        name: row.direct_member_loginid,
        percent: 20,
        gross: limits.canViewFinancialPools ? Number(row.direct_pool || 0) : null,
        adminCharge: null,
        tdsAmount: null,
        net: limits.canViewUplinePayoutDetails ? Number(row.direct_net || 0) : null,
      }] : []),
      generationLevels: genRows.map((g) => ({
        level: Number(g.level || 1),
        loginid: g.toid,
        name: g.to_name,
        percent: Number(g.comm_per || 2),
        gross: limits.canViewFinancialPools ? Number(g.gross || 0) : null,
        adminCharge: limits.canViewFinancialPools ? Number(g.admin_amt || 0) : null,
        tdsAmount: limits.canViewFinancialPools ? Number(g.tds_amt || 0) : null,
        net: limits.canViewUplinePayoutDetails ? Number(g.net || 0) : null,
      })),
      adminBreakdown: limits.canViewFinancialPools ? {
        baseAdminPool: baseAdmin,
        unallocatedDirectToAdmin: unallocDirect,
        unallocatedGenToAdmin: unallocGen,
        recordedUnallocated: unalloc,
        totalAdminPool: totalAdmin,
      } : null,
    },
  });
}));

router.get('/api/admin/cashback/partner-wallets', ...guard, asyncHandler(async (req, res) => {
  await require('./partnerCashback').ensureCashbackSchema();
  const limits = cashbackRoleLimits(req.user?.role);

  const rows = await db.query(
    DB,
    `SELECT pm.pmid,
            COALESCE(NULLIF(pm.companyname, ''), 'Shop #' || pm.pmid::text) AS shop_name,
            COALESCE(pl.loginid, pm.pmid::text) AS shop_code,
            COALESCE(mc.cash_back_type, 'P') AS cashback_type,
            COALESCE(mc.cash_back_value, 1) AS cashback_value,
            COALESCE(mc.min_purchase_amount, 0) AS min_purchase_amount,
            COALESCE(w.credit_cp, 0) AS credit_cp,
            COALESCE(w.used_cp, 0) AS used_cp,
            COALESCE(w.available_cp, 0) AS available_cp,
            w.updated_at AS wallet_updated_at,
            COALESCE(qr.pending_qr_count, 0)::int AS pending_qr_count,
            COALESCE(qr.approved_qr_count, 0)::int AS approved_qr_count,
            COALESCE(qr.approved_qr_cp, 0) AS approved_qr_cp,
            COALESCE(qr.approved_admin_pool, 0) AS approved_admin_pool,
            COALESCE(cp.pending_topup_count, 0)::int AS pending_topup_count
       FROM dbo.portal_master pm
       LEFT JOIN LATERAL (SELECT loginid FROM dbo.portal_login WHERE pmid = pm.pmid ORDER BY plid ASC LIMIT 1) pl ON TRUE
       LEFT JOIN dbo.commerza_seller_cp_wallet w ON w.pmid = pm.pmid
       LEFT JOIN LATERAL (
         SELECT cash_back_type, cash_back_value, min_purchase_amount
           FROM dbo.merchant_configuration
          WHERE merchant_id = pm.pmid
          ORDER BY mcid ASC LIMIT 1
       ) mc ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE lower(status) = 'pending') AS pending_qr_count,
                COUNT(*) FILTER (WHERE lower(status) = 'approved') AS approved_qr_count,
                COALESCE(SUM(cp_points) FILTER (WHERE lower(status) = 'approved'), 0) AS approved_qr_cp,
                COALESCE(SUM(admin_pool) FILTER (WHERE lower(status) = 'approved'), 0) AS approved_admin_pool
           FROM dbo.commerza_qr_cashback_requests
          WHERE pmid = pm.pmid
       ) qr ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE lower(status) = 'pending') AS pending_topup_count
           FROM dbo.commerza_seller_cp_requests
          WHERE pmid = pm.pmid
       ) cp ON TRUE
      WHERE w.pmid IS NOT NULL OR mc.cash_back_value IS NOT NULL OR COALESCE(qr.approved_qr_count, 0) + COALESCE(qr.pending_qr_count, 0) > 0
      ORDER BY COALESCE(w.available_cp, 0) DESC, pm.pmid ASC`
  );

  res.json({
    status: 'true',
    limits,
    wallets: rows.map((r) => ({
      pmid: Number(r.pmid),
      shopName: r.shop_name,
      shopCode: r.shop_code,
      cashbackType: String(r.cashback_type || 'P').toUpperCase() === 'F' ? 'F' : 'P',
      cashbackValue: Number(r.cashback_value || 0),
      minPurchaseAmount: Number(r.min_purchase_amount || 0),
      creditCp: Number(r.credit_cp || 0),
      usedCp: Number(r.used_cp || 0),
      availableCp: Number(r.available_cp || 0),
      pendingQrCount: Number(r.pending_qr_count || 0),
      approvedQrCount: Number(r.approved_qr_count || 0),
      approvedQrCp: Number(r.approved_qr_cp || 0),
      approvedAdminPool: limits.canViewFinancialPools ? Number(r.approved_admin_pool || 0) : null,
      pendingTopupCount: Number(r.pending_topup_count || 0),
      walletUpdatedAt: r.wallet_updated_at,
    })),
  });
}));

router.get('/api/admin/affiliate-requests', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await require('../lib/sharePoints').revokeExpiredAffiliateBonuses();
  const statusFilter = String(req.query.status || '').trim().toUpperCase();
  const search = String(req.query.search || '').trim();
  const where = ['1=1'];
  const params = {};
  if (['P', 'A', 'R'].includes(statusFilter)) {
    where.push("UPPER(TRIM(COALESCE(a.status, ''))) = @status");
    if (statusFilter === 'A') where.push('(a.expires_on IS NULL OR a.expires_on > NOW())');
    params.status = statusFilter;
  } else if (statusFilter === 'E') {
    where.push("UPPER(TRIM(COALESCE(a.status, ''))) = 'A' AND a.expires_on IS NOT NULL AND a.expires_on <= NOW()");
  }
  if (search) {
    where.push('(mp.producttitle ILIKE @like OR COALESCE(pm.companyname, \'\') ILIKE @like OR COALESCE(a.submitted_by_name, \'\') ILIKE @like OR COALESCE(a.submitted_by_login, \'\') ILIKE @like)');
    params.like = `%${search}%`;
  }
  const rows = await db.query(
    DB,
    `SELECT a.abpid, a.sprid, a.bonus_type, a.bonus_value, a.redeem_after_days,
            UPPER(TRIM(COALESCE(a.status, 'P'))) AS status,
            COALESCE(a.is_active, false) AS is_active,
            COALESCE(a.member_share_percent, 50) AS member_share_percent,
            COALESCE(a.generation_share_percent, 0) AS generation_share_percent,
            a.starts_on,
            a.expires_on,
            COALESCE(a.submitted_by_name, '') AS submitted_by_name,
            COALESCE(a.submitted_by_login, '') AS submitted_by_login,
            COALESCE(a.submitted_by_role, '') AS submitted_by_role,
            COALESCE(a.remark, '') AS remark,
            a.created_on, a.updated_on,
            mp.producttitle, mp.productcode, COALESCE(sp.actualprice, sp.sellmrp, 0) AS sale_price,
            COALESCE(sp.stocknet, 0) AS stock_net,
            pm.pmid, COALESCE(pm.companyname, '') AS shop_name
       FROM dbo.affiliate_bonus_on_product a
       JOIN dbo.ims_subproduct sp ON sp.sprid = a.sprid
       JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN dbo.portal_master pm ON pm.pmid = COALESCE(a.merchant_id, mp.companyid)
      WHERE ${where.join(' AND ')}
      ORDER BY a.abpid DESC
      LIMIT 300`,
    params
  );

  res.json({
    status: 'true',
    requests: rows.map((r) => {
      const salePrice = Number(r.sale_price || 0);
      const bVal = Number(r.bonus_value || 0);
      const bType = String(r.bonus_type || 'F').toUpperCase();
      const sellerOfferedPerUnit = bType === 'P' ? Number(((salePrice * bVal) / 100).toFixed(2)) : bVal;
      const pct = Number(r.member_share_percent ?? 50);
      const genPct = Number(r.generation_share_percent ?? 40);
      const memberPerUnit = Number(((sellerOfferedPerUnit * pct) / 100).toFixed(2));
      const genPerUnit = Number(((sellerOfferedPerUnit * genPct) / 100).toFixed(2));
      const adminPerUnit = Number(Math.max(0, sellerOfferedPerUnit - memberPerUnit - genPerUnit).toFixed(2));
      const isExpired = Boolean(r.status === 'A' && r.expires_on && new Date(r.expires_on).getTime() <= Date.now());
      const isScheduled = Boolean(r.status === 'A' && !isExpired && r.starts_on && new Date(r.starts_on).getTime() > Date.now());
      return {
        abpid: Number(r.abpid),
        sprid: Number(r.sprid),
        pmid: Number(r.pmid || 0),
        shopName: r.shop_name || '',
        productTitle: r.producttitle || '',
        productCode: r.productcode || '',
        salePrice,
        stockNet: Number(r.stock_net || 0),
        bonusType: bType,
        bonusValue: bVal,
        sellerOfferedPerUnit,
        memberSharePercent: pct,
        generationSharePercent: genPct,
        memberPerUnit,
        genPerUnit,
        adminPerUnit,
        redeemDays: Number(r.redeem_after_days || 0),
        status: isExpired ? 'E' : r.status,
        isActive: Boolean(r.is_active) && !isExpired && !isScheduled,
        isExpired,
        isScheduled,
        startsOn: r.starts_on || null,
        expiresOn: r.expires_on || null,
        submittedByName: r.submitted_by_name || r.shop_name || '',
        submittedByLogin: r.submitted_by_login || '',
        submittedByRole: r.submitted_by_role || 'Partner',
        remark: isExpired ? 'Affiliate offer expired' : (r.remark || ''),
        createdOn: r.created_on,
        updatedOn: r.updated_on,
      };
    }),
  });
}));

router.post('/api/admin/affiliate-requests/:abpid/review', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const abpid = parseInt(String(req.params.abpid || 0), 10) || 0;
  const action = String(req.body?.action || '').trim().toLowerCase();
  const remark = String(req.body?.remark || '').trim().slice(0, 250);
  const rawAdminPct = req.body?.adminCommissionPercent;
  const rawMemberPct = req.body?.memberSharePercent;
  const rawGenPct = req.body?.generationSharePercent;
  const generationSharePercent = 0;
  if (action === 'approve' && (!Number.isFinite(generationSharePercent) || generationSharePercent < 0 || generationSharePercent > 100)) {
    return res.status(400).json({ status: 'false', message: 'Generation Share % must be between 0 and 100' });
  }
  let memberSharePercent = 50;
  if (rawMemberPct !== undefined && rawMemberPct !== null && rawMemberPct !== '') {
    memberSharePercent = Number(rawMemberPct);
  } else if (rawAdminPct !== undefined && rawAdminPct !== null && rawAdminPct !== '') {
    const adminPct = Number(rawAdminPct);
    if (!Number.isFinite(adminPct) || adminPct < 0 || adminPct > 100) {
      return res.status(400).json({ status: 'false', message: 'Admin Commission % must be between 0 and 100' });
    }
    memberSharePercent = Math.round((100 - adminPct - generationSharePercent) * 100) / 100;
  }
  if (action === 'approve' && memberSharePercent + generationSharePercent > 100.001) {
    return res.status(400).json({ status: 'false', message: 'Member Share % + Generation Share % cannot exceed 100%' });
  }
  const adminCommissionPercent = Math.round(Math.max(0, 100 - memberSharePercent - generationSharePercent) * 100) / 100;

  if (!abpid) return res.status(400).json({ status: 'false', message: 'Invalid affiliate request id' });
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ status: 'false', message: "action must be 'approve' or 'reject'" });
  if (action === 'approve' && (!Number.isFinite(memberSharePercent) || memberSharePercent < 0 || memberSharePercent > 100)) {
    return res.status(400).json({ status: 'false', message: 'Member Share % must be between 0 and 100' });
  }
  if (action === 'reject' && remark.length < 3) {
    return res.status(400).json({ status: 'false', message: 'Give a reason for rejecting' });
  }

  const cleanRemark = remark.toLowerCase() === 'waiting for admin approval' ? '' : remark;
  const prevRow = await db.queryOne(DB, 'SELECT status FROM dbo.affiliate_bonus_on_product WHERE abpid = @id', { id: abpid });
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.affiliate_bonus_on_product
     SET status = @status,
         is_active = @active,
         member_share_percent = CASE WHEN @active THEN @pct ELSE member_share_percent END,
         generation_share_percent = CASE WHEN @active THEN @genPct ELSE generation_share_percent END,
         remark = CASE WHEN @active THEN COALESCE(NULLIF(@remark, ''), 'Approved') ELSE COALESCE(NULLIF(@remark, ''), remark) END,
         updated_on = NOW()
     WHERE abpid = @id
     RETURNING *`,
    {
      id: abpid,
      status: action === 'approve' ? 'A' : 'R',
      active: action === 'approve',
      pct: Math.round(memberSharePercent * 100) / 100,
      genPct: Math.round(generationSharePercent * 100) / 100,
      remark: action === 'approve' ? (cleanRemark || `Approved (${memberSharePercent}% Sharer / ${adminCommissionPercent}% Admin)`) : cleanRemark,
    }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Affiliate request not found' });

  await db.exec(
    DB,
    `INSERT INTO dbo.affiliate_bonus_history
       (abpid, sprid, merchant_id, action, bonus_type, bonus_value, redeem_after_days, member_share_percent, generation_share_percent, admin_share_percent, expires_on, actor_name, actor_login, actor_role, remark)
     VALUES
       (@abpid, @sprid, @pmid, @action, @type, @val, @days, @pct, @genPct, @adminPct, @expiresOn, @actorName, @actorLogin, 'Admin', @remark)`,
    {
      abpid: Number(row.abpid),
      sprid: Number(row.sprid),
      pmid: row.merchant_id ? Number(row.merchant_id) : null,
      action: action === 'approve' ? (prevRow?.status === 'A' ? 'Split % Updated' : 'Approved') : 'Rejected',
      type: String(row.bonus_type || 'F'),
      val: Number(row.bonus_value || 0),
      days: Number(row.redeem_after_days || 0),
      pct: Math.round(memberSharePercent * 100) / 100,
      genPct: Math.round(generationSharePercent * 100) / 100,
      adminPct: adminCommissionPercent,
      expiresOn: row.expires_on || null,
      actorName: String(req.user.fullName || req.user.userName || 'Admin').slice(0, 150),
      actorLogin: String(req.user.userName || 'admin').slice(0, 80),
      remark: String(row.remark || '').slice(0, 250),
    }
  );

  res.json({
    status: 'true',
    message: action === 'approve'
      ? `Approved: ${memberSharePercent}% Sharer, ${adminCommissionPercent}% Admin.`
      : 'Affiliate bonus request rejected.',
  });
}));

router.get('/api/admin/affiliate-history', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query(
    DB,
    `SELECT h.*, mp.producttitle, mp.productcode, COALESCE(pm.companyname, '') AS shop_name
     FROM dbo.affiliate_bonus_history h
     JOIN dbo.ims_subproduct sp ON sp.sprid = h.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = COALESCE(h.merchant_id, mp.companyid)
     ORDER BY h.id DESC
     LIMIT 300`
  );
  res.json({ status: 'true', history: rows });
}));

router.get('/api/admin/affiliate-shares', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const page = Math.max(1, parseInt(req.query.page || 1, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || 20, 10) || 20));
  const offset = (page - 1) * limit;
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim().toLowerCase();

  const where = ['1=1'];
  const params = { limit, offset };
  if (status && ['pending', 'credited', 'reversed'].includes(status)) {
    where.push("LOWER(COALESCE(sp.status, '')) = @status");
    params.status = status;
  }
  if (search) {
    where.push('(sp.product_title ILIKE @q OR o.order_number ILIKE @q OR c.fname ILIKE @q OR c.phone ILIKE @q OR pm.companyname ILIKE @q)');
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
     FROM dbo.commerza_share_points sp`
  );

  const total = Number(await db.scalar(
    DB,
    `SELECT COUNT(*)
     FROM dbo.commerza_share_points sp
     LEFT JOIN dbo.ims_subproduct sub ON sub.sprid = sp.sprid
     LEFT JOIN dbo.ims_masterproduct mp ON mp.mprid = sub.mprid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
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
            COALESCE(sp.generation_pool_amount, 0)::float AS generation_pool_amount,
            COALESCE(sp.generation_paid_amount, 0)::float AS generation_paid_amount,
            sp.sharer_regno, sp.sharer_pmid, sp.buyer_clid, sp.status, sp.created_at, sp.credited_at,
            o.order_number, o.fulfillment_status, o.payment_status,
            COALESCE(pm.companyname, '') AS shop_name, mp.companyid AS shop_id,
            COALESCE(c.fname, '') AS buyer_fname, COALESCE(c.lname, '') AS buyer_lname,
            COALESCE(c.phone, '') AS buyer_phone
     FROM dbo.commerza_share_points sp
     LEFT JOIN dbo.ims_subproduct sub ON sub.sprid = sp.sprid
     LEFT JOIN dbo.ims_masterproduct mp ON mp.mprid = sub.mprid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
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

// ---- ZZOON Rider Payment & Settlement Admin Routes ----------------------------------------
const riderLedger = require('../lib/riderLedger');

router.get('/api/admin/rider-rates', ...guard, asyncHandler(async (_req, res) => {
  const rates = await db.query(DB, 'SELECT * FROM dbo.rider_payment_config ORDER BY id DESC LIMIT 100');
  res.json({ status: 'true', rates });
}));

router.post('/api/admin/rider-rates', ...guard, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const actor = String(req.user?.email || req.user?.id || 'admin');
  const scopeType = String(b.scopeType || 'global');
  const scopeId = String(b.scopeId || 'default');
  const deliveryType = String(b.deliveryType || 'normal');
  const riderCategory = String(b.riderCategory || 'company_managed');

  const row = await db.tx(DB, async (t) => {
    await t.exec(
      `UPDATE dbo.rider_payment_config
          SET approval_status = 'Retired', updated_at = NOW()
        WHERE scope_type = @st AND scope_id = @si
          AND delivery_type = @dt AND rider_category = @rc
          AND approval_status IN ('Active', 'Approved')`,
      { st: scopeType, si: scopeId, dt: deliveryType, rc: riderCategory }
    );
    return t.queryOne(
      `INSERT INTO dbo.rider_payment_config
         (version, scope_type, scope_id, payer_type, payer_id, delivery_type, rider_category,
          base_pay_paise, base_distance_m, extra_km_rate_paise, pickup_free_distance_m, pickup_km_rate_paise,
          free_waiting_sec, waiting_rate_per_min_paise, max_waiting_pay_paise, extra_stop_rate_paise,
          return_km_rate_paise, cancellation_arrived_paise, min_withdrawal_paise, max_open_cod_paise,
          settlement_frequency, effective_from, effective_to, approval_status, created_by, approved_by, approved_at, reason)
       VALUES
         (@version, @scopeType, @scopeId, @payerType, @payerId, @deliveryType, @riderCategory,
          @basePay, @baseDist, @extraKm, @pickupFree, @pickupKm,
          @freeWait, @waitRate, @maxWait, @extraStop,
          @returnKm, @cancelArr, @minWd, @maxCod,
          @freq, COALESCE(@effFrom::timestamptz, NOW()), @effTo::timestamptz, 'Active', @createdBy, @createdBy, NOW(), @reason)
       RETURNING *`,
      {
        version: Number(b.version || 1),
        scopeType,
        scopeId,
        payerType: String(b.payerType || 'zzoon'),
        payerId: Number(b.payerId || 0),
        deliveryType,
        riderCategory,
        basePay: Math.round(Number(b.basePay || 25) * 100),
        baseDist: Math.round(Number(b.baseDistanceKm || 2) * 1000),
        extraKm: Math.round(Number(b.extraKmRate || 7) * 100),
        pickupFree: Math.round(Number(b.pickupFreeKm || 2) * 1000),
        pickupKm: Math.round(Number(b.pickupKmRate || 5) * 100),
        freeWait: Math.round(Number(b.freeWaitingMin || 10) * 60),
        waitRate: Math.round(Number(b.waitingRatePerMin || 1) * 100),
        maxWait: Math.round(Number(b.maxWaitingPay || 30) * 100),
        extraStop: Math.round(Number(b.extraStopRate || 15) * 100),
        returnKm: Math.round(Number(b.returnKmRate || 5) * 100),
        cancelArr: Math.round(Number(b.cancellationArrived || 15) * 100),
        minWd: Math.round(Number(b.minWithdrawal || 100) * 100),
        maxCod: Math.round(Number(b.maxOpenCod || 5000) * 100),
        freq: String(b.settlementFrequency || 'daily'),
        effFrom: b.effectiveFrom || null,
        effTo: b.effectiveTo || null,
        createdBy: actor,
        reason: String(b.reason || ''),
      }
    );
  });
  await riderLedger.logAudit({ actorId: actor, actorRole: req.user?.role, action: 'SAVE_AND_ACTIVATE_RATE', entityType: 'rider_payment_config', entityId: row.id, afterJson: row });
  res.status(201).json({ status: 'true', rate: row });
}));

router.post('/api/admin/rider-rates/:id/approve', ...guard, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const actor = String(req.user?.email || req.user?.id || 'admin');
  const existing = await db.queryOne(DB, 'SELECT * FROM dbo.rider_payment_config WHERE id = @id', { id });
  if (!existing) return res.status(404).json({ status: 'false', message: 'Rate config not found' });
  // Retire overlapping equal-priority active configs before activating this one
  await db.tx(DB, async (t) => {
    await t.exec(
      `UPDATE dbo.rider_payment_config
          SET approval_status = 'Retired', updated_at = NOW()
        WHERE id <> @id
          AND scope_type = @st AND scope_id = @si
          AND delivery_type = @dt AND rider_category = @rc
          AND approval_status IN ('Active', 'Approved')`,
      { id, st: existing.scope_type, si: existing.scope_id, dt: existing.delivery_type, rc: existing.rider_category }
    );
    await t.exec(
      `UPDATE dbo.rider_payment_config
          SET approval_status = 'Active', approved_by = @ab, approved_at = NOW(), updated_at = NOW()
        WHERE id = @id`,
      { id, ab: actor }
    );
  });
  await riderLedger.logAudit({ actorId: actor, actorRole: req.user?.role, action: 'APPROVE_RATE', entityType: 'rider_payment_config', entityId: id, beforeJson: existing });
  res.json({ status: 'true', message: 'Rate configuration approved and activated.' });
}));

router.get('/api/admin/rider-settlements', ...guard, asyncHandler(async (req, res) => {
  const state = String(req.query.state || 'all').trim().toUpperCase();
  const where = state && state !== 'ALL' ? 'WHERE s.state = @state' : '';
  const rows = await db.query(
    DB,
    `SELECT s.*, st.full_name AS rider_name, st.phone AS rider_phone
       FROM dbo.rider_settlements s
       LEFT JOIN dbo.commerza_partner_staff st ON st.id = s.rider_id
       ${where}
       ORDER BY s.id DESC LIMIT 200`,
    { state }
  );
  res.json({ status: 'true', settlements: rows });
}));

router.post('/api/admin/rider-settlements/:id/approve', ...guard, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const action = String(req.body?.action || 'approve').toLowerCase();
  const actor = String(req.user?.email || req.user?.id || 'finance');
  const result = await riderLedger.approveOrRejectSettlement({
    settlementId: id,
    action: action === 'reject' ? 'reject' : 'approve',
    approverId: actor,
    utrNumber: String(req.body?.utrNumber || '').trim(),
    failureReason: String(req.body?.failureReason || '').trim(),
  });
  if (!result.ok) return res.status(result.code || 400).json({ status: 'false', message: result.message });
  await riderLedger.logAudit({ actorId: actor, actorRole: req.user?.role, action: `SETTLEMENT_${action.toUpperCase()}`, entityType: 'rider_settlements', entityId: id, afterJson: result.settlement });
  res.json({ status: 'true', settlement: result.settlement });
}));

router.get('/api/admin/rider-reports', ...guard, asyncHandler(async (_req, res) => {
  const [earningsSummary, codSummary, recentEarnings, codPending] = await Promise.all([
    db.queryOne(
      DB,
      `SELECT
         COUNT(*)::int AS total_orders,
         COALESCE(SUM(final_paise), 0)::bigint AS total_rider_earnings_paise,
         COALESCE(SUM(waiting_paise), 0)::bigint AS total_waiting_paise,
         COALESCE(SUM(incentive_paise), 0)::bigint AS total_incentive_paise
       FROM dbo.rider_order_earnings`
    ),
    db.queryOne(
      DB,
      `SELECT
         COALESCE(SUM(CASE WHEN signed_paise > 0 THEN signed_paise ELSE 0 END), 0)::bigint AS total_cod_collected_paise,
         COALESCE(SUM(CASE WHEN signed_paise < 0 THEN -signed_paise ELSE 0 END), 0)::bigint AS total_cod_remitted_paise,
         COALESCE(SUM(signed_paise), 0)::bigint AS total_cod_outstanding_paise
       FROM dbo.rider_cod_ledger WHERE status = 'Verified'`
    ),
    db.query(
      DB,
      `SELECT e.*, st.full_name AS rider_name, st.phone AS rider_phone
         FROM dbo.rider_order_earnings e
         LEFT JOIN dbo.commerza_partner_staff st ON st.id = e.rider_id
         ORDER BY e.id DESC LIMIT 100`
    ),
    db.query(
      DB,
      `SELECT c.*, st.full_name AS rider_name
         FROM dbo.rider_cod_ledger c
         LEFT JOIN dbo.commerza_partner_staff st ON st.id = c.rider_id
         ORDER BY c.id DESC LIMIT 100`
    ),
  ]);
  res.json({ status: 'true', earningsSummary, codSummary, recentEarnings, codLedger: codPending });
}));

router.get('/api/admin/riders/:id/details', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = parseInt(req.params.id, 10);
  const { getRiderSingleViewReport } = require('../lib/riderDetailsReport');
  const report = await getRiderSingleViewReport({ riderId: id });
  if (!report) {
    return res.status(404).json({ status: 'false', message: 'Rider not found' });
  }
  res.json({ status: 'true', data: report });
}));

module.exports = router;
