'use strict';
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { authLimiter } = require('../lib/rateLimiters');
const { hashStaffPassword, verifyStaffPassword } = require('../lib/staffPassword');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const {
  DEFAULT_RADIUS_KM,
  HAVERSINE_SQL,
  haversineKm,
  ensureDispatchSchema,
  getRiderEffectivePincodes,
  recordRiderDeclineAndMaybeEscalate,
} = require('../lib/deliveryDispatch');
const { createSession, rotateSession, revokeSession, ensureRefreshTokenTable } = require('../lib/refreshTokens');
const sms = require('../lib/sms');
const { checkEmailVerifiedToken, sendEmailOtpFor, verifyEmailOtpFor } = require('./email-otp');
// customer SMS & email copies: delivery OTP at pickup, status updates, "delivered" at the end
const orderSms = require('../lib/orderSms');
const orderEmails = require('../lib/orderEmails');
const { emitShopOrderEvent } = require('../lib/shopEvents');
const fcmPush = require('../lib/fcmPush');
const riderLedger = require('../lib/riderLedger');
const { calculateCompletedOrderEarnings } = require('../lib/riderEarningsCalculator');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('delivery_boy')];

let deliveryColumnsEnsured = false;
async function ensureDeliveryColumns() {
  await ensureCommerzaSchema();
  await ensureDispatchSchema();
  if (deliveryColumnsEnsured) return;
  await db.query(
    DB,
    `ALTER TABLE dbo.commerza_partner_staff
       ADD COLUMN IF NOT EXISTS current_latitude DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS current_longitude DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMP;

     CREATE TABLE IF NOT EXISTS dbo.commerza_delivery_work_sessions (
       id SERIAL PRIMARY KEY,
       uid INTEGER NOT NULL,
       pmid BIGINT NOT NULL DEFAULT 1,
       started_at TIMESTAMP NOT NULL DEFAULT NOW(),
       ended_at TIMESTAMP,
       duration_seconds INTEGER NOT NULL DEFAULT 0,
       work_date DATE NOT NULL DEFAULT CURRENT_DATE
     );

     ALTER TABLE dbo.commerza_orders
       ADD COLUMN IF NOT EXISTS cod_collected BOOLEAN NOT NULL DEFAULT FALSE,
       ADD COLUMN IF NOT EXISTS cod_collected_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
       ADD COLUMN IF NOT EXISTS payment_mode VARCHAR(20) NOT NULL DEFAULT '';

     CREATE TABLE IF NOT EXISTS dbo.commerza_delivery_cash_deposits (
       id SERIAL PRIMARY KEY,
       uid INTEGER NOT NULL,
       pmid BIGINT NOT NULL DEFAULT 1,
       amount NUMERIC(12,2) NOT NULL,
       hub_name VARCHAR(150) NOT NULL DEFAULT '',
       receiver_name VARCHAR(150) NOT NULL DEFAULT '',
       receipt_number VARCHAR(60) NOT NULL DEFAULT '',
       status VARCHAR(30) NOT NULL DEFAULT 'Verified',
       created_at TIMESTAMP NOT NULL DEFAULT NOW()
     );

     CREATE TABLE IF NOT EXISTS dbo.commerza_delivery_payouts (
       id SERIAL PRIMARY KEY,
       uid INTEGER NOT NULL,
       amount NUMERIC(12,2) NOT NULL,
       method VARCHAR(40) NOT NULL DEFAULT 'UPI',
       destination_account VARCHAR(150) NOT NULL DEFAULT '',
       reference_number VARCHAR(60) NOT NULL DEFAULT '',
       status VARCHAR(30) NOT NULL DEFAULT 'pending',
       created_at TIMESTAMP NOT NULL DEFAULT NOW()
     );`
  ).catch(() => { });
  deliveryColumnsEnsured = true;
}

async function getWorkHoursSummary(uid) {
  const closed = await db.queryOne(
    DB,
    `SELECT
       COALESCE(SUM(CASE WHEN ended_at IS NOT NULL AND work_date = CURRENT_DATE THEN duration_seconds ELSE 0 END), 0)::int AS today_closed_seconds,
       COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN duration_seconds ELSE 0 END), 0)::int AS total_closed_seconds
     FROM dbo.commerza_delivery_work_sessions
     WHERE uid = @uid`,
    { uid }
  );
  const openSession = await db.queryOne(
    DB,
    `SELECT id, started_at,
            GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at)))::int AS open_seconds
     FROM dbo.commerza_delivery_work_sessions
     WHERE uid = @uid AND ended_at IS NULL
     ORDER BY id DESC
     LIMIT 1`,
    { uid }
  );
  const todayClosedSeconds = Number(closed?.today_closed_seconds || 0);
  const totalClosedSeconds = Number(closed?.total_closed_seconds || 0);
  const openSeconds = Number(openSession?.open_seconds || 0);
  return {
    todayClosedSeconds,
    totalClosedSeconds,
    todayActiveSeconds: todayClosedSeconds + openSeconds,
    totalActiveSeconds: totalClosedSeconds + openSeconds,
    activeSessionStartedAt: openSession ? openSession.started_at : null,
  };
}

function mapFulfillmentToAppStatus(status) {
  switch (String(status || '').toLowerCase()) {
    case 'pending':
    case 'accepted':
      return 'headingToPickup';
    case 'preparing':
      return 'atPickup';
    case 'out_for_delivery':
      return 'headingToCustomer';
    case 'delivered':
      return 'delivered';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'headingToPickup';
  }
}

function formatOrderForApp(row) {
  if (!row) return null;
  let items = [];
  if (Array.isArray(row.items_json)) {
    items = row.items_json;
  } else if (typeof row.items_json === 'string') {
    try { items = JSON.parse(row.items_json); } catch (_) { items = []; }
  }

  const fallbackAddress = [row.ca_shortaddress, row.ca_landmark, row.ca_cityname]
    .filter(Boolean)
    .join(', ');

  const hasStoredDist = row.delivery_distance_km != null && Number.isFinite(Number(row.delivery_distance_km));
  const computedDist =
    hasStoredDist
      ? Number(row.delivery_distance_km)
      : (row.shop_latitude != null && row.shop_longitude != null && row.customer_latitude != null && row.customer_longitude != null
          ? haversineKm(Number(row.shop_latitude), Number(row.shop_longitude), Number(row.customer_latitude), Number(row.customer_longitude))
          : 2.5);

  return {
    id: String(row.id),
    orderNumber: row.order_number || `CMZ-${row.id}`,
    parentOrderNumber: String(row.parent_order_number || row.order_number || `CMZ-${row.id}`),
    isMultiStore: Boolean(row.is_multi_store),
    dispatchTier: Number(row.dispatch_tier || 0),
    alreadyPicked: Boolean(row.already_picked),
    pickedByName: String(row.picked_by_name || ''),
    pickupVerifiedAt: row.pickup_verified_at || null,
    createdAt: row.created_at,
    deliveredAt: row.fulfillment_status === 'delivered' ? row.updated_at : null,
    status: mapFulfillmentToAppStatus(row.fulfillment_status),
    priority: String(row.priority || 'normal').toLowerCase(),
    orderSource: String(row.order_source || 'customer'),
    totalAmount: Number(row.total_amount || 0),
    estimatedEarnings: row.delivery_fee != null ? Number(row.delivery_fee) : 40,
    deliveryBreakdown: typeof row.delivery_breakdown_json === 'string'
      ? (() => { try { return JSON.parse(row.delivery_breakdown_json); } catch (_) { return null; } })()
      : (row.delivery_breakdown_json || null),
    pickupDistanceKm: row.pickup_distance_km != null ? Number(Number(row.pickup_distance_km).toFixed(2)) : 0.8,
    deliveryDistanceKm: Number(computedDist.toFixed(2)),
    estimatedMinutes: Math.max(10, Math.round(10 + computedDist * 4)),
    paymentType: String(row.payment_status || '').toLowerCase() === 'paid' ? 'prepaid' : 'cod',
    isCodCollected: String(row.payment_status || '').toLowerCase() === 'paid',
    pickupOtp: String(row.id).padStart(4, '0').slice(-4),
    deliveryOtp: orderSms.deliveryOtpFor(row),
    merchant: {
      id: String(row.pmid || 0),
      name: row.shop_name || 'ZzOON Store',
      shopName: row.shop_name || 'ZzOON Store',
      phone: row.shop_phone || '',
      address: row.shop_address || '',
      landmark: row.shop_pincode ? `Pincode ${row.shop_pincode}` : '',
      latitude: Number(row.shop_latitude || 12.9716),
      longitude: Number(row.shop_longitude || 77.5946),
    },
    customer: {
      id: String(row.id),
      name: row.customer_name || 'Customer',
      phone: row.customer_phone || '',
      address: (row.delivery_address && row.delivery_address.trim()) ? row.delivery_address : fallbackAddress,
      landmark: (row.delivery_pincode || row.ca_pincode)
        ? `Pincode ${row.delivery_pincode || row.ca_pincode}`
        : (row.ca_landmark || ''),
      deliveryInstructions: '',
      latitude: Number(row.customer_latitude || 12.9784),
      longitude: Number(row.customer_longitude || 77.6408),
    },
    items: items.map((item, idx) => ({
      id: String(item.id || item.sprid || idx + 1),
      name: String(item.name || item.product_name || 'Item'),
      quantity: Number(item.quantity || item.qty || 1),
      price: Number(item.price || 0),
      unit: String(item.unit || 'Unit'),
    })),
  };
}

function computeShiftEndsAt() {
  const now = new Date();
  const cutoff = new Date(now);
  cutoff.setHours(22, 0, 0, 0); // 10:00 PM local shift end
  if (now >= cutoff) {
    cutoff.setDate(cutoff.getDate() + 1);
  }
  return cutoff.toISOString();
}

const isValidEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());

function maskEmail(email) {
  const parts = String(email || '').trim().toLowerCase().split('@');
  if (parts.length !== 2) return '***';
  const [local, domain] = parts;
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  const stars = '*'.repeat(Math.min(5, Math.max(2, local.length - prefix.length)));
  return `${prefix}${stars}@${domain}`;
}

async function findDeliveryPartnerByIdentifier(rawIdentifier) {
  const cleanId = String(rawIdentifier || '').trim();
  if (!cleanId) return null;
  const normPhone = sms.normaliseMobile(cleanId);
  return db.queryOne(
    DB,
    `SELECT u.id, u.pmid, u.full_name, u.email, u.phone, u.password, u.role, u.user_type,
            u.vehicle_type, u.vehicle_number, u.license_number, u.is_available, u.is_active, u.created_at,
            pm.companyname AS hub_name, pm.address AS hub_address, pm.mobileno AS hub_phone,
            (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.assigned_delivery_user_id = u.id AND o.fulfillment_status = 'delivered') AS total_deliveries
     FROM dbo.commerza_partner_staff u
     LEFT JOIN portal_master pm ON pm.pmid = u.pmid
     WHERE (u.user_type = 'delivery_boy' OR u.role = 'delivery_boy')
       AND (lower(u.email) = lower(@id) OR u.phone = @id OR (@normPhone <> '' AND u.phone = @normPhone))
     LIMIT 1`,
    { id: cleanId, normPhone }
  );
}

/** Resolves an active delivery partner and their registered email for password reset endpoints. */
async function resolveResetTarget(req, res) {
  const rawId = req.body?.identifier || req.body?.email || req.body?.phone || '';
  const user = await findDeliveryPartnerByIdentifier(rawId);
  if (!user) {
    res.status(404).json({ status: 'false', message: 'No delivery partner account found with this email or mobile number.' });
    return null;
  }
  if (!user.is_active) {
    res.status(403).json({ status: 'false', message: 'Your delivery partner account is disabled' });
    return null;
  }
  const email = String(user.email || '').trim().toLowerCase();
  if (!isValidEmail(email)) {
    res.status(400).json({ status: 'false', message: 'No registered email address is linked to this partner account. Contact hub support.' });
    return null;
  }
  return { user, email };
}

// ---- Auth: Delivery Boy Login (Email or Mobile + Password) with JWT + Refresh Token --------
router.post('/api/delivery/auth/login', authLimiter, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const { identifier, password } = req.body || {};
  const cleanId = String(identifier || '').trim();
  const rawPw = String(password || '');

  if (!cleanId || !rawPw) {
    return res.status(400).json({ status: 'false', message: 'Email/mobile and password are required' });
  }

  const user = await findDeliveryPartnerByIdentifier(cleanId);

  if (!user) {
    return res.status(401).json({ status: 'false', message: 'Invalid delivery partner credentials' });
  }
  if (!user.is_active) {
    return res.status(403).json({ status: 'false', message: 'Your delivery partner account is disabled' });
  }

  const pwCheck = verifyStaffPassword(user.password, rawPw);
  if (!pwCheck.valid) {
    return res.status(401).json({ status: 'false', message: 'Invalid delivery partner credentials' });
  }
  await db.exec(
    DB,
    `UPDATE dbo.commerza_partner_staff
     SET last_login_at = NOW(), password = CASE WHEN @rehash THEN @pw ELSE password END
     WHERE id = @id`,
    { id: Number(user.id), rehash: pwCheck.needsRehash, pw: pwCheck.needsRehash ? hashStaffPassword(rawPw) : '' }
  );

  const session = await createSession({
    userType: 'delivery_boy',
    subjectId: Number(user.id),
    subjectKey: user.email || user.phone || cleanId,
    payload: {
      uid: Number(user.id),
      pmid: Number(user.pmid),
      userName: user.email || user.phone,
      userType: 'delivery_boy',
    },
  });

  const workSummary = await getWorkHoursSummary(user.id);

  res.json({
    status: 'true',
    message: 'Login successful',
    token: session.token,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresIn,
    shiftEndsAt: computeShiftEndsAt(),
    partner: {
      id: user.id,
      pmid: user.pmid,
      fullName: user.full_name,
      email: user.email || '',
      phone: user.phone || '',
      vehicleType: user.vehicle_type || 'bike',
      vehicleNumber: user.vehicle_number || '',
      licenseNumber: user.license_number || '',
      isAvailable: Boolean(user.is_available),
      hubName: user.hub_name || 'ZzOON Hub',
      hubAddress: user.hub_address || '',
      hubPhone: user.hub_phone || '',
      totalDeliveries: Number(user.total_deliveries || 0),
      joinedDate: user.created_at,
      ...workSummary,
    },
  });
}));

// ---- Auth: New Delivery Partner Registration -----------------------------------------------
router.post('/api/delivery/auth/register', authLimiter, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const b = req.body || {};
  const fullName = String(b.fullName || '').trim();
  const phone = sms.normaliseMobile(b.phone);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const emailVerifiedToken = String(b.emailVerifiedToken || '').trim();
  const vehicleType = String(b.vehicleType || 'bike').trim().toLowerCase();
  const vehicleNumber = String(b.vehicleNumber || '').trim();
  const licenseNumber = String(b.licenseNumber || '').trim();
  const pmid = Number(b.pmid || 1);

  if (!fullName) {
    return res.status(400).json({ status: 'false', message: 'Full name is required' });
  }
  if (!phone) {
    return res.status(400).json({ status: 'false', message: 'Please enter a valid 10-digit mobile number' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ status: 'false', message: 'Please enter a valid email address' });
  }
  if (password.length < 6 || password.length > 128) {
    return res.status(400).json({ status: 'false', message: 'Password must be between 6 and 128 characters' });
  }
  if (!checkEmailVerifiedToken(emailVerifiedToken, email, 'signup')) {
    return res.status(400).json({
      status: 'false',
      code: 'EMAIL_VERIFICATION_REQUIRED',
      message: 'Please verify your email address with the 6-digit code first.',
    });
  }

  const existing = await db.queryOne(
    DB,
    `SELECT id FROM dbo.commerza_partner_staff
     WHERE (NULLIF(@email, '') IS NOT NULL AND lower(email) = @email)
        OR (NULLIF(@phone, '') IS NOT NULL AND phone = @phone)
     LIMIT 1`,
    { email, phone }
  );
  if (existing) {
    return res.status(409).json({ status: 'false', message: 'A delivery partner with this email or phone already exists' });
  }

  const rawScope = String(req.body?.riderScope || '').trim().toLowerCase();
  const riderScope = ['partner', 'franchise', 'part_time'].includes(rawScope)
    ? rawScope
    : (req.body?.franchiseId ? 'franchise' : (req.body?.pmid ? 'partner' : 'part_time'));
  const franchiseId = req.body?.franchiseId ? parseInt(req.body.franchiseId, 10) || null : null;
  let requestedPincode = String(req.body?.pincode || '').trim();
  if (!requestedPincode) {
    if (riderScope === 'partner') {
      requestedPincode = String(await db.scalar(DB, 'SELECT COALESCE(pincode, \'\') FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid }) || '').trim();
    } else if (riderScope === 'franchise' && franchiseId) {
      requestedPincode = String(await db.scalar(
        DB,
        `SELECT COALESCE(NULLIF(TRIM(f.pincode), ''), (SELECT fp.pincode FROM dbo.commerza_franchise_pincodes fp WHERE fp.franchise_id = f.id AND fp.is_active = TRUE LIMIT 1), '')
         FROM dbo.commerza_franchises f WHERE f.id = @fid LIMIT 1`,
        { fid: franchiseId }
      ) || '').trim();
    } else if (riderScope === 'part_time') {
      requestedPincode = '676552';
    }
  }
  if (!/^\d{6}$/.test(requestedPincode)) {
    return res.status(400).json({ status: 'false', message: 'Delivery pincode (6 digits) is required' });
  }
  const pwHash = hashStaffPassword(password);
  const created = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_partner_staff (
       pmid, full_name, email, phone, password, role, user_type,
       vehicle_type, vehicle_number, license_number, rider_scope, franchise_id, pincode, is_available, is_active
     ) VALUES (
       @pmid, @fullName, @email, @phone, @pwHash, 'delivery_boy', 'delivery_boy',
       @vehicleType, @vehicleNumber, @licenseNumber, @riderScope, @franchiseId,
       @requestedPincode,
       FALSE, TRUE
     ) RETURNING id, pmid, full_name, email, phone, vehicle_type, vehicle_number, license_number, rider_scope, franchise_id, pincode, is_available, created_at`,
    { pmid, fullName, email, phone, pwHash, vehicleType, vehicleNumber, licenseNumber, riderScope, franchiseId, requestedPincode }
  );

  const hub = await db.queryOne(
    DB,
    'SELECT companyname AS hub_name, address AS hub_address, mobileno AS hub_phone FROM portal_master WHERE pmid = @pmid LIMIT 1',
    { pmid }
  );

  const session = await createSession({
    userType: 'delivery_boy',
    subjectId: Number(created.id),
    subjectKey: created.email || created.phone || String(created.id),
    payload: {
      uid: Number(created.id),
      pmid: Number(created.pmid),
      userName: created.email || created.phone,
      userType: 'delivery_boy',
    },
  });

  const workSummary = await getWorkHoursSummary(created.id);
  const emailed = await orderEmails.sendDeliveryPartnerWelcomeEmail({
    email,
    name: fullName,
    phone,
    hubName: hub?.hub_name || 'ZzOON Hub',
    vehicleType,
    vehicleNumber,
  });

  res.status(201).json({
    status: 'true',
    message: 'Registration successful',
    emailed,
    token: session.token,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresIn,
    partner: {
      id: created.id,
      pmid: created.pmid,
      fullName: created.full_name,
      email: created.email || '',
      phone: created.phone || '',
      vehicleType: created.vehicle_type || 'bike',
      vehicleNumber: created.vehicle_number || '',
      licenseNumber: created.license_number || '',
      isAvailable: false,
      hubName: hub?.hub_name || 'ZzOON Hub',
      hubAddress: hub?.hub_address || '',
      hubPhone: hub?.hub_phone || '',
      totalDeliveries: 0,
      joinedDate: created.created_at,
      ...workSummary,
    },
  });
}));

// ---- Auth: Forgot Password / Email OTP / Reset Password ------------------------------------
router.post('/api/delivery/auth/forgot-password', authLimiter, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const target = await resolveResetTarget(req, res);
  if (!target) return;

  const result = await sendEmailOtpFor(target.email, 'reset', { name: target.user.full_name, ip: req.ip });
  if (!result.ok) {
    return res.status(result.statusCode || 400).json({ status: 'false', message: result.message });
  }
  const emailHint = maskEmail(target.email);
  const body = {
    status: 'true',
    message: `We've emailed a 6-digit password reset code to ${emailHint}. It is valid for ${result.expiresInMinutes} minutes.`,
    emailHint,
    expiresInMinutes: result.expiresInMinutes,
    emailed: result.emailed,
  };
  if (result.Otp) body.Otp = result.Otp;
  res.json(body);
}));

router.post('/api/delivery/auth/verify-reset-otp', authLimiter, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const target = await resolveResetTarget(req, res);
  if (!target) return;

  const otp = String(req.body?.otp || req.body?.code || req.body?.Otp || '').trim();
  const result = await verifyEmailOtpFor(target.email, otp, 'reset');
  if (!result.ok) {
    return res.status(400).json({ status: 'false', message: result.message });
  }
  res.json({
    status: 'true',
    message: result.message,
    emailVerifiedToken: result.emailVerifiedToken,
    emailHint: maskEmail(target.email),
  });
}));

router.post('/api/delivery/auth/reset-password', authLimiter, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const target = await resolveResetTarget(req, res);
  if (!target) return;

  const b = req.body || {};
  const newPassword = String(b.newPassword || b.password || '');
  if (newPassword.length < 6 || newPassword.length > 128) {
    return res.status(400).json({ status: 'false', message: 'Password must be between 6 and 128 characters.' });
  }

  const token = String(b.emailVerifiedToken || '').trim();
  const rawOtp = String(b.otp || b.code || b.Otp || '').trim();
  if (token) {
    if (!checkEmailVerifiedToken(token, target.email, 'reset')) {
      return res.status(400).json({ status: 'false', message: 'Your email verification session expired. Please verify the code again.' });
    }
  } else if (rawOtp) {
    const verified = await verifyEmailOtpFor(target.email, rawOtp, 'reset');
    if (!verified.ok) {
      return res.status(400).json({ status: 'false', message: verified.message });
    }
  } else {
    return res.status(400).json({ status: 'false', message: 'Email OTP verification is required to reset your password.' });
  }

  const pwHash = hashStaffPassword(newPassword);
  await db.exec(
    DB,
    'UPDATE dbo.commerza_partner_staff SET password = @pwHash WHERE id = @uid',
    { uid: Number(target.user.id), pwHash }
  );
  await ensureRefreshTokenTable();
  await db.exec(
    DB,
    `UPDATE dbo.commerza_refresh_tokens
     SET revoked_at = NOW()
     WHERE user_type = 'delivery_boy' AND subject_id = @uid AND revoked_at IS NULL`,
    { uid: Number(target.user.id) }
  );

  const emailed = await orderEmails.sendDeliveryPartnerPasswordResetConfirmEmail({
    email: target.email,
    name: target.user.full_name,
  });

  res.json({
    status: 'true',
    message: 'Your password has been reset. Please sign in with your new password.',
    emailed,
  });
}));

router.post('/api/delivery/auth/refresh', asyncHandler(async (req, res) => {
  const rawToken = (req.body && (req.body.refreshToken || req.body.RefreshToken)) || '';
  const result = await rotateSession(rawToken, 'delivery_boy', async (t, row) => {
    const p = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : (row.payload_json || {});
    const uid = Number(p.uid || row.subject_id || 0);
    if (!uid) return 'Invalid delivery session.';
    const u = await t.queryOne('SELECT is_active FROM dbo.commerza_partner_staff WHERE id = @uid LIMIT 1', { uid });
    if (!u || u.is_active === false) return 'Account is inactive.';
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

router.post('/api/delivery/auth/logout', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  if (req.user?.sid) {
    await revokeSession(req.user.sid).catch(() => {});
  }
  await db.exec(
    DB,
    `UPDATE dbo.commerza_delivery_work_sessions
     SET ended_at = NOW(),
         duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
     WHERE uid = @uid AND ended_at IS NULL`,
    { uid: req.user.uid }
  );
  await db.exec(
    DB,
    'UPDATE dbo.commerza_partner_staff SET is_available = FALSE WHERE id = @uid',
    { uid: req.user.uid }
  );
  await revokeSession(req.user?.sid);
  res.json({ status: 'true', message: 'Signed out' });
}));

// ---- Profile & Availability ----------------------------------------------------------------
router.get('/api/delivery/profile', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const user = await db.queryOne(
    DB,
    `SELECT u.id, u.pmid, u.full_name, u.email, u.phone, u.vehicle_type, u.vehicle_number,
            u.license_number, u.is_available, u.is_active, u.created_at,
            pm.companyname AS hub_name, pm.address AS hub_address, pm.mobileno AS hub_phone,
            (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.assigned_delivery_user_id = u.id AND o.fulfillment_status = 'delivered') AS total_deliveries
     FROM dbo.commerza_partner_staff u
     LEFT JOIN portal_master pm ON pm.pmid = u.pmid
     WHERE u.id = @uid LIMIT 1`,
    { uid: req.user.uid }
  );
  if (!user) return res.status(404).json({ status: 'false', message: 'Partner not found' });
  const workSummary = await getWorkHoursSummary(user.id);
  res.json({
    status: 'true',
    data: {
      id: user.id,
      pmid: user.pmid,
      fullName: user.full_name,
      email: user.email || '',
      phone: user.phone || '',
      vehicleType: user.vehicle_type || 'bike',
      vehicleNumber: user.vehicle_number || '',
      licenseNumber: user.license_number || '',
      isAvailable: Boolean(user.is_available),
      hubName: user.hub_name || 'ZzOON Hub',
      hubAddress: user.hub_address || '',
      hubPhone: user.hub_phone || '',
      totalDeliveries: Number(user.total_deliveries || 0),
      joinedDate: user.created_at,
      ...workSummary,
    },
  });
}));

router.patch('/api/delivery/profile', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const uid = Number(req.user.uid);
  const current = await db.queryOne(
    DB,
    `SELECT id, pmid, full_name, email, phone, vehicle_type, vehicle_number, license_number, is_available, created_at
     FROM dbo.commerza_partner_staff WHERE id = @uid LIMIT 1`,
    { uid }
  );
  if (!current) return res.status(404).json({ status: 'false', message: 'Partner not found' });

  const b = req.body || {};
  const fullName = String(b.fullName !== undefined ? b.fullName : current.full_name).trim();
  const currentEmail = String(current.email || '').trim().toLowerCase();
  const nextEmail = b.email !== undefined ? String(b.email || '').trim().toLowerCase() : currentEmail;
  const rawPhone = b.phone !== undefined ? String(b.phone || '').trim() : String(current.phone || '').trim();
  const nextPhone = rawPhone ? sms.normaliseMobile(rawPhone) : '';

  if (!fullName) {
    return res.status(400).json({ status: 'false', message: 'Full name is required' });
  }
  if (rawPhone && !nextPhone) {
    return res.status(400).json({ status: 'false', message: 'Please enter a valid 10-digit mobile number' });
  }

  const emailChanged = Boolean(nextEmail !== currentEmail);
  if (b.email !== undefined) {
    if (!isValidEmail(nextEmail)) {
      return res.status(400).json({ status: 'false', message: 'Please enter a valid email address' });
    }
    if (emailChanged) {
      const token = String(b.emailVerifiedToken || '').trim();
      if (!checkEmailVerifiedToken(token, nextEmail, 'verify')) {
        return res.status(400).json({
          status: 'false',
          code: 'EMAIL_VERIFICATION_REQUIRED',
          message: 'Please verify your new email address with the 6-digit code first.',
        });
      }
    }
  }

  const dup = await db.queryOne(
    DB,
    `SELECT id, email, phone FROM dbo.commerza_partner_staff
     WHERE id <> @uid
       AND ((NULLIF(@email, '') IS NOT NULL AND lower(email) = @email)
         OR (NULLIF(@phone, '') IS NOT NULL AND phone = @phone))
     LIMIT 1`,
    { uid, email: nextEmail, phone: nextPhone }
  );
  if (dup) {
    const emailConflict = nextEmail && String(dup.email || '').toLowerCase() === nextEmail;
    return res.status(409).json({
      status: 'false',
      message: emailConflict
        ? 'Another delivery partner account already uses this email address.'
        : 'Another delivery partner account already uses this mobile number.',
    });
  }

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_partner_staff
     SET full_name = @fullName,
         email = @nextEmail,
         phone = @nextPhone
     WHERE id = @uid
     RETURNING id, pmid, full_name, email, phone, vehicle_type, vehicle_number, license_number, is_available, created_at`,
    { uid, fullName, nextEmail, nextPhone }
  );

  let emailed = false;
  if (emailChanged) {
    emailed = await orderEmails.sendDeliveryPartnerProfileEmailUpdated({
      email: nextEmail,
      previousEmail: currentEmail,
      name: updated.full_name,
      phone: updated.phone || '',
    });
  }

  res.json({
    status: 'true',
    message: 'Personal profile information updated',
    emailed,
    data: {
      id: updated.id,
      pmid: updated.pmid,
      fullName: updated.full_name,
      email: updated.email || '',
      phone: updated.phone || '',
      vehicleType: updated.vehicle_type || 'bike',
      vehicleNumber: updated.vehicle_number || '',
      licenseNumber: updated.license_number || '',
      isAvailable: Boolean(updated.is_available),
      joinedDate: updated.created_at,
    },
  });
}));

router.patch('/api/delivery/availability', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const uid = req.user.uid;
  const pmid = Number(req.user.pmid || 1);
  const isAvailable = Boolean(req.body?.isAvailable);

  if (isAvailable) {
    const existingOpen = await db.queryOne(
      DB,
      'SELECT id FROM dbo.commerza_delivery_work_sessions WHERE uid = @uid AND ended_at IS NULL LIMIT 1',
      { uid }
    );
    if (!existingOpen) {
      await db.exec(
        DB,
        `INSERT INTO dbo.commerza_delivery_work_sessions (uid, pmid, started_at, work_date)
         VALUES (@uid, @pmid, NOW(), CURRENT_DATE)`,
        { uid, pmid }
      );
    }
  } else {
    await db.exec(
      DB,
      `UPDATE dbo.commerza_delivery_work_sessions
       SET ended_at = NOW(),
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
       WHERE uid = @uid AND ended_at IS NULL`,
      { uid }
    );
  }

  await db.exec(
    DB,
    'UPDATE dbo.commerza_partner_staff SET is_available = @avail WHERE id = @uid',
    { avail: isAvailable, uid }
  );

  const workSummary = await getWorkHoursSummary(uid);
  res.json({ status: 'true', isAvailable, data: workSummary });
}));

router.get('/api/delivery/work-hours', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const uid = req.user.uid;
  const workSummary = await getWorkHoursSummary(uid);
  const sessions = await db.query(
    DB,
    `SELECT id, started_at, ended_at, duration_seconds, work_date
     FROM dbo.commerza_delivery_work_sessions
     WHERE uid = @uid
     ORDER BY id DESC
     LIMIT 30`,
    { uid }
  );
  res.json({
    status: 'true',
    data: {
      ...workSummary,
      sessions,
    },
  });
}));

// ---- Live GPS Location Update --------------------------------------------------------------
router.post('/api/delivery/location', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const lat = Number(req.body?.latitude);
  const lng = Number(req.body?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ status: 'false', message: 'Valid latitude and longitude are required' });
  }
  await db.exec(
    DB,
    `UPDATE dbo.commerza_partner_staff
     SET current_latitude = @lat, current_longitude = @lng, location_updated_at = NOW()
     WHERE id = @uid`,
    { lat, lng, uid: req.user.uid }
  );
  const activeOrders = await db.query(
    DB,
    `SELECT id, order_number, pmid
     FROM dbo.commerza_orders
     WHERE assigned_delivery_user_id = @uid
       AND fulfillment_status IN ('accepted', 'preparing', 'out_for_delivery')`,
    { uid: req.user.uid }
  );
  const updatedAt = new Date().toISOString();
  for (const ord of activeOrders) {
    emitShopOrderEvent(ord.pmid, 'rider_location', {
      orderId: ord.id,
      orderNumber: ord.order_number,
      riderId: req.user.uid,
      latitude: lat,
      longitude: lng,
      updatedAt,
    });
  }
  res.json({ status: 'true', latitude: lat, longitude: lng });
}));

// ---- Road Route Proxy (OSRM + OSM.DE fallback for reliable mobile navigation) -------------
router.get('/api/delivery/route', ...guard, asyncHandler(async (req, res) => {
  const startLat = Number(req.query.startLat);
  const startLng = Number(req.query.startLng);
  const endLat = Number(req.query.endLat);
  const endLng = Number(req.query.endLng);
  if (![startLat, startLng, endLat, endLng].every(Number.isFinite)) {
    return res.status(400).json({ status: 'false', message: 'Valid start/end coordinates are required' });
  }

  const coordsParts = [`${startLng},${startLat}`];
  const rawWaypoints = String(req.query.waypoints || '').trim();
  if (rawWaypoints) {
    for (const seg of rawWaypoints.split('|')) {
      const [wLat, wLng] = seg.split(',').map(Number);
      if (Number.isFinite(wLat) && Number.isFinite(wLng)) {
        coordsParts.push(`${wLng},${wLat}`);
      }
    }
  }
  coordsParts.push(`${endLng},${endLat}`);
  const coords = coordsParts.join(';');
  const urls = [
    `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=true`,
    `https://routing.openstreetmap.de/routed-car/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=true`,
  ];

  for (const url of urls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const r = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!r.ok) continue;
      const data = await r.json();
      const route = Array.isArray(data?.routes) ? data.routes[0] : null;
      const rawCoords = route?.geometry?.coordinates;
      if (!Array.isArray(rawCoords) || rawCoords.length === 0) continue;

      let instruction = 'Follow highlighted street route';
      const firstStep = route?.legs?.[0]?.steps?.[0];
      if (firstStep) {
        const name = String(firstStep.name || '').trim();
        const mod = String(firstStep.maneuver?.modifier || 'ahead').trim();
        if (name) instruction = `Head ${mod} on ${name}`;
      }

      return res.json({
        status: 'true',
        data: {
          distanceMeters: Number(route.distance || 0),
          durationSeconds: Math.round(Number(route.duration || 0)),
          instruction,
          points: rawCoords.map((c) => [Number(c[1]), Number(c[0])]),
        },
      });
    } catch (_) {
      // try next routing mirror
    }
  }

  return res.status(502).json({ status: 'false', message: 'Routing service unavailable' });
}));

// ---- Earnings Summary & Cash Collection Management from DB ---------------------------------
router.get('/api/delivery/earnings', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const uid = Number(req.user.uid);
  const stats = await db.queryOne(
    DB,
    `SELECT
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' AND updated_at::date = CURRENT_DATE THEN delivery_fee ELSE 0 END), 0)::numeric(12,2) AS today_earnings,
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' AND updated_at >= NOW() - INTERVAL '7 days' THEN delivery_fee ELSE 0 END), 0)::numeric(12,2) AS weekly_earnings,
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' AND updated_at >= NOW() - INTERVAL '30 days' THEN delivery_fee ELSE 0 END), 0)::numeric(12,2) AS monthly_earnings,
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' THEN delivery_fee ELSE 0 END), 0)::numeric(12,2) AS total_earnings,
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' AND (
         upper(COALESCE(NULLIF(payment_mode, ''), CASE WHEN lower(COALESCE(payment_status, '')) = 'paid' THEN 'PREPAID' ELSE 'COD' END)) = 'COD'
       ) THEN delivery_fee ELSE 0 END), 0)::numeric(12,2) AS cod_earnings,
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' AND (
         upper(COALESCE(NULLIF(payment_mode, ''), CASE WHEN lower(COALESCE(payment_status, '')) = 'paid' THEN 'PREPAID' ELSE 'COD' END)) <> 'COD'
       ) THEN delivery_fee ELSE 0 END), 0)::numeric(12,2) AS prepaid_earnings,
       COALESCE(SUM(CASE WHEN fulfillment_status = 'delivered' AND (
         cod_collected = TRUE OR lower(COALESCE(payment_status, '')) = 'cod_paid'
       ) THEN COALESCE(NULLIF(cod_collected_amount, 0), total_amount) ELSE 0 END), 0)::numeric(12,2) AS total_cod_collected,
       COUNT(*) FILTER (WHERE fulfillment_status = 'delivered' AND updated_at::date = CURRENT_DATE)::int AS today_deliveries,
       COUNT(*) FILTER (WHERE fulfillment_status = 'delivered')::int AS total_deliveries
     FROM dbo.commerza_orders
     WHERE assigned_delivery_user_id = @uid`,
    { uid }
  );

  const deposits = await db.query(
    DB,
    `SELECT id, amount, hub_name, receiver_name, receipt_number, status, created_at
     FROM dbo.commerza_delivery_cash_deposits
     WHERE uid = @uid
     ORDER BY id DESC
     LIMIT 30`,
    { uid }
  );

  const payouts = await db.query(
    DB,
    `SELECT id, amount, method, destination_account, reference_number, status, created_at
     FROM dbo.commerza_delivery_payouts
     WHERE uid = @uid
     ORDER BY id DESC
     LIMIT 30`,
    { uid }
  );

  const orderRows = await db.query(
    DB,
    `SELECT id, order_number, customer_name, total_amount, delivery_fee,
            payment_status, payment_mode, cod_collected, cod_collected_amount, updated_at
     FROM dbo.commerza_orders
     WHERE assigned_delivery_user_id = @uid AND fulfillment_status = 'delivered'
     ORDER BY updated_at DESC, id DESC
     LIMIT 40`,
    { uid }
  );

  const weeklyRows = await db.query(
    DB,
    `SELECT updated_at::date AS day,
            COUNT(*)::int AS orders_completed,
            COALESCE(SUM(delivery_fee), 0)::numeric(12,2) AS total_amount
     FROM dbo.commerza_orders
     WHERE assigned_delivery_user_id = @uid
       AND fulfillment_status = 'delivered'
       AND updated_at >= CURRENT_DATE - INTERVAL '6 days'
     GROUP BY updated_at::date
     ORDER BY day ASC`,
    { uid }
  );

  const totalEarnings = Number(stats?.total_earnings || 0);
  const totalCodCollected = Number(stats?.total_cod_collected || 0);
  const totalCodDeposited = deposits.reduce((sum, d) => sum + Number(d.amount || 0), 0);
  const totalWithdrawn = payouts.reduce((sum, p) => sum + Number(p.amount || 0), 0);

  const formattedOrders = orderRows.map((r) => {
    const mode = String(
      r.payment_mode ||
      (String(r.payment_status || '').toLowerCase() === 'paid' ? 'PREPAID' : 'COD')
    ).toUpperCase();
    const isCodCollected =
      Boolean(r.cod_collected) || String(r.payment_status || '').toLowerCase() === 'cod_paid';
    const collectedAmt = isCodCollected
      ? Number(r.cod_collected_amount || r.total_amount || 0)
      : 0;
    return {
      orderId: String(r.id),
      orderNumber: r.order_number || `CMZ-${r.id}`,
      customerName: r.customer_name || 'Customer',
      orderAmount: Number(r.total_amount || 0),
      deliveryFee: Number(r.delivery_fee || 0),
      paymentMode: mode,
      codCollected: isCodCollected,
      collectedAmount: collectedAmt,
      deliveredAt: r.updated_at,
    };
  });

  const balances = await riderLedger.getRiderBalances(uid).catch(() => null);
  const ledgerOrders = await db.query(
    DB,
    `SELECT assignment_id, order_number, delivery_type, base_paise, extra_delivery_paise, pickup_travel_paise,
            waiting_paise, extra_stops_paise, incentive_paise, return_paise, tip_paise, final_paise,
            assignment_state, earnings_status, created_at
     FROM dbo.rider_order_earnings
     WHERE rider_id = @uid
     ORDER BY id DESC LIMIT 40`,
    { uid }
  ).catch(() => []);

  res.json({
    status: 'true',
    data: {
      todayEarnings: Number(stats?.today_earnings || 0),
      weeklyEarnings: Number(stats?.weekly_earnings || 0),
      monthlyEarnings: Number(stats?.monthly_earnings || 0),
      availableWalletBalance: balances
        ? Number((balances.availablePaise / 100).toFixed(2))
        : Number(Math.max(0, totalEarnings - totalWithdrawn).toFixed(2)),
      ledgerAvailableBalance: balances ? Number((balances.availablePaise / 100).toFixed(2)) : 0,
      reservedBalance: balances ? Number((balances.reservedPaise / 100).toFixed(2)) : 0,
      pendingVerificationBalance: balances ? Number((balances.pendingVerificationPaise / 100).toFixed(2)) : 0,
      heldBalance: balances ? Number((balances.heldPaise / 100).toFixed(2)) : 0,
      codOutstanding: balances ? Number((balances.codOutstandingPaise / 100).toFixed(2)) : Number(Math.max(0, totalCodCollected - totalCodDeposited).toFixed(2)),
      codThreshold: balances ? Number((balances.codThresholdPaise / 100).toFixed(2)) : 5000,
      codBlocked: Boolean(balances?.codBlocked),
      minWithdrawal: balances ? Number((balances.minWithdrawalPaise / 100).toFixed(2)) : 100,
      earningsBreakdown: ledgerOrders.map((e) => ({
        assignmentId: Number(e.assignment_id),
        orderNumber: e.order_number,
        deliveryType: e.delivery_type,
        baseAmount: Number(e.base_paise) / 100,
        extraDeliveryAmount: Number(e.extra_delivery_paise) / 100,
        pickupTravelAmount: Number(e.pickup_travel_paise) / 100,
        waitingAmount: Number(e.waiting_paise) / 100,
        extraStopsAmount: Number(e.extra_stops_paise) / 100,
        incentiveAmount: Number(e.incentive_paise) / 100,
        returnAmount: Number(e.return_paise) / 100,
        tipAmount: Number(e.tip_paise) / 100,
        finalAmount: Number(e.final_paise) / 100,
        state: e.assignment_state,
        status: e.earnings_status,
        createdAt: e.created_at,
      })),
      codEarnings: Number(stats?.cod_earnings || 0),
      prepaidEarnings: Number(stats?.prepaid_earnings || 0),
      totalCodCollected,
      totalCodDeposited: Number(totalCodDeposited.toFixed(2)),
      totalCodInHand: Number(Math.max(0, totalCodCollected - totalCodDeposited).toFixed(2)),
      todayDeliveries: Number(stats?.today_deliveries || 0),
      todayDistanceKm: Number((Number(stats?.today_deliveries || 0) * 3.2).toFixed(1)),
      weeklyBreakdown: weeklyRows.map((w) => ({
        date: w.day,
        ordersCompleted: Number(w.orders_completed || 0),
        totalAmount: Number(w.total_amount || 0),
        baseEarnings: Number(w.total_amount || 0),
        distanceBonus: 0,
        incentives: 0,
        tips: 0,
        totalDistanceKm: Number((Number(w.orders_completed || 0) * 3.2).toFixed(1)),
      })),
      earningOrders: formattedOrders,
      codCollections: formattedOrders.filter((o) => o.codCollected && o.collectedAmount > 0),
      cashDeposits: deposits.map((d) => ({
        id: String(d.id),
        amount: Number(d.amount || 0),
        date: d.created_at,
        hubName: d.hub_name || 'Assigned Hub',
        receiverName: d.receiver_name || 'Hub Cashier',
        status: d.status || 'Verified',
        receiptNumber: d.receipt_number || `RCPT-${d.id}`,
      })),
      payoutHistory: payouts.map((p) => ({
        id: String(p.id),
        amount: Number(p.amount || 0),
        date: p.created_at,
        status: p.status || 'pending',
        method: p.method || 'UPI',
        destinationAccount: p.destination_account || '',
        referenceNumber: p.reference_number || `REF-${p.id}`,
      })),
    },
  });
}));

router.post('/api/delivery/wallet/deposit-cash', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const uid = Number(req.user.uid);
  const pmid = Number(req.user.pmid || 1);
  const amount = Number(req.body?.amount || 0);
  const hubName = String(req.body?.hubName || 'Assigned Hub').trim();
  const receiverName = String(req.body?.receiverName || 'Hub Cashier').trim();

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ status: 'false', message: 'Valid deposit amount is required' });
  }

  const receiptNumber = `RCPT-${Date.now().toString().slice(-6)}`;
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_delivery_cash_deposits
       (uid, pmid, amount, hub_name, receiver_name, receipt_number, status)
     VALUES
       (@uid, @pmid, @amount, @hubName, @receiverName, @receiptNumber, 'Verified')
     RETURNING *`,
    { uid, pmid, amount, hubName, receiverName, receiptNumber }
  );

  await riderLedger.recordCodEvent({
    riderId: uid,
    collectingEntityId: pmid,
    eventType: 'REMITTED',
    signedPaise: -Math.round(amount * 100),
    receiptRef: receiptNumber,
    verifiedBy: receiverName,
    status: 'Verified',
  }).catch(() => {});

  res.status(201).json({
    status: 'true',
    data: {
      id: String(row.id),
      amount: Number(row.amount),
      date: row.created_at,
      hubName: row.hub_name,
      receiverName: row.receiver_name,
      status: row.status,
      receiptNumber: row.receipt_number,
    },
  });
}));

router.post('/api/delivery/wallet/withdraw', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const uid = Number(req.user.uid);
  const amount = Number(req.body?.amount || 0);
  const method = String(req.body?.method || 'UPI').trim();
  const destination = String(req.body?.destination || '').trim();

  if (!Number.isFinite(amount) || amount < 100) {
    return res.status(400).json({ status: 'false', message: 'Minimum withdrawal amount is ₹100' });
  }

  const referenceNumber = `REF-${Date.now().toString().slice(-6)}`;
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_delivery_payouts
       (uid, amount, method, destination_account, reference_number, status)
     VALUES
       (@uid, @amount, @method, @destination, @referenceNumber, 'pending')
     RETURNING *`,
    { uid, amount, method, destination, referenceNumber }
  );

  res.status(201).json({
    status: 'true',
    data: {
      id: String(row.id),
      amount: Number(row.amount),
      date: row.created_at,
      status: row.status,
      method: row.method,
      destinationAccount: row.destination_account,
      referenceNumber: row.reference_number,
    },
  });
}));

// ---- Orders: Active, Incoming, History, Status & Completion --------------------------------
const ORDER_SELECT = `
  SELECT o.*,
         COALESCE(w.latitude, sd.latitude) AS shop_latitude,
         COALESCE(w.longitude, sd.longitude) AS shop_longitude,
         pm.companyname AS shop_name,
         COALESCE(NULLIF(w.address, ''), pm.address) AS shop_address,
         COALESCE(NULLIF(w.pincode, ''), pm.pincode) AS shop_pincode,
         pm.mobileno AS shop_phone,
         ca.shortaddress AS ca_shortaddress, ca.landmark AS ca_landmark, ca.cityname AS ca_cityname, ca.pincode AS ca_pincode
  FROM dbo.commerza_orders o
  LEFT JOIN portal_master pm ON pm.pmid = o.pmid
  LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = o.pmid
  LEFT JOIN LATERAL (
    SELECT latitude, longitude, address, pincode
    FROM dbo.commerza_warehouses wh
    WHERE wh.pmid = o.pmid AND wh.is_active = TRUE
    ORDER BY wh.is_primary DESC, wh.id ASC
    LIMIT 1
  ) w ON TRUE
  LEFT JOIN LATERAL (
    SELECT shortaddress, landmark, cityname, pincode
    FROM dbo.ims_customeraddress ca
    WHERE (lower(ca.email1) = lower(o.customer_email) OR ca.phoneno1 = o.customer_phone)
      AND ca.isactive = TRUE
    ORDER BY ca.isdefault DESC, ca.id DESC
    LIMIT 1
  ) ca ON TRUE
`;

async function formatOrderWithStops(row) {
  if (!row) return null;
  const formatted = formatOrderForApp(row);
  const parentNo = String(row.parent_order_number || row.order_number || '').trim();
  if (!parentNo) return formatted;
  const siblings = await db.query(
    DB,
    `${ORDER_SELECT}
     WHERE COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) = @parentNo
       AND lower(COALESCE(o.delivery_method, '')) = 'local'
       AND lower(COALESCE(o.fulfillment_status, '')) <> 'cancelled'
     ORDER BY o.id ASC`,
    { parentNo }
  );
  if (siblings.length <= 1) {
    formatted.isMultiStore = false;
    formatted.totalStops = 1;
    formatted.pickupStops = [{
      orderId: formatted.id,
      orderNumber: formatted.orderNumber,
      pmid: formatted.merchant.id,
      shopName: formatted.merchant.shopName,
      shopPhone: formatted.merchant.phone,
      shopAddress: formatted.merchant.address,
      latitude: formatted.merchant.latitude,
      longitude: formatted.merchant.longitude,
      pickupOtp: formatted.pickupOtp,
      pickupVerifiedAt: row.pickup_verified_at || null,
      fulfillmentStatus: row.fulfillment_status,
      deliveryFee: Number(row.delivery_fee || 0),
      items: formatted.items,
    }];
    return formatted;
  }

  formatted.isMultiStore = true;
  formatted.totalStops = siblings.length;
  formatted.orderNumber = parentNo;
  formatted.estimatedEarnings = Number(
    siblings.reduce((sum, s) => sum + Number(s.delivery_fee || 0), 0).toFixed(2)
  );
  formatted.totalAmount = Number(
    siblings.reduce((sum, s) => sum + Number(s.total_amount || 0), 0).toFixed(2)
  );
  formatted.pickupStops = siblings.map((s) => {
    const sf = formatOrderForApp(s);
    return {
      orderId: sf.id,
      orderNumber: sf.orderNumber,
      pmid: sf.merchant.id,
      shopName: sf.merchant.shopName,
      shopPhone: sf.merchant.phone,
      shopAddress: sf.merchant.address,
      latitude: sf.merchant.latitude,
      longitude: sf.merchant.longitude,
      pickupOtp: sf.pickupOtp,
      pickupVerifiedAt: s.pickup_verified_at || null,
      fulfillmentStatus: s.fulfillment_status,
      deliveryFee: Number(s.delivery_fee || 0),
      items: sf.items,
    };
  });
  formatted.items = formatted.pickupStops.flatMap((stop) => stop.items);
  return formatted;
}

router.get('/api/delivery/orders/active', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const pmid = Number(req.user.pmid);
  const row = await db.queryOne(
    DB,
    `${ORDER_SELECT}
     WHERE o.delivery_method = 'local'
       AND o.assigned_delivery_user_id = @uid
       AND o.fulfillment_status IN ('accepted', 'preparing', 'out_for_delivery')
     ORDER BY o.assigned_at DESC NULLS LAST, o.id ASC
     LIMIT 1`,
    { uid: req.user.uid, pmid }
  );
  res.json({ status: 'true', data: await formatOrderWithStops(row) });
}));

async function fetchRiderDispatchContext(uid) {
  return db.queryOne(
    DB,
    `SELECT u.current_latitude, u.current_longitude,
            COALESCE(u.rider_scope, 'partner') AS rider_scope,
            u.franchise_id,
            COALESCE(TRIM(u.pincode), '') AS raw_pincode,
            COALESCE(TRIM(pm.pincode), '') AS partner_shop_pincode,
            COALESCE(TRIM(f.pincode), '') AS franchise_primary_pincode,
            ARRAY(
              SELECT fp.pincode FROM dbo.commerza_franchise_pincodes fp
              WHERE fp.franchise_id = u.franchise_id AND fp.is_active = TRUE
            ) AS franchise_extra_pincodes
     FROM dbo.commerza_partner_staff u
     LEFT JOIN portal_master pm ON pm.pmid = u.pmid
     LEFT JOIN dbo.commerza_franchises f ON f.id = u.franchise_id
     WHERE u.id = @uid LIMIT 1`,
    { uid }
  );
}

function buildNearbyOrderFilter(rider) {
  const notifiedClause = `EXISTS (SELECT 1 FROM dbo.commerza_delivery_notifications dn WHERE dn.order_id = o.id AND dn.uid = @uid)`;
  const riderScope = String(rider?.rider_scope || 'partner').toLowerCase();
  const riderPincodes = getRiderEffectivePincodes(rider || {});
  const franchiseId = rider?.franchise_id != null ? Number(rider.franchise_id) : null;
  const hasRiderCoords = rider?.current_latitude != null && rider?.current_longitude != null;

  const shopPincodeExpr = `COALESCE(NULLIF(TRIM(w.pincode), ''), NULLIF(TRIM(pm.pincode), ''), NULLIF(TRIM(o.delivery_pincode), ''), '')`;
  const pincodeMatchClause = riderPincodes.length > 0
    ? `(${shopPincodeExpr} = ANY(@riderPincodes::text[]))`
    : 'FALSE';

  // Both active partner riders and franchise riders in the same pincode get immediate equal access
  // (no partner priority delay). Part-time riders only see orders once escalated to tier >= 3
  // (after 1 minute or when all notified shop/franchise riders decline).
  const isPartTimeScope = riderScope === 'part_time' || riderScope === 'network';
  let scopeFallbackClause = 'FALSE';
  if (riderScope === 'partner') {
    scopeFallbackClause = riderPincodes.length === 0 ? `(o.pmid = @pmid)` : 'FALSE';
  } else if (riderScope === 'franchise') {
    scopeFallbackClause = riderPincodes.length === 0
      ? `(@franchiseId::bigint IS NOT NULL AND r.franchise_id = @franchiseId::bigint)`
      : 'FALSE';
  }

  const tierGate = isPartTimeScope ? 'COALESCE(o.dispatch_tier, 0) >= 3' : 'TRUE';

  if (!hasRiderCoords) {
    return {
      distSelect: '0.8::numeric AS pickup_distance_km',
      radiusWhere: `(${notifiedClause} OR (${tierGate} AND (${pincodeMatchClause} OR ${scopeFallbackClause})))`,
      params: { riderPincodes, franchiseId },
    };
  }

  const distExpr = HAVERSINE_SQL(
    '@riderLat',
    '@riderLng',
    'COALESCE(w.latitude, sd.latitude)',
    'COALESCE(w.longitude, sd.longitude)'
  );
  const coordWithinRadius = `(COALESCE(w.latitude, sd.latitude) IS NOT NULL AND COALESCE(w.longitude, sd.longitude) IS NOT NULL AND ${distExpr} <= @radiusKm)`;

  return {
    distSelect: `CASE WHEN COALESCE(w.latitude, sd.latitude) IS NOT NULL AND COALESCE(w.longitude, sd.longitude) IS NOT NULL THEN ${distExpr} ELSE 0.8 END AS pickup_distance_km`,
    radiusWhere: `(${notifiedClause} OR (${tierGate} AND (${pincodeMatchClause} OR ${scopeFallbackClause} OR (${shopPincodeExpr} = '' AND ${coordWithinRadius}))))`,
    params: {
      riderLat: Number(rider.current_latitude),
      riderLng: Number(rider.current_longitude),
      radiusKm: Math.max(DEFAULT_RADIUS_KM, 10),
      riderPincodes,
      franchiseId,
    },
  };
}

router.get('/api/delivery/orders/incoming', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const pmid = Number(req.user.pmid);
  // Only orders confirmed by the partner for local delivery (not shiprocket, not unconfirmed pending)
  const rider = await fetchRiderDispatchContext(req.user.uid);
  const { distSelect, radiusWhere, params } = buildNearbyOrderFilter(rider);

  const row = await db.queryOne(
    DB,
    `SELECT sub.* FROM(
      SELECT o.*,
      COALESCE(w.latitude, sd.latitude) AS shop_latitude,
      COALESCE(w.longitude, sd.longitude) AS shop_longitude,
      pm.companyname AS shop_name,
      COALESCE(NULLIF(w.address, ''), pm.address) AS shop_address,
      COALESCE(NULLIF(w.pincode, ''), pm.pincode) AS shop_pincode,
      pm.mobileno AS shop_phone,
      ca.shortaddress AS ca_shortaddress, ca.landmark AS ca_landmark, ca.cityname AS ca_cityname, ca.pincode AS ca_pincode,
      ${ distSelect }
       FROM dbo.commerza_orders o
       LEFT JOIN portal_master pm ON pm.pmid = o.pmid
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = o.pmid
       LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
       LEFT JOIN LATERAL (
         SELECT latitude, longitude, address, pincode
         FROM dbo.commerza_warehouses wh
         WHERE wh.pmid = o.pmid AND wh.is_active = TRUE
         ORDER BY wh.is_primary DESC, wh.id ASC
         LIMIT 1
       ) w ON TRUE
       LEFT JOIN LATERAL(
        SELECT shortaddress, landmark, cityname, pincode
         FROM dbo.ims_customeraddress ca
         WHERE(lower(ca.email1) = lower(o.customer_email) OR ca.phoneno1 = o.customer_phone)
           AND ca.isactive = TRUE
         ORDER BY ca.isdefault DESC, ca.id DESC
         LIMIT 1
      ) ca ON TRUE
       WHERE o.delivery_method = 'local'
         AND ${ radiusWhere }
         AND o.assigned_delivery_user_id IS NULL
         AND o.fulfillment_status IN ('accepted', 'preparing')
         AND NOT EXISTS (
           SELECT 1 FROM dbo.commerza_delivery_notifications dn_dec
           WHERE (dn_dec.order_id = o.id OR dn_dec.parent_order_number = COALESCE(NULLIF(o.parent_order_number, ''), o.order_number))
             AND dn_dec.uid = @uid
             AND dn_dec.declined_at IS NOT NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM dbo.commerza_orders so
           WHERE COALESCE(NULLIF(so.parent_order_number, ''), so.order_number) = COALESCE(NULLIF(o.parent_order_number, ''), o.order_number)
             AND lower(COALESCE(so.delivery_method, '')) = 'local'
             AND lower(COALESCE(so.fulfillment_status, '')) = 'pending'
         )
  ) sub
     ORDER BY
       CASE WHEN sub.assigned_delivery_user_id = @uid THEN 0 ELSE 1 END,
    CASE lower(COALESCE(sub.priority, 'normal')) WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
      sub.pickup_distance_km ASC,
        sub.id DESC
     LIMIT 1`,
    { uid: req.user.uid, pmid, ...params }
  );
  res.json({ status: 'true', data: await formatOrderWithStops(row) });
}));

router.get('/api/delivery/orders/available', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const pmid = Number(req.user.pmid);
  const rider = await fetchRiderDispatchContext(req.user.uid);
  const { distSelect, radiusWhere, params } = buildNearbyOrderFilter(rider);

  const rows = await db.query(
    DB,
    `SELECT o.*,
            COALESCE(w.latitude, sd.latitude) AS shop_latitude,
            COALESCE(w.longitude, sd.longitude) AS shop_longitude,
            pm.companyname AS shop_name,
            COALESCE(NULLIF(w.address, ''), pm.address) AS shop_address,
            COALESCE(NULLIF(w.pincode, ''), pm.pincode) AS shop_pincode,
            pm.mobileno AS shop_phone,
            ca.shortaddress AS ca_shortaddress, ca.landmark AS ca_landmark, ca.cityname AS ca_cityname, ca.pincode AS ca_pincode,
            ${distSelect},
            (o.assigned_delivery_user_id IS NOT NULL AND o.assigned_delivery_user_id <> @uid) AS already_picked,
            COALESCE(o.assigned_delivery_name, '') AS picked_by_name
     FROM dbo.commerza_orders o
     LEFT JOIN portal_master pm ON pm.pmid = o.pmid
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = o.pmid
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     LEFT JOIN LATERAL (
       SELECT latitude, longitude, address, pincode
       FROM dbo.commerza_warehouses wh
       WHERE wh.pmid = o.pmid AND wh.is_active = TRUE
       ORDER BY wh.is_primary DESC, wh.id ASC
       LIMIT 1
     ) w ON TRUE
     LEFT JOIN LATERAL (
       SELECT shortaddress, landmark, cityname, pincode
       FROM dbo.ims_customeraddress ca
       WHERE (lower(ca.email1) = lower(o.customer_email) OR ca.phoneno1 = o.customer_phone)
         AND ca.isactive = TRUE
       ORDER BY ca.isdefault DESC, ca.id DESC
       LIMIT 1
     ) ca ON TRUE
     WHERE o.delivery_method = 'local'
       AND (
         (
           ${radiusWhere}
           AND o.assigned_delivery_user_id IS NULL
           AND o.fulfillment_status IN ('accepted', 'preparing')
           AND NOT EXISTS (
             SELECT 1 FROM dbo.commerza_delivery_notifications dn_dec
             WHERE (dn_dec.order_id = o.id OR dn_dec.parent_order_number = COALESCE(NULLIF(o.parent_order_number, ''), o.order_number))
               AND dn_dec.uid = @uid
               AND dn_dec.declined_at IS NOT NULL
           )
         )
         OR (
           o.assigned_delivery_user_id IS NOT NULL
           AND o.assigned_delivery_user_id <> @uid
           AND o.fulfillment_status IN ('accepted', 'preparing', 'out_for_delivery')
           AND o.assigned_at >= NOW() - INTERVAL '60 minutes'
           AND EXISTS (
             SELECT 1 FROM dbo.commerza_delivery_notifications dn
             WHERE (dn.order_id = o.id OR dn.parent_order_number = COALESCE(NULLIF(o.parent_order_number, ''), o.order_number))
               AND dn.uid = @uid
           )
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.commerza_orders so
         WHERE COALESCE(NULLIF(so.parent_order_number, ''), so.order_number) = COALESCE(NULLIF(o.parent_order_number, ''), o.order_number)
           AND lower(COALESCE(so.delivery_method, '')) = 'local'
           AND lower(COALESCE(so.fulfillment_status, '')) = 'pending'
       )
     ORDER BY
       CASE WHEN o.assigned_delivery_user_id IS NULL THEN 0 ELSE 1 END,
       CASE lower(COALESCE(o.priority, 'normal')) WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
       pickup_distance_km ASC,
       o.id DESC
     LIMIT 50`,
  { uid: req.user.uid, pmid, ...params }
);
const seenParents = new Set();
const dedupedRows = [];
for (const r of rows) {
  const pk = String(r.parent_order_number || r.order_number || r.id);
  if (seenParents.has(pk)) continue;
  seenParents.add(pk);
  dedupedRows.push(r);
}
const formattedList = await Promise.all(dedupedRows.map(formatOrderWithStops));
res.json({ status: 'true', data: formattedList });
}));

router.get('/api/delivery/orders/history', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const pmid = Number(req.user.pmid);
  const rows = await db.query(
    DB,
    `${ORDER_SELECT}
     WHERE o.assigned_delivery_user_id = @uid
       AND o.fulfillment_status IN ('delivered', 'cancelled')
     ORDER BY o.updated_at DESC, o.id DESC
     LIMIT 50`,
    { uid: req.user.uid, pmid }
  );
  res.json({ status: 'true', data: rows.map(formatOrderForApp) });
}));

router.post('/api/delivery/orders/:id/accept', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const rider = await db.queryOne(
    DB,
    `SELECT full_name, phone, is_active, COALESCE(rider_scope, 'partner') AS rider_scope,
            current_latitude, current_longitude
     FROM dbo.commerza_partner_staff WHERE id = @uid LIMIT 1`,
    { uid: req.user.uid }
  );
  if (!rider || !rider.is_active) {
    return res.status(403).json({ status: 'false', message: 'Delivery partner account is inactive' });
  }

  // Resolve parent order group and atomically lock ALL active local sibling sub-orders together
  const target = await db.queryOne(
    DB,
    `SELECT id, pmid, order_number, COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number,
            delivery_method, fulfillment_status, assigned_delivery_user_id
     FROM dbo.commerza_orders WHERE id = @id LIMIT 1`,
    { id }
  );
  if (!target) {
    return res.status(404).json({ status: 'false', message: 'Order not found' });
  }
  const parentNo = String(target.parent_order_number || target.order_number);

  const txResult = await db.tx(DB, async (t) => {
    const existingActive = await t.queryOne(
      `SELECT id, COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number
       FROM dbo.commerza_orders
       WHERE delivery_method = 'local'
         AND assigned_delivery_user_id = @uid
         AND fulfillment_status IN ('accepted', 'preparing', 'out_for_delivery')
         AND COALESCE(NULLIF(parent_order_number, ''), order_number) <> @parentNo
       LIMIT 1`,
      { uid: req.user.uid, parentNo }
    );
    if (existingActive) {
      return { error: 'RIDER_HAS_ACTIVE_ORDER', activeOrderNumber: existingActive.parent_order_number };
    }
    const siblings = await t.query(
      `SELECT id, pmid, order_number, delivery_method, fulfillment_status, assigned_delivery_user_id, dispatch_tier
       FROM dbo.commerza_orders
       WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = @parentNo
         AND lower(COALESCE(delivery_method, '')) = 'local'
         AND lower(COALESCE(fulfillment_status, '')) <> 'cancelled'
       FOR UPDATE`,
      { parentNo }
    );
    if (siblings.length === 0) return { error: 'NOT_AVAILABLE' };
    if (siblings.some((s) => String(s.fulfillment_status || '').toLowerCase() === 'pending')) {
      return { error: 'WAITING_FOR_ALL_SHOPS' };
    }
    if (siblings.some((s) => s.assigned_delivery_user_id != null && Number(s.assigned_delivery_user_id) !== Number(req.user.uid))) {
      return { error: 'ORDER_ALREADY_ASSIGNED' };
    }
    if (siblings.every((s) => String(s.fulfillment_status || '').toLowerCase() === 'delivered')) {
      return { error: 'NOT_AVAILABLE' };
    }
    const rScope = String(rider.rider_scope || 'partner').toLowerCase();
    if ((rScope === 'part_time' || rScope === 'network') && !siblings.some((s) => Number(s.dispatch_tier || 0) >= 3)) {
      const hasNotif = await t.queryOne(
        `SELECT id FROM dbo.commerza_delivery_notifications
         WHERE uid = @uid AND (order_id = ANY(@ids::int[]) OR parent_order_number = @parentNo)
         LIMIT 1`,
        { uid: req.user.uid, ids: siblings.map((s) => Number(s.id)), parentNo }
      );
      if (!hasNotif) {
        return { error: 'WAIT_FOR_DISPATCH_WINDOW' };
      }
    }
    const siblingIds = siblings.map((s) => Number(s.id));
    await t.exec(
      `UPDATE dbo.commerza_orders
       SET fulfillment_status = CASE WHEN fulfillment_status = 'pending' THEN 'accepted' ELSE fulfillment_status END,
           rider_stage = CASE WHEN COALESCE(rider_stage, '') = '' THEN 'heading_to_pickup' ELSE rider_stage END,
           assigned_delivery_user_id = @uid,
           assigned_delivery_name = COALESCE(NULLIF(@name, ''), assigned_delivery_name),
           assigned_delivery_phone = COALESCE(NULLIF(@phone, ''), assigned_delivery_phone),
           assigned_at = COALESCE(assigned_at, NOW()),
           updated_at = NOW()
       WHERE id = ANY(@ids::int[])`,
      {
        ids: siblingIds,
        uid: req.user.uid,
        name: rider.full_name || '',
        phone: rider.phone || '',
      }
    );
    return { ok: true, siblings, siblingIds };
  });

  if (txResult.error === 'RIDER_HAS_ACTIVE_ORDER') {
    return res.status(409).json({
      status: 'false',
      code: 'RIDER_HAS_ACTIVE_ORDER',
      message: `Complete your active delivery #${txResult.activeOrderNumber} before accepting another order.`,
    });
  }
  if (txResult.error === 'WAITING_FOR_ALL_SHOPS') {
    return res.status(409).json({
      status: 'false',
      code: 'WAITING_FOR_ALL_SHOPS',
      message: 'All stores in this order must accept before a rider can pick it up.',
    });
  }
  if (txResult.error === 'ORDER_ALREADY_ASSIGNED') {
    return res.status(409).json({
      status: 'false',
      code: 'ORDER_ALREADY_ASSIGNED',
      message: 'Order already picked by another delivery partner',
    });
  }
  if (txResult.error === 'WAIT_FOR_DISPATCH_WINDOW') {
    return res.status(409).json({
      status: 'false',
      code: 'WAIT_FOR_DISPATCH_WINDOW',
      message: 'This order is currently open to shop and franchise riders first.',
    });
  }
  if (!txResult.ok) {
    return res.status(409).json({ status: 'false', message: 'Order is no longer available for local delivery' });
  }

  const row = await db.queryOne(DB, `${ORDER_SELECT} WHERE o.id = @id`, { id });
  const formatted = await formatOrderWithStops(row);

  const otherNotifiedRows = await db.query(
    DB,
    `UPDATE dbo.commerza_delivery_notifications
     SET is_read = TRUE
     WHERE (order_id = ANY(@ids::int[]) OR parent_order_number = @parentNo) AND uid <> @uid
     RETURNING uid`,
    { ids: txResult.siblingIds, parentNo, uid: req.user.uid }
  ).catch(() => []);

  if (otherNotifiedRows.length > 0) {
    fcmPush.notifyRiderIds(
      otherNotifiedRows.map((r) => r.uid),
      'Order Picked',
      `Order #${parentNo} was picked by another rider.`,
      {
        type: 'order_picked',
        dataOnly: 'true',
        orderId: String(id),
        parentOrderNumber: parentNo,
        pickedBy: rider.full_name || 'Another rider',
      }
    ).catch(() => {});
  }

  const stopCount = txResult.siblings.length;
  for (const s of txResult.siblings) {
    orderEmails.notifyOrderStatus(s.id, 'accepted', { riderName: rider.full_name || '', riderPhone: rider.phone || '', force: true });
    emitShopOrderEvent(s.pmid, 'order_updated', {
      id: s.id,
      parentOrderNumber: parentNo,
      fulfillmentStatus: s.fulfillment_status === 'pending' ? 'accepted' : s.fulfillment_status,
      assignedDeliveryName: rider.full_name || '',
    });
  }
  fcmPush.notifyCustomerOrderStatus(
    id,
    `Rider Assigned for #${parentNo}`,
    stopCount > 1
      ? `${rider.full_name || 'A delivery partner'} picked your order and is collecting from ${stopCount} stores.`
      : `${rider.full_name || 'A delivery partner'} picked your order and is heading to the store.`
  ).catch(() => {});

  res.json({ status: 'true', data: formatted });
}));

router.post('/api/delivery/orders/:id/decline', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const id = parseInt(req.params.id, 10);
  const reason = String(req.body?.reason || '').trim();
  const result = await recordRiderDeclineAndMaybeEscalate(id, req.user.uid, reason);
  if (!result.ok && result.reason === 'not_found') {
    return res.status(404).json({ status: 'false', message: 'Order not found' });
  }
  res.json({
    status: 'true',
    declined: true,
    alreadyAssigned: Boolean(result.alreadyAssigned),
    escalatedToPartTime: Boolean(result.escalatedToPartTime),
    notifiedPartTimeCount: Number(result.notifiedPartTimeCount || 0),
  });
}));

router.patch('/api/delivery/orders/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const id = parseInt(req.params.id, 10);
  const appStatus = String(req.body?.status || '').trim();
  // Backwards compatibility: if a rider declines an unassigned order via status='cancelled'/'declined',
  // record the rider decline (and escalate to part-time if all declined) without cancelling the customer's order.
  if (appStatus === 'declined' || appStatus === 'cancelled') {
    const existing = await db.queryOne(
      DB,
      'SELECT assigned_delivery_user_id FROM dbo.commerza_orders WHERE id = @id LIMIT 1',
      { id }
    );
    if (existing && existing.assigned_delivery_user_id == null) {
      const dec = await recordRiderDeclineAndMaybeEscalate(id, req.user.uid, req.body?.reason || '');
      return res.json({ status: 'true', declined: true, ...dec });
    }
  }
  const mapToDb = {
    headingToPickup: 'accepted',
    atPickup: 'preparing',
    pickedUp: 'out_for_delivery',
    headingToCustomer: 'out_for_delivery',
    atCustomer: 'out_for_delivery',
    delivered: 'delivered',
    cancelled: 'cancelled',
  };
  const stageToDb = {
    headingToPickup: 'heading_to_pickup',
    atPickup: 'at_pickup',
    pickedUp: 'picked_up',
    headingToCustomer: 'heading_to_customer',
    atCustomer: 'at_customer',
    delivered: 'delivered',
    cancelled: 'cancelled',
  };
  const dbStatus = mapToDb[appStatus] || 'out_for_delivery';
  const dbStage = stageToDb[appStatus] || dbStatus;
  if (dbStatus === 'delivered') {
    await orderSms.ensureColumns();
    const check = await db.queryOne(
      DB,
      'SELECT delivery_otp_verified_at FROM dbo.commerza_orders WHERE id = @id AND assigned_delivery_user_id = @uid',
      { id, uid: req.user.uid }
    );
    if (!check?.delivery_otp_verified_at) {
      return res.status(400).json({ status: 'false', message: 'Customer Delivery OTP must be verified before marking delivered' });
    }
  }
  const orderStock = require('../lib/orderStock');
  await orderStock.ensureOrderStockSchema();
  await db.tx(DB, async (t) => {
    const changed = await t.query(
    `UPDATE dbo.commerza_orders
     SET fulfillment_status = @status,
         rider_stage = @stage,
         updated_at = NOW()
     WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = (
             SELECT COALESCE(NULLIF(parent_order_number, ''), order_number)
             FROM dbo.commerza_orders WHERE id = @id
           )
       AND assigned_delivery_user_id = @uid
       AND lower(COALESCE(fulfillment_status, '')) <> 'cancelled'
     RETURNING id`,
    { id, uid: req.user.uid, status: dbStatus, stage: dbStage }
    );
    // Cancelled: the stock of every store's order goes back.
    for (const o of changed.sort((a, b) => a.id - b.id)) await orderStock.syncTx(t, o.id);
  });
  if (dbStatus === 'out_for_delivery') {
    await orderSms.ensureDeliveryOtp(id);
    await orderSms.sendDeliveryOtp(id);
  }
  if (dbStatus === 'delivered') orderSms.notifyDelivered(id);
  orderEmails.notifyOrderStatus(id, dbStatus);
  const row = await db.queryOne(DB, `${ORDER_SELECT} WHERE o.id = @id`, { id });
  if (row) {
    emitShopOrderEvent(row.pmid, 'order_updated', { id: row.id, fulfillmentStatus: row.fulfillment_status });
    fcmPush.notifyCustomerOrderStatus(
      id,
      `Order #${row.order_number} Update`,
      `Your delivery status is now: ${dbStatus.replace(/_/g, ' ')}.`
    ).catch(() => {});
  }
  res.json({ status: 'true', data: formatOrderForApp(row) });
}));

router.post('/api/delivery/orders/:id/verify-pickup', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const id = parseInt(req.params.id, 10);
  const otp = String(req.body?.pickupOtp || '').trim();
  const expectedOtp = String(id).padStart(4, '0').slice(-4);
  if (otp !== expectedOtp) {
    return res.status(400).json({ status: 'false', message: 'Invalid Store Pickup OTP' });
  }
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_orders
     SET pickup_verified_at = NOW(),
         rider_stage = 'collecting_stores',
         fulfillment_status = CASE WHEN fulfillment_status = 'accepted' THEN 'preparing' ELSE fulfillment_status END,
         updated_at = NOW()
     WHERE id = @id AND assigned_delivery_user_id = @uid
     RETURNING id, pmid, COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number`,
    { id, uid: req.user.uid }
  );
  if (!updated) {
    return res.status(404).json({ status: 'false', message: 'Active order not found for this rider' });
  }

  const parentNo = String(updated.parent_order_number);
  const siblings = await db.query(
    DB,
    `SELECT id, pmid, order_number, pickup_verified_at
     FROM dbo.commerza_orders
     WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = @parentNo
       AND lower(COALESCE(delivery_method, '')) = 'local'
       AND lower(COALESCE(fulfillment_status, '')) <> 'cancelled'`,
    { parentNo }
  );
  const allPickedUp = siblings.length > 0 && siblings.every((s) => s.pickup_verified_at != null);
  const pickedCount = siblings.filter((s) => s.pickup_verified_at != null).length;

  if (allPickedUp) {
    const siblingIds = siblings.map((s) => Number(s.id));
    // Generate ONE shared 4-digit delivery OTP across all stores of the parent order
    const sharedOtp = await orderSms.ensureDeliveryOtp(siblings[0].id);
    await db.exec(
      DB,
      `UPDATE dbo.commerza_orders
       SET fulfillment_status = 'out_for_delivery',
           rider_stage = 'picked_up',
           delivery_otp = @otp,
           updated_at = NOW()
       WHERE id = ANY(@ids::int[])`,
      { ids: siblingIds, otp: sharedOtp }
    );
    await orderSms.sendDeliveryOtp(siblings[0].id);
    for (const s of siblings) {
      orderEmails.notifyOrderStatus(s.id, 'out_for_delivery');
      emitShopOrderEvent(s.pmid, 'order_updated', { id: s.id, parentOrderNumber: parentNo, fulfillmentStatus: 'out_for_delivery' });
    }
    fcmPush.notifyCustomerOrderStatus(
      siblings[0].id,
      siblings.length > 1 ? `All ${siblings.length} Stores Picked Up!` : 'Order Picked Up & Out for Delivery!',
      'Your order is on the way. Check your SMS/email for the 4-digit delivery OTP.'
    ).catch(() => {});
  } else {
    emitShopOrderEvent(updated.pmid, 'order_updated', { id: updated.id, parentOrderNumber: parentNo, pickupVerified: true, pickedCount, totalStops: siblings.length });
    fcmPush.notifyCustomerOrderStatus(
      id,
      `Picked up from store (${pickedCount}/${siblings.length})`,
      'Your rider is now collecting the remaining items from the other store(s).'
    ).catch(() => {});
  }

  res.json({
    status: 'true',
    verified: true,
    allPickedUp,
    pickedCount,
    totalStops: siblings.length,
  });
}));

router.post('/api/delivery/orders/:id/verify-delivery', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  await orderSms.ensureColumns();
  const id = parseInt(req.params.id, 10);
  const otp = String(req.body?.deliveryOtp || '').trim();
  const orderRow = await db.queryOne(
    DB,
    `SELECT id, COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number, delivery_otp
     FROM dbo.commerza_orders WHERE id = @id AND assigned_delivery_user_id = @uid`,
    { id, uid: req.user.uid }
  );
  if (!orderRow) return res.status(404).json({ status: 'false', message: 'Active order not found for this rider' });
  const expectedOtp = await orderSms.storedDeliveryOtp(id);
  if (!expectedOtp || otp !== expectedOtp) {
    return res.status(400).json({ status: 'false', message: 'Invalid Customer Delivery OTP' });
  }
  const parentNo = String(orderRow.parent_order_number);
  await db.exec(
    DB,
    `UPDATE dbo.commerza_orders
     SET delivery_otp_verified_at = NOW(), updated_at = NOW()
     WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = @parentNo
       AND assigned_delivery_user_id = @uid`,
    { parentNo, uid: req.user.uid }
  );
  res.json({ status: 'true', verified: true });
}));

router.post('/api/delivery/orders/:id/complete', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  await orderSms.ensureColumns();
  const id = parseInt(req.params.id, 10);
  const existing = await db.queryOne(
    DB,
    `SELECT id, pmid, COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number, delivery_otp_verified_at
     FROM dbo.commerza_orders WHERE id = @id AND assigned_delivery_user_id = @uid`,
    { id, uid: req.user.uid }
  );
  if (!existing) {
    return res.status(404).json({ status: 'false', message: 'Active order not found for this rider' });
  }
  const parentNo = String(existing.parent_order_number);
  if (!existing.delivery_otp_verified_at) {
    const providedOtp = String(req.body?.deliveryOtp || '').trim();
    const expectedOtp = await orderSms.storedDeliveryOtp(id);
    if (!providedOtp || !expectedOtp || providedOtp !== expectedOtp) {
      return res.status(400).json({ status: 'false', message: 'Customer Delivery OTP verification is required to complete delivery' });
    }
    await db.exec(
      DB,
      `UPDATE dbo.commerza_orders SET delivery_otp_verified_at = NOW()
       WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = @parentNo AND assigned_delivery_user_id = @uid`,
      { parentNo, uid: req.user.uid }
    );
  }
  const isCodCollected = Boolean(req.body?.isCodCollected);
  const updatedSiblings = await db.query(
    DB,
    `UPDATE dbo.commerza_orders
     SET fulfillment_status = 'delivered',
         rider_stage = 'delivered',
         payment_mode = COALESCE(NULLIF(payment_mode, ''), CASE WHEN lower(COALESCE(payment_status, '')) = 'paid' THEN 'PREPAID' ELSE 'COD' END),
         cod_collected = @cod,
         cod_collected_amount = CASE WHEN @cod THEN total_amount ELSE 0 END,
         payment_status = CASE WHEN @cod THEN 'cod_paid' ELSE payment_status END,
         updated_at = NOW()
     WHERE COALESCE(NULLIF(parent_order_number, ''), order_number) = @parentNo
       AND assigned_delivery_user_id = @uid
       AND lower(COALESCE(fulfillment_status, '')) <> 'cancelled'
     RETURNING id, pmid, order_number`,
    { parentNo, uid: req.user.uid, cod: isCodCollected }
  );
  for (const s of updatedSiblings) {
    await require('../lib/referralCashback').settleReferralCashback(s.id);
    orderSms.notifyDelivered(s.id);
    orderEmails.notifyOrderStatus(s.id, 'delivered');
    emitShopOrderEvent(s.pmid, 'order_updated', { id: s.id, parentOrderNumber: parentNo, fulfillmentStatus: 'delivered' });
  }
  const orderDetails = await db.queryOne(
    DB,
    'SELECT total_amount, COALESCE(delivery_distance_km, 2) AS dist_km FROM dbo.commerza_orders WHERE id = @id',
    { id }
  ).catch(() => null);
  const deliveryDistM = Number(req.body?.deliveryDistanceM) || Math.round(Number(orderDetails?.dist_km || 2) * 1000);
  const savedEarning = await riderLedger.finalizeOrderEarning({
    assignmentId: id,
    orderId: id,
    orderNumber: parentNo,
    riderId: Number(req.user.uid),
    outcome: 'DELIVERED',
    deliveryDistanceM: deliveryDistM,
    pickupDistanceM: Number(req.body?.pickupDistanceM || 0),
    waitingSec: Number(req.body?.waitingSec || 0),
    stopsCount: updatedSiblings.length || 1,
    tipPaise: Math.round(Number(req.body?.tipAmount || 0) * 100),
  }).catch(() => null);
  if (isCodCollected) {
    await riderLedger.recordCodEvent({
      riderId: Number(req.user.uid),
      collectingEntityId: Number(existing.pmid || 1),
      orderId: id,
      orderNumber: parentNo,
      eventType: 'COLLECTED',
      signedPaise: Math.round(Number(orderDetails?.total_amount || 0) * 100),
      receiptRef: `ORD-${id}`,
      status: 'Verified',
    }).catch(() => {});
  }
  const earningRupees = Number(savedEarning?.final_paise || 0) / 100;
  fcmPush.notifyRiderIds(
    [Number(req.user.uid)],
    `Order #${parentNo} Delivered!`,
    earningRupees > 0
      ? `₹${earningRupees.toFixed(0)} earning added to your wallet.`
      : 'Order successfully delivered.',
    {
      type: 'delivery_earning',
      orderId: String(id),
      orderNumber: parentNo,
      earning: earningRupees.toFixed(2),
    }
  ).catch(() => {});
  fcmPush.notifyCustomerOrderStatus(
    id,
    `Order #${parentNo} Delivered!`,
    'Your order has been delivered. Thank you for shopping with ZzOON!'
  ).catch(() => {});
  const row = await db.queryOne(DB, `${ORDER_SELECT} WHERE o.id = @id`, { id });
  res.json({ status: 'true', data: await formatOrderWithStops(row) });
}));

// Register / refresh delivery rider device FCM token for free push notifications
router.post('/api/delivery/fcm-token', ...guard, asyncHandler(async (req, res) => {
  await fcmPush.ensureFcmColumns();
  const fcmToken = String(req.body?.fcmToken || req.body?.token || '').trim();
  if (!fcmToken) {
    return res.status(400).json({ status: 'false', message: 'fcmToken is required' });
  }
  await db.exec(
    DB,
    'UPDATE dbo.commerza_partner_staff SET fcm_token = @tok WHERE id = @uid',
    { tok: fcmToken, uid: req.user.uid }
  );
  res.json({ status: 'true', message: 'Rider FCM token saved' });
}));

// ---- Delivery Partner Notifications (3km nearby local order alerts) -------------------------
router.get('/api/delivery/notifications', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const rows = await db.query(
    DB,
    `SELECT n.id, n.order_id, n.order_number, n.order_source, n.title, n.body,
    n.distance_km, n.is_read, n.declined_at, n.created_at,
    o.assigned_delivery_user_id, o.fulfillment_status
     FROM dbo.commerza_delivery_notifications n
     LEFT JOIN dbo.commerza_orders o ON o.id = n.order_id
     WHERE n.uid = @uid
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT 50`,
    { uid: req.user.uid }
  );

  res.json({
    status: 'true',
    data: rows.map((r) => {
      const pickedByOther =
        r.assigned_delivery_user_id != null &&
        Number(r.assigned_delivery_user_id) !== Number(req.user.uid);
      const declinedByMe = r.declined_at != null;
      return {
        id: String(r.id),
        title: pickedByOther ? `${r.title} (Picked)` : (declinedByMe ? `${r.title} (Declined)` : r.title),
        body: pickedByOther
          ? `Already picked by another delivery partner.`
          : (declinedByMe ? 'Declined by you.' : r.body),
        timestamp: r.created_at,
        category: 'order',
        isRead: Boolean(r.is_read) || pickedByOther || declinedByMe,
        relatedOrderId: String(r.order_id),
        orderSource: r.order_source,
        distanceKm: Number(r.distance_km || 0),
        isAvailable: !pickedByOther && !declinedByMe && r.assigned_delivery_user_id == null,
      };
    }),
  });
}));

router.patch('/api/delivery/notifications/read-all', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  await db.exec(
    DB,
    'UPDATE dbo.commerza_delivery_notifications SET is_read = TRUE WHERE uid = @uid',
    { uid: req.user.uid }
  );
  res.json({ status: 'true' });
}));

router.patch('/api/delivery/notifications/:id/read', ...guard, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const id = parseInt(req.params.id, 10);
  await db.exec(
    DB,
    'UPDATE dbo.commerza_delivery_notifications SET is_read = TRUE WHERE id = @id AND uid = @uid',
    { id, uid: req.user.uid }
  );
  res.json({ status: 'true' });
}));

// ---- Customer Live Order & Rider Location Tracking -----------------------------------------
/**
 * Signed in only, and only for the order's own people (it holds the delivery OTP, rider phone and address):
 *   - the customer / member who placed it (customer_clid = token clid): everything, delivery OTP included
 *   - the shop it belongs to (merchant token, same pmid): everything except the OTP (the customer's proof of delivery)
 * Anyone else gets 404, so an order number cannot be used to find out about someone else's order.
 */
router.get('/api/orders/:orderNumber/live-tracking', auth, asyncHandler(async (req, res) => {
  await ensureDeliveryColumns();
  const key = String(req.params.orderNumber || '').trim();
  const row = await db.queryOne(
    DB,
    `SELECT o.id, o.order_number, COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) AS parent_order_number,
    o.fulfillment_status, COALESCE(o.rider_stage, '') AS rider_stage, o.delivery_method, o.assigned_at, o.updated_at,
    o.delivery_otp, o.pmid, o.customer_clid,
    o.customer_name, o.delivery_address, o.customer_latitude, o.customer_longitude,
    pm.companyname AS shop_name,
    COALESCE(NULLIF(w.address, ''), pm.address) AS shop_address,
    COALESCE(w.latitude, sd.latitude) AS shop_latitude,
    COALESCE(w.longitude, sd.longitude) AS shop_longitude,
    du.id AS rider_id, du.full_name AS rider_name, du.phone AS rider_phone,
    du.vehicle_type, du.vehicle_number,
    du.current_latitude AS rider_latitude, du.current_longitude AS rider_longitude,
    du.location_updated_at AS rider_location_updated_at
     FROM dbo.commerza_orders o
     LEFT JOIN portal_master pm ON pm.pmid = o.pmid
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = o.pmid
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     LEFT JOIN LATERAL (
       SELECT latitude, longitude, address
       FROM dbo.commerza_warehouses wh
       WHERE wh.pmid = o.pmid AND wh.is_active = TRUE
       ORDER BY wh.is_primary DESC, wh.id ASC
       LIMIT 1
     ) w ON TRUE
     LEFT JOIN dbo.commerza_partner_staff du ON du.id = o.assigned_delivery_user_id
     WHERE o.order_number = @key
        OR COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) = @key
        OR CAST(o.id AS TEXT) = @key
     ORDER BY o.id ASC
     LIMIT 1`,
    { key }
  );

  const u = req.user || {};
  const isOwner = Boolean(row) && (u.userType === 'customer' || u.userType === 'member')
    && Number(u.clid) > 0 && Number(row.customer_clid) === Number(u.clid);
  const isShop = Boolean(row) && u.userType === 'merchant' && Number(u.pmid) > 0 && Number(row.pmid) === Number(u.pmid);
  if (!row || (!isOwner && !isShop)) {
    return res.status(404).json({ status: 'false', message: 'Order not found' });
  }

  const parentNo = String(row.parent_order_number || row.order_number);
  const stopRows = await db.query(
    DB,
    `SELECT o.id, o.order_number, o.pmid, o.fulfillment_status, o.delivery_fee, o.pickup_verified_at,
            o.dispatch_tier, o.dispatch_started_at,
            pm.companyname AS shop_name,
            COALESCE(NULLIF(w.address, ''), pm.address) AS shop_address,
            COALESCE(w.latitude, sd.latitude) AS shop_latitude,
            COALESCE(w.longitude, sd.longitude) AS shop_longitude
     FROM dbo.commerza_orders o
     LEFT JOIN portal_master pm ON pm.pmid = o.pmid
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = o.pmid
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     LEFT JOIN LATERAL (
       SELECT latitude, longitude, address
       FROM dbo.commerza_warehouses wh
       WHERE wh.pmid = o.pmid AND wh.is_active = TRUE
       ORDER BY wh.is_primary DESC, wh.id ASC
       LIMIT 1
     ) w ON TRUE
     WHERE COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) = @parentNo
       AND lower(COALESCE(o.fulfillment_status, '')) <> 'cancelled'
     ORDER BY o.id ASC`,
    { parentNo }
  );
  const acceptedShopCount = stopRows.filter((s) =>
    ['accepted', 'preparing', 'out_for_delivery', 'delivered'].includes(String(s.fulfillment_status || '').toLowerCase())
  ).length;
  const allShopsAccepted = stopRows.length > 0 && acceptedShopCount === stopRows.length;
  const dispatchTier = Math.max(...stopRows.map((s) => Number(s.dispatch_tier || 0)), 0);

  const rLat = row.rider_latitude != null ? Number(row.rider_latitude) : null;
  const rLng = row.rider_longitude != null ? Number(row.rider_longitude) : null;
  const cLat = row.customer_latitude != null ? Number(row.customer_latitude) : null;
  const cLng = row.customer_longitude != null ? Number(row.customer_longitude) : null;
  const stops = stopRows.map((s) => ({
    orderId: String(s.id),
    orderNumber: s.order_number,
    pmid: Number(s.pmid),
    shopName: s.shop_name || `Store #${s.pmid}`,
    shopAddress: s.shop_address || '',
    latitude: s.shop_latitude != null ? Number(s.shop_latitude) : null,
    longitude: s.shop_longitude != null ? Number(s.shop_longitude) : null,
    fulfillmentStatus: s.fulfillment_status,
    deliveryFee: Number(s.delivery_fee || 0),
    pickupVerifiedAt: s.pickup_verified_at || null,
  }));
  const waypointCoords = stops
    .filter((s) => s.latitude != null && s.longitude != null)
    .map((s) => `${s.latitude},${s.longitude}`);
  const googleMapsRouteUrl = (rLat != null && rLng != null && cLat != null && cLng != null)
    ? `https://www.google.com/maps/dir/?api=1&origin=${rLat},${rLng}&destination=${cLat},${cLng}${waypointCoords.length ? `&waypoints=${encodeURIComponent(waypointCoords.join('|'))}` : ''}&travelmode=two_wheeler`
    : null;

  res.json({
    status: 'true',
    data: {
      orderId: String(row.id),
      orderNumber: row.order_number,
      parentOrderNumber: parentNo,
      isMultiStore: stops.length > 1,
      totalShopCount: stops.length,
      acceptedShopCount,
      allShopsAccepted,
      dispatchTier,
      stops,
      fulfillmentStatus: row.fulfillment_status,
      riderStage: row.rider_stage || '',
      deliveryMethod: row.delivery_method,
      deliveryOtp: (isOwner && String(row.fulfillment_status || '').toLowerCase() === 'out_for_delivery')
        ? orderSms.deliveryOtpFor(row)
        : null,
      assignedAt: row.assigned_at,
      updatedAt: row.updated_at,
      shop: {
        name: row.shop_name || 'ZzOON Store',
        address: row.shop_address || '',
        latitude: Number(row.shop_latitude || 12.9716),
        longitude: Number(row.shop_longitude || 77.5946),
      },
      customer: {
        name: row.customer_name || 'Customer',
        address: row.delivery_address || '',
        latitude: cLat,
        longitude: cLng,
      },
      rider: row.rider_id
        ? {
            id: row.rider_id,
            name: row.rider_name || '',
            phone: row.rider_phone || '',
            vehicleType: row.vehicle_type || 'bike',
            vehicleNumber: row.vehicle_number || '',
            latitude: rLat,
            longitude: rLng,
            locationUpdatedAt: row.rider_location_updated_at,
            googleMapsUrl: (rLat != null && rLng != null)
                ? `https://www.google.com/maps/search/?api=1&query=${rLat},${rLng}`
                : null,
            googleMapsDirectionsUrl: googleMapsRouteUrl,
          }
        : null,
    },
  });
}));

// ---- ZZOON Spec Endpoints: Offer Estimate, Ledger, COD, Withdrawals, Assignment Events ----
router.get('/api/riders/me/offers/:id/earnings', ...guard, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const order = await db.queryOne(
    DB,
    'SELECT id, order_number, COALESCE(delivery_distance_km, 2) AS dist_km FROM dbo.commerza_orders WHERE id = @id',
    { id }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Offer order not found' });
  const cfg = await riderLedger.resolveActiveConfig({ deliveryType: String(req.query.deliveryType || 'normal') });
  const deliveryDistanceM = Number(req.query.deliveryDistanceM) || Math.round(Number(order.dist_km || 2) * 1000);
  const pickupDistanceM = Number(req.query.pickupDistanceM || 0);
  const stopsCount = Math.max(1, Number(req.query.stopsCount || 1));
  const est = calculateCompletedOrderEarnings({ deliveryDistanceM, pickupDistanceM, stopsCount, config: cfg });
  res.json({
    status: 'true',
    currency: 'INR',
    configVersion: Number(cfg.version || 1),
    calculationId: `EST-${id}-${Date.now()}`,
    components: {
      basePaise: est.basePaise,
      extraDeliveryPaise: est.extraDeliveryPaise,
      pickupTravelPaise: est.pickupTravelPaise,
      extraStopsPaise: est.extraStopsPaise,
      estimatedFinalPaise: est.finalPaise,
    },
  });
}));

router.post('/api/assignments/:id/events', ...guard, asyncHandler(async (req, res) => {
  const assignmentId = parseInt(req.params.id, 10);
  const uid = Number(req.user.uid);
  const event = String(req.body?.event || '').trim().toUpperCase();
  const idempotencyKey = String(req.body?.idempotencyKey || `${assignmentId}-${event}`).trim();
  const existing = await db.queryOne(
    DB,
    'SELECT assignment_state FROM dbo.rider_order_earnings WHERE assignment_id = @aid AND rider_id = @uid',
    { aid: assignmentId, uid }
  );
  const currentState = existing?.assignment_state || 'OFFERED';
  const allowed = riderLedger.ALLOWED_ASSIGNMENT_TRANSITIONS[currentState];
  if (allowed && !allowed.has(event) && currentState !== event) {
    return res.status(409).json({ status: 'false', message: `Illegal state transition: ${currentState} -> ${event}` });
  }
  if (event === 'ACCEPTED') {
    const snap = await riderLedger.snapshotOrderQuote({
      assignmentId,
      orderId: assignmentId,
      orderNumber: String(req.body?.orderNumber || ''),
      riderId: uid,
      deliveryType: String(req.body?.deliveryType || 'normal'),
      pickupDistanceM: Number(req.body?.pickupDistanceM || 0),
      deliveryDistanceM: Number(req.body?.deliveryDistanceM || 2000),
      stopsCount: Number(req.body?.stopsCount || 1),
    });
    return res.json({ status: 'true', idempotencyKey, data: snap });
  }
  if (['DELIVERED', 'CANCELLED', 'RETURNED'].includes(event)) {
    const finalized = await riderLedger.finalizeOrderEarning({
      assignmentId,
      orderId: assignmentId,
      orderNumber: String(req.body?.orderNumber || ''),
      riderId: uid,
      outcome: event,
      stage: String(req.body?.stage || 'AFTER_PICKUP_CUSTOMER_UNAVAILABLE'),
      deliveryDistanceM: Number(req.body?.deliveryDistanceM || 0),
      pickupDistanceM: Number(req.body?.pickupDistanceM || 0),
      waitingSec: Number(req.body?.waitingSec || 0),
      stopsCount: Number(req.body?.stopsCount || 1),
      returnDistanceM: Number(req.body?.returnDistanceM || 0),
      tipPaise: Number(req.body?.tipPaise || 0),
      incentivePaise: Number(req.body?.incentivePaise || 0),
      returnRequired: Boolean(req.body?.returnRequired),
      justified: req.body?.justified !== false,
    });
    return res.json({ status: 'true', idempotencyKey, data: finalized });
  }
  await db.exec(
    DB,
    'UPDATE dbo.rider_order_earnings SET assignment_state = @st, updated_at = NOW() WHERE assignment_id = @aid AND rider_id = @uid',
    { st: event, aid: assignmentId, uid }
  );
  res.json({ status: 'true', idempotencyKey, state: event });
}));

router.get('/api/riders/me/earnings', ...guard, asyncHandler(async (req, res) => {
  const uid = Number(req.user.uid);
  const [balances, ledger] = await Promise.all([
    riderLedger.getRiderBalances(uid),
    db.query(
      DB,
      'SELECT * FROM dbo.rider_earnings_ledger WHERE rider_id = @uid ORDER BY id DESC LIMIT 100',
      { uid }
    ),
  ]);
  res.json({ status: 'true', balances, ledger });
}));

router.get('/api/riders/me/cod', ...guard, asyncHandler(async (req, res) => {
  const uid = Number(req.user.uid);
  const [balances, entries] = await Promise.all([
    riderLedger.getRiderBalances(uid),
    db.query(DB, 'SELECT * FROM dbo.rider_cod_ledger WHERE rider_id = @uid ORDER BY id DESC LIMIT 100', { uid }),
  ]);
  res.json({
    status: 'true',
    codOutstandingPaise: balances.codOutstandingPaise,
    codThresholdPaise: balances.codThresholdPaise,
    codBlocked: balances.codBlocked,
    entries,
  });
}));

router.post('/api/riders/me/cod-remittances', ...guard, asyncHandler(async (req, res) => {
  const uid = Number(req.user.uid);
  const amountPaise = Math.round(Number(req.body?.amount || 0) * 100);
  if (amountPaise <= 0) return res.status(400).json({ status: 'false', message: 'Valid remittance amount is required' });
  const row = await riderLedger.recordCodEvent({
    riderId: uid,
    collectingEntityId: Number(req.user.pmid || 1),
    eventType: 'REMITTED',
    signedPaise: -amountPaise,
    receiptRef: String(req.body?.receiptRef || `REM-${Date.now()}`),
    status: 'Pending',
  });
  res.status(201).json({ status: 'true', data: row });
}));

router.post('/api/riders/me/withdrawals', ...guard, asyncHandler(async (req, res) => {
  const uid = Number(req.user.uid);
  const amountPaise = Math.round(Number(req.body?.amount || 0) * 100);
  const codOffsetPaise = Math.round(Number(req.body?.codOffsetAmount || 0) * 100);
  const requestKey = String(req.body?.requestKey || `WD-${uid}-${Date.now()}`).trim();
  const result = await riderLedger.requestSettlement({
    riderId: uid,
    amountPaise,
    codOffsetPaise,
    requestKey,
    beneficiarySnapshot: req.body?.beneficiary || {},
  });
  if (!result.ok) return res.status(400).json({ status: 'false', message: result.message });
  res.status(201).json({ status: 'true', repeated: Boolean(result.repeated), settlement: result.settlement });
}));

router.get('/api/riders/me/settlements', ...guard, asyncHandler(async (req, res) => {
  const uid = Number(req.user.uid);
  const rows = await db.query(
    DB,
    'SELECT * FROM dbo.rider_settlements WHERE rider_id = @uid ORDER BY id DESC LIMIT 50',
    { uid }
  );
  res.json({ status: 'true', settlements: rows });
}));

module.exports = router;
