'use strict';
const express = require('express');
const PDFDocument = require('pdfkit');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const config = require('../config');
const storage = require('../lib/storage');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { hashStaffPassword, verifyStaffPassword, checkStrongPassword } = require('../lib/staffPassword');
const UtilityClass = require('../lib/UtilityClass');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { packageOfferProjection } = require('../lib/packageOffers');
const { ensurePrimeMeetingSchema } = require('../lib/primeMeetings');
const { authLimiter, refreshLimiter, portalMethodLimiter } = require('../lib/rateLimiters');
const { createSession, rotateSession, revokeSession } = require('../lib/refreshTokens');
const { getRiderSingleViewReport } = require('../lib/riderDetailsReport');
const orderEmails = require('../lib/orderEmails');
const { emitShopOrderEvent } = require('../lib/shopEvents');

const { str, checkText, checkEmail, checkNumber, firstError } = require('../lib/validators');
const { cleanMobile, checkMobile, checkPin, checkVehicle, identifierTaken, pincodeClash } = require('../lib/franchiseValidation');
const { checkEmailVerifiedToken } = require('./email-otp');

const router = express.Router();
const DB = 'shopping';
const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, done) => done(null, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.mimetype)),
});
async function saveProof(file, scope) {
  if (!file) throw Object.assign(new Error('Select a JPG, PNG, WEBP or PDF proof file'), { status: 400 });
  const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' }[file.mimetype];
  if (!ext) throw Object.assign(new Error('Proof must be a JPG, PNG, WEBP or PDF'), { status: 400 });
  const name = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}${ext}`;
  const relative = path.join('franchise-proofs', scope, name);
  const target = path.join(config.uploadDir, relative);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, file.buffer);
  await storage.putFile(target).catch((error) => console.error('[franchise-proof] storage upload failed:', error.message));
  return `/uploads/${relative.replace(/\\/g, '/')}`;
}

/**
 * A token stays valid for days, so check on every request that the franchise is still
 * approved and ACTIVE: an Admin deactivating or rejecting it locks it out at once.
 */
const activeFranchise = asyncHandler(async (req, res, next) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user?.franchiseId || 0);
  const fr = await db.queryOne(
    DB,
    'SELECT status, approval_status, expires_at, (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired FROM dbo.commerza_franchises WHERE id = @fid',
    { fid }
  );
  const expired = Boolean(fr?.expired);
  if (expired) {
    await db.exec(DB, "UPDATE dbo.commerza_franchises SET status = 'INACTIVE', updated_at = NOW() WHERE id = @fid", { fid });
  }
  if (!fr || expired || String(fr.status).toUpperCase() !== 'ACTIVE' || String(fr.approval_status || 'approved').toLowerCase() !== 'approved') {
    return res.status(401).json({ status: 'false', message: 'Your franchise account is inactive. Contact head office.', code: 'FRANCHISE_INACTIVE' });
  }
  next();
});
const guard = [auth, requireType('franchise'), activeFranchise];

router.use('/api/franchise', portalMethodLimiter);

// ---- Validation helpers ----
const bad = (res, message) => res.status(400).json({ status: 'false', message });

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const posId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

async function territoryPincodes(fid) {
  const fr = await db.queryOne(DB, 'SELECT pincode FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  const rows = await db.query(DB, 'SELECT pincode FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @fid AND is_active = true', { fid });
  return [...new Set([fr?.pincode, ...rows.map((r) => r.pincode)].map((x) => str(x)).filter(Boolean))];
}

/** The agent must be one of this franchise's own active agents. */
async function ownActiveAgent(fid, agentId) {
  const id = posId(agentId);
  if (!id) return null;
  return db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_agents WHERE id = @id AND franchise_id = @fid AND is_active = true', { id, fid });
}

function genCode(prefix) {
  const d = new Date();
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}${y}${m}${day}${rand}`;
}

function sanitizeFranchise(row) {
  if (!row) return null;
  const { password_hash, ...rest } = row;
  return rest;
}

// ---- Member -> Town Franchise Package Purchase & Application ----
const handleMemberTownFranchiseStatus = asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = Number(req.user?.plid || 0);
  if (!regno) return res.status(401).json({ status: 'false', message: 'Member login required' });

  const [perf, packages, application, purchasedPackage] = await Promise.all([
    db.queryOne('affiliate', 'SELECT COALESCE(available_fund, 0) AS available_fund FROM member_performance WHERE regno = @regno LIMIT 1', { regno }),
    db.query(
      DB,
      `SELECT p.*, ${packageOfferProjection('p')}
       FROM dbo.commerza_franchise_packages p WHERE p.is_active = true ORDER BY p.price ASC`
    ),
    db.queryOne(
      DB,
      `SELECT f.*,
              (f.approval_status = 'approved' AND f.expires_at IS NOT NULL AND f.expires_at <= NOW()) AS expired
       FROM dbo.commerza_franchises f
       WHERE f.member_regno = @regno
       ORDER BY f.id DESC LIMIT 1`,
      { regno }
    ),
    db.queryOne(DB, "SELECT * FROM dbo.commerza_franchise_purchases WHERE member_regno = @regno AND status = 'purchased' AND payment_status = 'paid_wallet' ORDER BY id DESC LIMIT 1", { regno }),
  ]);
  if (application?.expired) {
    await db.exec(
      DB,
      "UPDATE dbo.commerza_franchises SET status = 'INACTIVE', updated_at = NOW() WHERE id = @id AND status <> 'INACTIVE'",
      { id: application.id }
    );
    application.status = 'INACTIVE';
  }
  const packageOptions = packages.map((pkg) => ({
    ...pkg,
    regular_price: Number(pkg.price || 0),
    price: Number(pkg.current_price || 0),
  }));

  let assignedPincodes = [];
  if (application?.id) {
    const pinRows = await db.query(
      DB,
      'SELECT pincode FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @fid AND is_active = true ORDER BY pincode',
      { fid: application.id }
    );
    assignedPincodes = [...new Set([application.pincode, ...pinRows.map((p) => p.pincode)].map((x) => String(x || '').trim()).filter(Boolean))];
  }

  res.json({
    status: 'true',
    walletBalance: Number(perf?.available_fund || 0),
    packages: packageOptions,
    purchasedPackage: purchasedPackage || null,
    application: application ? { ...sanitizeFranchise(application), assignedPincodes } : null,
  });
});

router.get('/api/member/town-franchise/status', auth, handleMemberTownFranchiseStatus);
router.post('/api/member/town-franchise/status', auth, handleMemberTownFranchiseStatus);

router.post('/api/member/town-franchise/purchase', auth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = Number(req.user?.plid || 0);
  if (!regno) return res.status(401).json({ status: 'false', message: 'Member login required' });

  const packageId = parseInt(req.body?.packageId, 10) || 0;
  if (!packageId) {
    return res.status(400).json({ status: 'false', message: 'Select a Town Franchise package to purchase' });
  }

  const existingApp = await db.queryOne(
    DB,
    `SELECT id, approval_status FROM dbo.commerza_franchises
     WHERE member_regno = @regno
       AND (approval_status = 'pending' OR (approval_status = 'approved' AND (expires_at IS NULL OR expires_at > NOW())))
     ORDER BY id DESC LIMIT 1`,
    { regno }
  );
  if (existingApp) {
    return res.status(400).json({ status: 'false', message: `You already have a ${existingApp.approval_status} Town Franchise application.` });
  }

  const existingPurchase = await db.queryOne(
    DB,
    "SELECT id, package_name FROM dbo.commerza_franchise_purchases WHERE member_regno = @regno AND status = 'purchased' AND payment_status = 'paid_wallet' LIMIT 1",
    { regno }
  );
  if (existingPurchase) {
    return res.status(400).json({ status: 'false', message: `You have already purchased ${existingPurchase.package_name}. Please send your Town Franchise registration request to Admin.` });
  }

  const pkg = await db.queryOne(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')}
     FROM dbo.commerza_franchise_packages p WHERE p.id = @pid AND p.is_active = true`,
    { pid: packageId }
  );
  if (!pkg) return res.status(404).json({ status: 'false', message: 'Selected Town Franchise package not found' });

  const price = Number(pkg.current_price || 0);
  if (!(price > 0)) return bad(res, 'This package has no valid price. Contact Admin.');

  // 1. Reserve: a unique index allows one open ('paying' / 'purchased') purchase per member, so a double click or
  //    two tabs cannot pay twice. The wallet is in another database, so this row is what serialises the purchase.
  let reserved;
  try {
    reserved = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_franchise_purchases
        (member_regno, package_id, package_code, package_name, amount, list_price, offer_price,
         offer_started_at, offer_ends_at, duration_days, bonus_days, effective_days,
         features_json, commission_rate, quick_delivery_included, payment_status, status)
       VALUES (@regno, @pid, @pcode, @pname, @amt, @listPrice, @offerPrice,
         @offerStartedAt, @offerEndsAt, @days, @bonus, @effective, @features::jsonb,
         @comm, @quick, 'pending', 'paying')
       RETURNING id`,
      {
        regno, pid: pkg.id, pcode: pkg.code, pname: pkg.name, amt: price,
        listPrice: Number(pkg.price),
        offerPrice: pkg.offer_active ? Number(pkg.offer_price) : null,
        offerStartedAt: pkg.offer_active ? pkg.offer_starts_at : null,
        offerEndsAt: pkg.offer_active ? pkg.offer_ends_at : null,
        days: Number(pkg.duration_days || 365), bonus: Number(pkg.bonus_days || 0),
        effective: Number(pkg.duration_days || 365) + Number(pkg.bonus_days || 0),
        features: JSON.stringify(pkg.features_json || []),
        comm: Number(pkg.commission_rate || 10), quick: Boolean(pkg.quick_delivery_included),
      }
    );
  } catch (e) {
    if (e.code === '23505') return bad(res, 'A Town Franchise purchase is already in progress or completed for your account. Refresh the page.');
    throw e;
  }

  // 2. Debit the E-Wallet (same columns and statement row as the other E-Wallet payments), in one transaction.
  let balanceAfter;
  try {
    balanceAfter = await db.tx('affiliate', async (t) => {
      const row = await t.queryOne(
        `UPDATE member_performance
         SET available_fund = COALESCE(available_fund, 0) - @amt,
             used_fund = COALESCE(used_fund, 0) + @amt
         WHERE regno = @regno AND COALESCE(available_fund, 0) >= @amt
         RETURNING available_fund`,
        { regno, amt: price }
      );
      if (!row) return null;
      await t.exec(
        `INSERT INTO tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
         VALUES (@regno, 'Dr', @amt, @regno, NOW(), @remark, 1, 1, 1, 1, @bal, 'TOWN FRANCHISE PACKAGE')`,
        { regno, amt: price, remark: `Town Franchise package: ${pkg.name} (purchase #${reserved.id})`, bal: Number(row.available_fund) }
      );
      return Number(row.available_fund);
    });
  } catch (e) {
    await db.exec(DB, 'DELETE FROM dbo.commerza_franchise_purchases WHERE id = @id', { id: reserved.id }).catch(() => {});
    throw e;
  }
  if (balanceAfter === null) {
    await db.exec(DB, 'DELETE FROM dbo.commerza_franchise_purchases WHERE id = @id', { id: reserved.id });
    return bad(res, `Insufficient Member E-Wallet balance. Required: ₹${price.toLocaleString('en-IN')}`);
  }

  // 3. Paid: confirm the purchase.
  const purchase = await db.queryOne(
    DB,
    "UPDATE dbo.commerza_franchise_purchases SET status = 'purchased', payment_status = 'paid_wallet', purchased_at = NOW() WHERE id = @id RETURNING *",
    { id: reserved.id }
  );

  res.status(201).json({
    status: 'true',
    message: `${pkg.name} purchased via E-Wallet! You can now send your Town Franchise registration request to Admin.`,
    walletBalance: balanceAfter,
    purchase,
  });
}));

router.post('/api/member/town-franchise/apply', auth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = Number(req.user?.plid || 0);
  if (!regno) return res.status(401).json({ status: 'false', message: 'Member login required' });

  const existing = await db.queryOne(
    DB,
    `SELECT id, approval_status FROM dbo.commerza_franchises
     WHERE member_regno = @regno
       AND (approval_status = 'pending' OR (approval_status = 'approved' AND (expires_at IS NULL OR expires_at > NOW())))
     ORDER BY id DESC LIMIT 1`,
    { regno }
  );
  if (existing) {
    return res.status(400).json({ status: 'false', message: `You already have a ${existing.approval_status} Town Franchise application.` });
  }

  const purchased = await db.queryOne(
    DB,
    "SELECT * FROM dbo.commerza_franchise_purchases WHERE member_regno = @regno AND status = 'purchased' AND payment_status = 'paid_wallet' ORDER BY id DESC LIMIT 1",
    { regno }
  );
  if (!purchased) {
    return res.status(403).json({
      status: 'false',
      message: 'Only members who have purchased a Town Franchise package can send a registration request to Admins.',
    });
  }

  const reusableFranchise = await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_franchises
     WHERE member_regno = @regno
       AND (
         approval_status = 'rejected'
         OR (approval_status = 'approved' AND expires_at IS NOT NULL AND expires_at <= NOW())
       )
     ORDER BY id DESC LIMIT 1`,
    { regno }
  );

  const b = req.body || {};
  const requestedPincode = str(b.requestedPincode);
  const branchName = str(b.branchName);
  const ownerName = str(b.ownerName);
  const phone = cleanMobile(b.phone);
  const email = str(b.email).toLowerCase();
  const place = str(b.place);
  const counterAddress = str(b.counterAddress);
  const password = String(b.password || '');

  const err = firstError([
    checkPin(requestedPincode, 'Requested pincode'),
    checkText(branchName, 'Branch name', { required: true, min: 3, max: 150 }),
    checkText(ownerName, 'Owner name', { required: true, min: 2, max: 150 }),
    checkMobile(phone),
    checkEmail(email, { required: false, max: 150 }),
    checkText(place, 'Place', { required: false, max: 100 }),
    checkText(counterAddress, 'Counter address', { required: false, max: 300 }),
    checkStrongPassword(password, { required: true }),
  ]);
  if (err) return bad(res, err);
  const taken = await identifierTaken({ phone, email, exceptId: reusableFranchise?.id });
  if (taken) return bad(res, taken);
  const clash = await pincodeClash([requestedPincode], reusableFranchise?.id);
  if (clash) return bad(res, `${clash}. Choose another pincode for your Town Franchise.`);

  const code = `FRN${String(regno).slice(-3)}${Math.floor(100 + Math.random() * 900)}`;
  const pwHash = hashStaffPassword(password);

  const values = {
    code,
    name: branchName,
    owner: ownerName,
    phone,
    email,
    addr: counterAddress,
    place,
    facility: `${branchName} Town Centre`,
    quick: Boolean(purchased.quick_delivery_included),
    comm: Number(purchased.commission_rate || 10),
    pwHash,
    regno,
    reqPin: requestedPincode,
    pkgId: purchased.package_id,
    pkgName: purchased.package_name,
    pkgAmt: Number(purchased.amount || 0),
    bonusDays: Number(purchased.bonus_days || 0),
    effectiveDays: Number(purchased.effective_days || purchased.duration_days || 365),
    features: JSON.stringify(purchased.features_json || []),
    existingId: reusableFranchise?.id || 0,
  };
  const fr = reusableFranchise
    ? await db.queryOne(
      DB,
      `UPDATE dbo.commerza_franchises
       SET name = @name, status = 'INACTIVE', owner_name = @owner, phone = @phone, email = @email,
           counter_address = @addr, place = @place, requested_pincode = @reqPin,
           facility_name = @facility, quick_delivery_enabled = @quick, commission_rate = @comm,
           password_hash = @pwHash, package_id = @pkgId, package_name = @pkgName,
           package_amount = @pkgAmt, payment_status = 'paid_wallet', approval_status = 'pending',
           bonus_days = @bonusDays, effective_days = @effectiveDays, features_json = @features::jsonb,
           reject_reason = '', approved_at = NULL, starts_at = NULL, expires_at = NULL, updated_at = NOW()
       WHERE id = @existingId RETURNING *`,
      values
    )
    : await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_franchises
        (code, name, tier, status, owner_name, phone, email, counter_address, place, pincode,
         facility_name, quick_delivery_enabled, commission_rate, password_hash,
         member_regno, requested_pincode, package_id, package_name, package_amount, payment_status, approval_status,
         bonus_days, effective_days, features_json)
       VALUES
        (@code, @name, 'Town', 'INACTIVE', @owner, @phone, @email, @addr, @place, '',
         @facility, @quick, @comm, @pwHash,
         @regno, @reqPin, @pkgId, @pkgName, @pkgAmt, 'paid_wallet', 'pending',
         @bonusDays, @effectiveDays, @features::jsonb)
       RETURNING *`,
      values
    );

  await db.exec(
    DB,
    "UPDATE dbo.commerza_franchise_purchases SET status = 'applied', franchise_id = @fid, applied_at = NOW() WHERE id = @pid",
    { fid: fr.id, pid: purchased.id }
  );

  res.status(201).json({
    status: 'true',
    message: 'Town Franchise registration request sent to Admin for pincode verification.',
    application: sanitizeFranchise(fr),
  });
}));

// ---- Auth ----
router.post('/api/franchise/login', authLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rawCode = String(req.body?.code || req.body?.franchiseCode || req.body?.identifier || '').trim();
  const codeUpper = rawCode.toUpperCase();
  const password = String(req.body?.password || '');
  if (!rawCode || !password) {
    return res.status(400).json({ status: 'false', message: 'Franchise code / phone / email and password are required' });
  }
  if (rawCode.length > 150 || password.length > 128) {
    return res.status(401).json({ status: 'false', message: 'Invalid franchise credentials' });
  }

  let fr = await db.queryOne(
    DB,
    `SELECT *, (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired FROM dbo.commerza_franchises
     WHERE UPPER(code) = @codeUpper OR (@raw <> '' AND LOWER(email) = LOWER(@raw)) OR (@mobile <> '' AND phone IN (@raw, @mobile))
     ORDER BY id DESC LIMIT 1`,
    { codeUpper, raw: rawCode, mobile: cleanMobile(rawCode) }
  );
  if (!fr) {
    fr = await db.queryOne(
      DB,
      `SELECT f.*, (f.expires_at IS NOT NULL AND f.expires_at <= NOW()) AS expired
       FROM dbo.portal_login pl
       JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
       JOIN dbo.commerza_franchises f ON f.member_regno = b.member_regno
       WHERE LOWER(pl.loginid) = LOWER(@raw)
         AND LOWER(COALESCE(b.business_type, '')) = 'town franchise'
       ORDER BY f.id DESC LIMIT 1`,
      { raw: rawCode }
    );
  }
  if (!fr) {
    const memberRow = await db.queryOne(
      'affiliate',
      `SELECT regno FROM dbo.member_master
       WHERE LOWER(loginid) = LOWER(@raw) OR LOWER(username) = LOWER(@raw)
          OR (@raw <> '' AND LOWER(emailid) = LOWER(@raw))
          OR (@mobile <> '' AND mobile IN (@raw, @mobile))
       LIMIT 1`,
      { raw: rawCode, mobile: cleanMobile(rawCode) }
    );
    if (memberRow?.regno) {
      fr = await db.queryOne(
        DB,
        `SELECT *, (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired
         FROM dbo.commerza_franchises
         WHERE member_regno = @regno
         ORDER BY id DESC LIMIT 1`,
        { regno: Number(memberRow.regno) }
      );
    }
  }
  if (!fr) {
    return res.status(401).json({ status: 'false', message: 'Invalid franchise credentials' });
  }
  if (String(fr.approval_status || '').toLowerCase() === 'pending') {
    return res.status(403).json({ status: 'false', message: 'Your Town Franchise account is pending Admin approval and pincode verification.' });
  }
  if (String(fr.approval_status || '').toLowerCase() === 'rejected') {
    return res.status(403).json({ status: 'false', message: 'Your Town Franchise application was rejected. Contact Admin.' });
  }
  if (String(fr.status || '').toUpperCase() !== 'ACTIVE') {
    return res.status(403).json({ status: 'false', message: 'Franchise account is inactive. Contact head office.' });
  }
  if (fr.expired) {
    await db.exec(DB, "UPDATE dbo.commerza_franchises SET status = 'INACTIVE', updated_at = NOW() WHERE id = @id", { id: fr.id });
    return res.status(403).json({ status: 'false', message: 'Town Franchise activation has expired. Renew the package to continue.' });
  }

  const check = verifyStaffPassword(fr.password_hash, password);
  if (!check.valid) {
    // Package-approved Town Franchises share their owning shop's password. This fallback also
    // synchronizes older franchises that were initially created with an unreachable random password.
    const shopLogin = await db.queryOne(DB, `
      SELECT pl.password
      FROM dbo.portal_login pl
      LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
      WHERE (@regno > 0 AND b.member_regno = @regno)
         OR LOWER(pl.loginid) = LOWER(@code)
         OR (@email <> '' AND LOWER(pl.loginid) = LOWER(@email))
      ORDER BY CASE WHEN LOWER(pl.loginid) = LOWER(@code) THEN 0 ELSE 1 END, pl.plid ASC
      LIMIT 1`, { regno: Number(fr.member_regno || 0), code: fr.code, email: fr.email || '' });
    const shopCheck = shopLogin ? verifyStaffPassword(shopLogin.password, password) : { valid: false };
    let memberPassValid = false;
    if (!shopCheck.valid && Number(fr.member_regno || 0) > 0) {
      const encPw = UtilityClass.Encryptword(password);
      const memMatch = await db.queryOne(
        'affiliate',
        `SELECT 1 AS ok FROM dbo.member_login WHERE regno = @regno AND password = @encPw LIMIT 1`,
        { regno: Number(fr.member_regno), encPw }
      );
      memberPassValid = Boolean(memMatch?.ok);
    }
    if (!shopCheck.valid && !memberPassValid) {
      return res.status(401).json({ status: 'false', message: 'Invalid franchise credentials' });
    }
    if (shopCheck.valid) {
      await db.exec(DB, 'UPDATE dbo.commerza_franchises SET password_hash = @hash, updated_at = NOW() WHERE id = @id', {
        id: fr.id, hash: hashStaffPassword(password),
      });
    }
  }

  // used by Email Ads to find recently active franchises
  await db.exec(DB, 'UPDATE dbo.commerza_franchises SET last_login_at = NOW() WHERE id = @id', { id: fr.id })
    .catch((e) => console.error('[franchise] could not record login time:', e.message));

  const tokenPayload = {
    userType: 'franchise',
    franchiseId: fr.id,
    did: fr.id,
    code: fr.code,
    name: fr.name,
    email: fr.email || '',
  };
  const authSession = await createSession({
    userType: 'franchise', subjectId: fr.id, subjectKey: fr.code, payload: tokenPayload,
  });

  res.json({
    status: 'true',
    token: authSession.token,
    refreshToken: authSession.refreshToken,
    expiresIn: authSession.expiresIn,
    franchise: sanitizeFranchise(fr),
  });
}));

router.post('/api/franchise/refresh', refreshLimiter, asyncHandler(async (req, res) => {
  const result = await rotateSession(req.body?.refreshToken || '', 'franchise', async (t, row) => {
    const fid = Number(row.subject_id || 0);
    const fr = await t.queryOne(
      `SELECT status, approval_status, expires_at,
              (expires_at IS NOT NULL AND expires_at <= NOW()) AS expired
       FROM dbo.commerza_franchises WHERE id = @fid`,
      { fid }
    );
    if (!fr || fr.expired || String(fr.status).toUpperCase() !== 'ACTIVE' || String(fr.approval_status).toLowerCase() !== 'approved') {
      return 'Your franchise account is no longer active.';
    }
    return null;
  });
  if (result.error) return res.status(401).json({ status: 'false', message: result.error, code: 'REFRESH_INVALID' });
  res.json({ status: 'true', token: result.token, refreshToken: result.refreshToken, expiresIn: result.expiresIn });
}));

router.post('/api/franchise/logout', ...guard, asyncHandler(async (req, res) => {
  await revokeSession(req.user?.sid);
  res.json({ status: 'true', message: 'Signed out' });
}));

// ---- Forgot password (email OTP) ----
/**
 * 1. POST /api/SendEmailOTP   { Email, Purpose: 'reset' }        emails a code
 * 2. POST /api/VerifyEmailOTP { Email, Otp, Purpose: 'reset' }   returns emailVerifiedToken
 * 3. POST /api/franchise/forgot-password { email, emailVerifiedToken, newPassword }
 * The token proves the caller controls the email, which must be the franchise's registered email.
 */
router.post('/api/franchise/forgot-password', authLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const email = str(req.body?.email).toLowerCase();
  const newPassword = String(req.body?.newPassword || '');
  const err = firstError([checkEmail(email, { required: true, max: 150 }), checkStrongPassword(newPassword, { required: true })]);
  if (err) return bad(res, err);
  if (!checkEmailVerifiedToken(req.body?.emailVerifiedToken, email, 'reset')) {
    return bad(res, 'Your email verification has expired. Request a new code and try again.');
  }
  const fr = await db.queryOne(DB, 'SELECT id, code, approval_status FROM dbo.commerza_franchises WHERE LOWER(email) = @email ORDER BY id DESC LIMIT 1', { email });
  if (!fr) return bad(res, 'No Town Franchise account uses this email. Ask Admin to reset your password.');
  if (String(fr.approval_status || 'approved').toLowerCase() === 'rejected') return bad(res, 'This Town Franchise application was rejected. Contact Admin.');
  await db.exec(DB, 'UPDATE dbo.commerza_franchises SET password_hash = @h, updated_at = NOW() WHERE id = @id', { id: fr.id, h: hashStaffPassword(newPassword) });
  res.json({ status: 'true', message: `Password changed for ${fr.code}. You can sign in now.`, code: fr.code });
}));

// ---- Profile & Password ----
router.get('/api/franchise/profile', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const fr = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });
  const pincodes = await db.query(
    DB,
    'SELECT pincode FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @fid AND is_active = true ORDER BY pincode',
    { fid }
  );
  res.json({
    status: 'true',
    franchise: sanitizeFranchise(fr),
    pincodes: pincodes.map((p) => p.pincode),
  });
}));

router.put('/api/franchise/profile', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const { quick_delivery_enabled } = b;
  const owner_name = b.owner_name !== undefined ? str(b.owner_name) : undefined;
  const phone = b.phone !== undefined ? cleanMobile(b.phone) : undefined;
  const email = b.email !== undefined ? str(b.email).toLowerCase() : undefined;
  const counter_address = b.counter_address !== undefined ? str(b.counter_address) : undefined;

  const err = firstError([
    owner_name !== undefined ? checkText(owner_name, 'Owner / Manager name', { required: true, min: 2, max: 150 }) : null,
    owner_name && !/^[A-Za-z][A-Za-z .'-]*$/.test(owner_name) ? 'Owner / Manager name can contain only letters, spaces, dots and hyphens' : null,
    phone !== undefined ? checkMobile(phone) : null,
    email !== undefined ? checkEmail(email, { required: false, max: 150 }) : null,
    counter_address !== undefined ? checkText(counter_address, 'Counter address', { required: true, min: 5, max: 300 }) : null,
    quick_delivery_enabled !== undefined && typeof quick_delivery_enabled !== 'boolean' ? 'Quick delivery must be true or false' : null,
  ]);
  if (err) return bad(res, err);
  const taken = await identifierTaken({ phone, email, exceptId: fid });
  if (taken) return bad(res, taken);

  await db.exec(
    DB,
    `UPDATE dbo.commerza_franchises
     SET owner_name = COALESCE(@owner_name, owner_name),
         phone = COALESCE(@phone, phone),
         email = COALESCE(@email, email),
         counter_address = COALESCE(@counter_address, counter_address),
         quick_delivery_enabled = COALESCE(@quick, quick_delivery_enabled),
         updated_at = NOW()
     WHERE id = @fid`,
    {
      fid,
      owner_name: owner_name ?? null,
      phone: phone ?? null,
      email: email ?? null,
      counter_address: counter_address ?? null,
      quick: typeof quick_delivery_enabled === 'boolean' ? quick_delivery_enabled : null,
    }
  );
  const fr = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  res.json({ status: 'true', message: 'Profile updated', franchise: sanitizeFranchise(fr) });
}));

router.put('/api/franchise/password', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (!currentPassword) return bad(res, 'Current password is required');
  const fr = await db.queryOne(DB, 'SELECT id, password_hash FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });

  const check = verifyStaffPassword(fr.password_hash, currentPassword);
  if (!check.valid) {
    return res.status(400).json({ status: 'false', message: 'Current password is incorrect' });
  }
  const err = checkStrongPassword(newPassword, { required: true });
  if (err) return res.status(400).json({ status: 'false', message: err });
  if (newPassword === currentPassword) return bad(res, 'New password must be different from the current password');

  const nextHash = hashStaffPassword(newPassword);
  await db.exec(
    DB,
    'UPDATE dbo.commerza_franchises SET password_hash = @nextHash, updated_at = NOW() WHERE id = @fid',
    { fid, nextHash }
  );
  res.json({ status: 'true', message: 'Password updated successfully' });
}));

// ---- Agents ----
let agentRiderColsReady = false;
async function ensureAgentRiderTypeColumns() {
  if (agentRiderColsReady) return;
  await db.exec(
    DB,
    `ALTER TABLE dbo.commerza_franchise_agents
       ADD COLUMN IF NOT EXISTS rider_type varchar(20) NOT NULL DEFAULT 'full_time';
     ALTER TABLE dbo.commerza_partner_staff
       ADD COLUMN IF NOT EXISTS employment_type varchar(20) NOT NULL DEFAULT 'full_time';`
  );
  agentRiderColsReady = true;
}

router.get('/api/franchise/agents', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensureAgentRiderTypeColumns();
  const fid = Number(req.user.franchiseId);
  const agents = await db.query(
    DB,
    `SELECT a.*,
            COALESCE(NULLIF(a.rider_type, ''), ps.employment_type, 'full_time') AS rider_type,
            COALESCE(ps.email, '') AS email,
            COALESCE(NULLIF(ps.vehicle_type, ''), 'Bike') AS vehicle_type,
            COALESCE(ps.license_number, '') AS license_number
     FROM dbo.commerza_franchise_agents a
     LEFT JOIN dbo.commerza_partner_staff ps
       ON ps.franchise_id = a.franchise_id AND ps.phone = a.phone AND ps.user_type = 'delivery_boy'
     WHERE a.franchise_id = @fid
     ORDER BY a.is_active DESC, a.id DESC`,
    { fid }
  );
  res.json({ status: 'true', agents });
}));

router.get('/api/franchise/agents/:id/details', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id);
  const agent = id && await db.queryOne(
    DB,
    'SELECT * FROM dbo.commerza_franchise_agents WHERE id = @id AND franchise_id = @fid LIMIT 1',
    { id, fid }
  );
  if (!agent) return res.status(404).json({ status: 'false', message: 'Agent not found' });

  const report = await getRiderSingleViewReport({ phone: agent.phone });
  res.json({
    status: 'true',
    data: {
      agent,
      ...(report || {
        rider: {
          id: agent.id,
          fullName: agent.name,
          phone: agent.phone || '',
          email: '',
          vehicleType: 'bike',
          vehicleNumber: agent.vehicle_no || '',
          isActive: Boolean(agent.is_active),
          isAvailable: false,
          lastLoginAt: null,
        },
        summary: {
          todayOnlineSeconds: 0,
          totalOrders: 0,
          deliveredCount: 0,
          todayEarnings: 0,
          totalEarnings: 0,
          codEarnings: 0,
          prepaidEarnings: 0,
          availableWalletBalance: 0,
          totalCodCollected: 0,
          totalCodDeposited: 0,
          codInHand: 0,
        },
        dailyOnlineReport: [],
        sessions: [],
        orders: [],
        cashDeposits: [],
        payoutHistory: [],
      }),
    },
  });
}));

router.post('/api/franchise/agents', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensureAgentRiderTypeColumns();
  const fid = Number(req.user.franchiseId);
  const v = await readAgentBody(req.body, fid, 0, false);
  if (v.error) return bad(res, v.error);

  const frPin = String(await db.scalar(DB, "SELECT COALESCE(pincode, '') FROM dbo.commerza_franchises WHERE id = @fid LIMIT 1", { fid }) || '').trim() || '670101';
  const staffEmail = v.values.email || `agent_${v.values.phone}@zzoon.in`;
  const staffPwHash = hashStaffPassword(v.values.password);

  const agent = await db.tx(DB, async (t) => {
    const row = await t.queryOne(
      `INSERT INTO dbo.commerza_franchise_agents (franchise_id, name, phone, vehicle_no, rider_type)
       VALUES (@fid, @name, @phone, @vehicle_no, @rider_type) RETURNING *`,
      { fid, name: v.values.name, phone: v.values.phone, vehicle_no: v.values.vehicle_no, rider_type: v.values.rider_type }
    );
    const existingStaff = await t.queryOne(
      `SELECT id FROM dbo.commerza_partner_staff WHERE phone = @phone OR LOWER(email) = LOWER(@email) LIMIT 1`,
      { phone: v.values.phone, email: staffEmail }
    );
    if (existingStaff) {
      await t.exec(
        `UPDATE dbo.commerza_partner_staff
         SET full_name = @name, email = @email, phone = @phone, password = @pw,
             vehicle_type = @vType, vehicle_number = @vNo, license_number = @lic,
             rider_scope = 'franchise', employment_type = @empType, franchise_id = @fid, pincode = @pin, is_active = true, updated_at = NOW()
         WHERE id = @id`,
        { id: existingStaff.id, name: v.values.name, email: staffEmail, phone: v.values.phone, pw: staffPwHash, vType: v.values.vehicle_type, vNo: v.values.vehicle_no, lic: v.values.license_number, empType: v.values.rider_type, fid, pin: frPin }
      );
    } else {
      await t.exec(
        `INSERT INTO dbo.commerza_partner_staff
           (pmid, user_type, role, full_name, email, phone, password, vehicle_type, vehicle_number, license_number, rider_scope, employment_type, franchise_id, pincode, is_active)
         VALUES
           (0, 'delivery_boy', 'delivery_boy', @name, @email, @phone, @pw, @vType, @vNo, @lic, 'franchise', @empType, @fid, @pin, true)`,
        { name: v.values.name, email: staffEmail, phone: v.values.phone, pw: staffPwHash, vType: v.values.vehicle_type, vNo: v.values.vehicle_no, lic: v.values.license_number, empType: v.values.rider_type, fid, pin: frPin }
      );
    }
    return row;
  });
  res.status(201).json({ status: 'true', message: 'Delivery agent added (Rider App login ready)', agent });
}));

async function readAgentBody(body, fid, exceptId, isEdit = false) {
  const b = body || {};
  const name = str(b.name);
  const phone = cleanMobile(b.phone);
  const email = str(b.email).toLowerCase();
  const password = String(b.password || '');
  const rider_type = str(b.rider_type).toLowerCase() === 'part_time' ? 'part_time' : 'full_time';
  const vehicle_type = ['Bike', 'Scooter', 'Van', 'Cycle'].includes(str(b.vehicle_type)) ? str(b.vehicle_type) : 'Bike';
  const vehicle_no = str(b.vehicle_no).toUpperCase();
  const license_number = str(b.license_number).toUpperCase();
  const err = firstError([
    checkText(name, 'Agent name', { required: true, min: 2, max: 150 }),
    name && !/^[A-Za-z][A-Za-z .'-]*$/.test(name) ? 'Agent name can contain only letters, spaces, dots and hyphens' : null,
    checkMobile(phone, 'Agent phone'),
    email ? checkEmail(email, { required: false, max: 150 }) : null,
    !isEdit ? (password.length < 4 ? 'Rider App password must be at least 4 characters' : null) : (password && password.length < 4 ? 'Rider App password must be at least 4 characters' : null),
    checkVehicle(vehicle_no),
  ]);
  if (err) return { error: err };
  const dup = await db.queryOne(DB, 'SELECT id FROM dbo.commerza_franchise_agents WHERE franchise_id = @fid AND phone = @phone AND id <> @id LIMIT 1', { fid, phone, id: exceptId });
  if (dup) return { error: 'You already have an agent with this phone number' };
  return { values: { name, phone, email, password, rider_type, vehicle_type, vehicle_no, license_number } };
}

router.put('/api/franchise/agents/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensureAgentRiderTypeColumns();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id);
  const existing = id && await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_agents WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!existing) return res.status(404).json({ status: 'false', message: 'Agent not found' });
  const v = await readAgentBody(req.body, fid, id, true);
  if (v.error) return bad(res, v.error);

  const agent = await db.tx(DB, async (t) => {
    const row = await t.queryOne(
      'UPDATE dbo.commerza_franchise_agents SET name = @name, phone = @phone, vehicle_no = @vehicle_no, rider_type = @rider_type WHERE id = @id RETURNING *',
      { id, name: v.values.name, phone: v.values.phone, vehicle_no: v.values.vehicle_no, rider_type: v.values.rider_type }
    );
    await t.exec(
      `UPDATE dbo.commerza_partner_staff
       SET full_name = @name,
           phone = @phone,
           email = CASE WHEN @email <> '' THEN @email ELSE email END,
           vehicle_type = @vType,
           vehicle_number = @vNo,
           license_number = CASE WHEN @lic <> '' THEN @lic ELSE license_number END,
           employment_type = @empType,
           password = CASE WHEN @pw <> '' THEN @pwHash ELSE password END,
           updated_at = NOW()
       WHERE franchise_id = @fid AND phone = @oldPhone`,
      {
        name: v.values.name,
        phone: v.values.phone,
        email: v.values.email,
        vType: v.values.vehicle_type,
        vNo: v.values.vehicle_no,
        lic: v.values.license_number,
        empType: v.values.rider_type,
        pw: v.values.password,
        pwHash: v.values.password ? hashStaffPassword(v.values.password) : '',
        fid,
        oldPhone: existing.phone,
      }
    );
    return row;
  });
  res.json({ status: 'true', message: 'Agent updated', agent });
}));

/** Agents are never deleted (shipments and pickups keep pointing at them): they are deactivated. */
router.post('/api/franchise/agents/:id/active', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id);
  if (typeof req.body?.isActive !== 'boolean') return bad(res, 'isActive must be true or false');
  const isActive = req.body.isActive;
  if (!isActive) {
    const busy = await db.scalar(
      DB,
      "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE agent_id = @id AND franchise_id = @fid AND status = 'out_for_delivery'",
      { id, fid }
    );
    if (busy > 0) return bad(res, `This agent has ${busy} shipment(s) out for delivery. Close them before deactivating.`);
  }
  const agent = await db.queryOne(
    DB,
    'UPDATE dbo.commerza_franchise_agents SET is_active = @isActive WHERE id = @id AND franchise_id = @fid RETURNING *',
    { id: id || 0, fid, isActive }
  );
  if (!agent) return res.status(404).json({ status: 'false', message: 'Agent not found' });
  res.json({ status: 'true', message: isActive ? 'Agent activated' : 'Agent deactivated', agent });
}));

// ---- Dashboard ----
router.get('/api/franchise/dashboard', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);

  const [
    fr,
    pendingPickups,
    inHand,
    outForDelivery,
    deliveredToday,
    ndr,
    openBags,
    activeAgents,
    bookedThisMonth,
    unassignedQuick,
    withAgentsCod,
    withYouCod,
    remittedThisMonth,
    earningsThisMonth,
    consignmentsInHand,
  ] = await Promise.all([
    db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchises WHERE id = @fid', { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_pickups WHERE franchise_id = @fid AND status = 'REQUESTED'", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status IN ('picked_up','in_hub')", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'out_for_delivery'", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'delivered' AND updated_at::date = CURRENT_DATE", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'ndr'", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_bags WHERE franchise_id = @fid AND status = 'OPEN'", { fid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_franchise_agents WHERE franchise_id = @fid AND is_active = true', { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND date_trunc('month', created_at) = date_trunc('month', NOW())", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND is_quick = true AND agent_id IS NULL AND status NOT IN ('delivered','rts','cancelled')", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(cod_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status = 'with_agent'", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(cod_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status = 'with_franchise'", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_cod_remittances WHERE franchise_id = @fid AND date_trunc('month', remitted_at) = date_trunc('month', NOW())", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(commission_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'delivered' AND date_trunc('month', updated_at) = date_trunc('month', NOW())", { fid }),
    db.query(
      DB,
      `SELECT s.*, a.name AS agent_name
       FROM dbo.commerza_franchise_shipments s
       LEFT JOIN dbo.commerza_franchise_agents a ON a.id = s.agent_id
       WHERE s.franchise_id = @fid AND s.status IN ('booked','picked_up','in_hub','out_for_delivery')
       ORDER BY s.created_at DESC
       LIMIT 10`,
      { fid }
    ),
  ]);

  res.json({
    status: 'true',
    franchise: sanitizeFranchise(fr),
    unassignedQuickCount: unassignedQuick || 0,
    kpis: {
      pendingPickups: pendingPickups || 0,
      inHand: inHand || 0,
      outForDelivery: outForDelivery || 0,
      deliveredToday: deliveredToday || 0,
      ndr: ndr || 0,
      openBags: openBags || 0,
      activeAgents: activeAgents || 0,
      bookedThisMonth: bookedThisMonth || 0,
    },
    codPosition: {
      withAgents: Number(withAgentsCod || 0),
      withYou: Number(withYouCod || 0),
      remittedThisMonth: Number(remittedThisMonth || 0),
    },
    earningsThisMonth: Number(earningsThisMonth || 0),
    consignmentsInHand,
  });
}));

// ---- Marketplace Incoming Orders -----------------------------------------------------------
router.get('/api/franchise/incoming-orders', ...guard, asyncHandler(async (req, res) => {
  const fid = Number(req.user.franchiseId);
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || 'awaiting_franchise_approval').trim().toLowerCase();
  const params = { fid };
  let where = 'r.franchise_id = @fid';
  if (status && status !== 'all') {
    where += ' AND r.routing_status = @status';
    params.status = status;
  }
  if (q) {
    where += ` AND (
      o.order_number ILIKE @q OR o.customer_name ILIKE @q OR o.delivery_pincode ILIKE @q
      OR COALESCE(o.warehouse_snapshot_json->>'name', '') ILIKE @q
      OR COALESCE(o.warehouse_snapshot_json->>'pincode', '') ILIKE @q
    )`;
    params.q = `%${q}%`;
  }
  const [orders, countRows] = await Promise.all([
    db.query(
      DB,
      `SELECT o.id, o.order_number, o.pmid, o.customer_name, o.customer_phone, o.customer_email,
              o.delivery_address, o.delivery_pincode, o.delivery_method, o.delivery_fee, o.delivery_distance_km,
              o.delivery_breakdown_json, o.warehouse_snapshot_json, o.subtotal, o.total_amount,
              o.payment_status, o.fulfillment_status, o.items_json, o.created_at,
              r.routing_mode, r.routing_status, r.routed_at, r.sla_due_at,
              r.reviewed_at, r.review_note, r.sent_to_shop_at, r.escalated_at
       FROM dbo.commerza_order_routing r
       JOIN dbo.commerza_orders o ON o.id = r.order_id
       WHERE ${where}
       ORDER BY r.sla_due_at ASC NULLS LAST, o.created_at DESC`,
      params
    ),
    db.query(
      DB,
      `SELECT r.routing_status, COUNT(*)::int AS cnt
       FROM dbo.commerza_order_routing r
       WHERE r.franchise_id = @fid
       GROUP BY r.routing_status`,
      { fid }
    ),
  ]);
  const counts = {
    awaiting_franchise_approval: 0,
    sent_to_shop: 0,
    franchise_rejected: 0,
    franchise_escalated: 0,
    all: 0,
  };
  for (const row of countRows) {
    const key = String(row.routing_status || '');
    const c = Number(row.cnt || 0);
    counts[key] = c;
    counts.all += c;
  }
  res.json({ status: 'true', orders, counts });
}));

router.get('/api/franchise/incoming-orders/:id', ...guard, asyncHandler(async (req, res) => {
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10);
  const order = await db.queryOne(
    DB,
    `SELECT o.*, r.routing_mode, r.franchise_id, r.routing_status, r.routed_at,
            r.reviewed_by, r.reviewed_at, r.review_note, r.sent_to_shop_at, r.sla_due_at,
            r.escalated_at
     FROM dbo.commerza_order_routing r
     JOIN dbo.commerza_orders o ON o.id = r.order_id
     WHERE r.order_id = @id AND r.franchise_id = @fid`,
    { id, fid }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Incoming order not found' });
  const events = await db.query(
    DB,
    `SELECT actor_type, actor_id, action, from_status, to_status, reason, metadata, created_at
     FROM dbo.commerza_order_routing_events
     WHERE order_id = @id ORDER BY created_at ASC, id ASC`,
    { id }
  );
  res.json({ status: 'true', order, events });
}));

router.post('/api/franchise/incoming-orders/:id/approve', ...guard, asyncHandler(async (req, res) => {
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10);
  const note = String(req.body?.remarks || '').trim().slice(0, 1000);
  const result = await db.tx(DB, async (t) => {
    const route = await t.queryOne(
      'SELECT * FROM dbo.commerza_order_routing WHERE order_id = @id AND franchise_id = @fid FOR UPDATE',
      { id, fid }
    );
    if (!route) return { error: 'NOT_FOUND' };
    if (route.routing_status === 'sent_to_shop') return { route, alreadyProcessed: true };
    if (route.routing_status !== 'awaiting_franchise_approval') return { error: 'CONFLICT', route };
    const order = await t.queryOne('SELECT * FROM dbo.commerza_orders WHERE id = @id FOR UPDATE', { id });
    const shopSlaMinutes = String(order?.delivery_method || '').toLowerCase() === 'local' ? 5 : 10;
    const updated = await t.queryOne(
      `UPDATE dbo.commerza_order_routing
       SET routing_status = 'sent_to_shop', reviewed_by = @fid, reviewed_at = NOW(),
           review_note = @note, sent_to_shop_at = NOW(),
           sla_due_at = NOW() + (@minutes::int * INTERVAL '1 minute'), updated_at = NOW()
       WHERE order_id = @id AND franchise_id = @fid
       RETURNING *`,
      { id, fid, note, minutes: shopSlaMinutes }
    );
    await t.exec(
      `INSERT INTO dbo.commerza_order_routing_events
         (order_id, actor_type, actor_id, action, from_status, to_status, reason)
       VALUES (@id, 'franchise', @fid, 'approved', 'awaiting_franchise_approval', 'sent_to_shop', @note)`,
      { id, fid, note }
    );
    return { route: updated, alreadyProcessed: false, order };
  });
  if (result.error === 'NOT_FOUND') return res.status(404).json({ status: 'false', message: 'Incoming order not found' });
  if (result.error === 'CONFLICT') {
    return res.status(409).json({ status: 'false', message: `Order is already ${result.route.routing_status}` });
  }
  if (!result.alreadyProcessed) {
    const order = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_orders WHERE id = @id', { id });
    if (order) {
      emitShopOrderEvent(Number(order.pmid), 'new_order', {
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
  res.json({ status: 'true', message: 'Order approved and sent to the shop', routing: result.route, idempotent: result.alreadyProcessed });
}));

router.post('/api/franchise/incoming-orders/:id/reject', ...guard, asyncHandler(async (req, res) => {
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return bad(res, 'A rejection reason is required');
  if (reason.length > 1000) return bad(res, 'Rejection reason cannot exceed 1000 characters');
  const result = await db.tx(DB, async (t) => {
    const route = await t.queryOne(
      'SELECT * FROM dbo.commerza_order_routing WHERE order_id = @id AND franchise_id = @fid FOR UPDATE',
      { id, fid }
    );
    if (!route) return { error: 'NOT_FOUND' };
    if (route.routing_status !== 'awaiting_franchise_approval') return { error: 'CONFLICT', status: route.routing_status };
    const updated = await t.queryOne(
      `UPDATE dbo.commerza_order_routing
       SET routing_status = 'franchise_rejected', reviewed_by = @fid, reviewed_at = NOW(),
           review_note = @reason, sla_due_at = NULL, updated_at = NOW()
       WHERE order_id = @id AND franchise_id = @fid RETURNING *`,
      { id, fid, reason }
    );
    await t.exec(
      `INSERT INTO dbo.commerza_order_routing_events
         (order_id, actor_type, actor_id, action, from_status, to_status, reason)
       VALUES (@id, 'franchise', @fid, 'rejected', 'awaiting_franchise_approval', 'franchise_rejected', @reason)`,
      { id, fid, reason }
    );
    return { route: updated };
  });
  if (result.error === 'NOT_FOUND') return res.status(404).json({ status: 'false', message: 'Incoming order not found' });
  if (result.error === 'CONFLICT') return res.status(409).json({ status: 'false', message: `Order is already ${result.status}` });
  res.json({ status: 'true', message: 'Order rejection recorded for Admin review', routing: result.route });
}));

router.post('/api/franchise/incoming-orders/:id/escalate', ...guard, asyncHandler(async (req, res) => {
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return bad(res, 'An escalation reason is required');
  if (reason.length > 1000) return bad(res, 'Escalation reason cannot exceed 1000 characters');
  const result = await db.tx(DB, async (t) => {
    const route = await t.queryOne(
      'SELECT * FROM dbo.commerza_order_routing WHERE order_id = @id AND franchise_id = @fid FOR UPDATE',
      { id, fid }
    );
    if (!route) return { error: 'NOT_FOUND' };
    if (route.routing_status !== 'awaiting_franchise_approval') return { error: 'CONFLICT', status: route.routing_status };
    const updated = await t.queryOne(
      `UPDATE dbo.commerza_order_routing
       SET routing_status = 'franchise_escalated', reviewed_by = @fid, reviewed_at = NOW(),
           review_note = @reason, escalated_at = NOW(), sla_due_at = NULL, updated_at = NOW()
       WHERE order_id = @id AND franchise_id = @fid RETURNING *`,
      { id, fid, reason }
    );
    await t.exec(
      `INSERT INTO dbo.commerza_order_routing_events
         (order_id, actor_type, actor_id, action, from_status, to_status, reason)
       VALUES (@id, 'franchise', @fid, 'escalated', 'awaiting_franchise_approval', 'franchise_escalated', @reason)`,
      { id, fid, reason }
    );
    return { route: updated };
  });
  if (result.error === 'NOT_FOUND') return res.status(404).json({ status: 'false', message: 'Incoming order not found' });
  if (result.error === 'CONFLICT') return res.status(409).json({ status: 'false', message: `Order is already ${result.status}` });
  res.json({ status: 'true', message: 'Order escalated to Admin', routing: result.route });
}));

// ---- Shipments & New Booking ----
/** Allowed next steps for a shipment. ndr = delivery attempt failed; rts = returned to sender. */
const SHIPMENT_FLOW = {
  booked: ['picked_up', 'cancelled'],
  picked_up: ['in_hub'],
  in_hub: ['out_for_delivery', 'rts'],
  out_for_delivery: ['delivered', 'ndr'],
  ndr: ['out_for_delivery', 'rts'],
  delivered: [],
  rts: [],
  cancelled: [],
};
router.get('/api/franchise/shipments', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || '').trim();
  const page = Math.max(1, Math.min(100000, parseInt(req.query.page, 10) || 1));
  const limit = Math.max(10, Math.min(100, parseInt(req.query.limit, 10) || 25));

  const conds = ['s.franchise_id = @fid'];
  const params = { fid };
  if (status && status !== 'all') {
    conds.push('LOWER(s.status) = LOWER(@status)');
    params.status = status;
  }
  if (q) {
    conds.push(`(
      s.awb ILIKE @q
      OR COALESCE(s.receiver_json->>'name', '') ILIKE @q
      OR COALESCE(s.receiver_json->>'phone', '') ILIKE @q
      OR COALESCE(s.sender_json->>'name', '') ILIKE @q
    )`);
    params.q = `%${q}%`;
  }

  params.limit = limit;
  params.offset = (page - 1) * limit;
  const [shipments, total] = await Promise.all([db.query(
    DB,
    `SELECT s.*, a.name AS agent_name
     FROM dbo.commerza_franchise_shipments s
     LEFT JOIN dbo.commerza_franchise_agents a ON a.id = s.agent_id
     WHERE ${conds.join(' AND ')}
     ORDER BY s.created_at DESC
     LIMIT @limit OFFSET @offset`,
    params
  ), db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments s WHERE ${conds.join(' AND ')}`, params)]);
  res.json({ status: 'true', shipments, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(Number(total || 0) / limit)) } });
}));

router.post('/api/franchise/bookings/quote', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const actualKg = Number(b.actualWeightKg);
  const len = Number(b.lengthCm || 0), br = Number(b.breadthCm || 0), ht = Number(b.heightCm || 0);
  const err = firstError([
    checkPin(b.senderPincode, 'Sender pincode'), checkPin(b.receiverPincode, 'Receiver pincode'),
    checkNumber(actualKg, 'Actual weight (kg)', { required: true, min: 0.1, max: 100 }),
    checkNumber(len, 'Length (cm)', { required: false, min: 0, max: 300 }),
    checkNumber(br, 'Breadth (cm)', { required: false, min: 0, max: 300 }),
    checkNumber(ht, 'Height (cm)', { required: false, min: 0, max: 300 }),
  ]);
  if (err) return bad(res, err);
  const fr = await db.queryOne(DB, 'SELECT commission_rate FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  const volumetricWeightKg = len && br && ht ? Number(((len * br * ht) / 5000).toFixed(3)) : 0;
  const chargeableWeightKg = Math.max(actualKg, volumetricWeightKg);
  const paymentMode = String(b.paymentMode || 'prepaid').toLowerCase() === 'cod' ? 'cod' : 'prepaid';
  const freightAmount = Number((Math.max(50, chargeableWeightKg * 60) + (paymentMode === 'cod' ? 25 : 0)).toFixed(2));
  const commissionAmount = Number((freightAmount * Number(fr?.commission_rate || 10) / 100).toFixed(2));
  const edd = new Date(); edd.setDate(edd.getDate() + 3);
  res.json({ status: 'true', serviceable: true, quote: { actualWeightKg: actualKg, volumetricWeightKg, chargeableWeightKg, freightAmount, commissionAmount, edd: edd.toISOString().slice(0, 10) } });
}));

router.post('/api/franchise/bookings', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const idempotencyKey = str(req.get('Idempotency-Key'));
  if (idempotencyKey && !/^[A-Za-z0-9._:-]{8,100}$/.test(idempotencyKey)) return bad(res, 'Invalid Idempotency-Key');
  if (idempotencyKey) {
    const existing = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND idempotency_key = @key', { fid, key: idempotencyKey });
    if (existing) return res.json({ status: 'true', shipment: existing, message: `Booking already created (${existing.awb})`, idempotent: true });
  }

  const fr = await db.queryOne(DB, 'SELECT pincode, commission_rate FROM dbo.commerza_franchises WHERE id = @fid', { fid });

  const party = (p, who) => {
    const o = p || {};
    const name = str(o.name);
    return {
      values: { name, phone: cleanMobile(o.phone), pincode: str(o.pincode), address: str(o.address), city: str(o.city) },
      error: firstError([
        checkText(name, `${who} name`, { required: true, min: 2, max: 150 }),
        checkMobile(o.phone, `${who} phone`),
        checkPin(o.pincode, `${who} pincode`),
        checkText(o.address, `${who} address`, { required: true, min: 5, max: 300 }),
        checkText(o.city, `${who} city`, { required: false, max: 100 }),
      ]),
    };
  };
  const sender = party(b.sender, 'Sender');
  const receiver = party(b.receiver, 'Receiver');
  const isCod = String(b.paymentMode || 'prepaid').toLowerCase() === 'cod';
  const vErr = firstError([
    ['prepaid', 'cod'].includes(String(b.paymentMode || 'prepaid').toLowerCase()) ? null : 'Payment mode must be prepaid or cod',
    sender.error,
    receiver.error,
    checkNumber(b.actualWeightKg, 'Actual weight (kg)', { required: true, min: 0.1, max: 100 }),
    checkNumber(b.lengthCm, 'Length (cm)', { required: false, min: 0, max: 300 }),
    checkNumber(b.breadthCm, 'Breadth (cm)', { required: false, min: 0, max: 300 }),
    checkNumber(b.heightCm, 'Height (cm)', { required: false, min: 0, max: 300 }),
    b.pieces !== undefined && b.pieces !== '' && !(Number.isInteger(Number(b.pieces)) && Number(b.pieces) >= 1 && Number(b.pieces) <= 50) ? 'Pieces must be a whole number from 1 to 50' : null,
    checkNumber(b.declaredValue, 'Declared value', { required: false, min: 0, max: 1000000 }),
    isCod ? checkNumber(b.codAmount, 'COD amount', { required: true, min: 1, max: 100000 }) : null,
    checkText(b.contents, 'Contents', { required: true, min: 2, max: 200 }),
    checkText(b.orderRef, 'Order reference', { required: false, max: 80 }),
    checkText(b.paymentRef, 'Payment reference', { required: false, max: 80 }),
  ]);
  if (vErr) return bad(res, vErr);
  b.sender = sender.values;
  b.receiver = receiver.values;

  const actualKg = Math.max(0.1, Number(b.actualWeightKg || 0.5));
  const len = Number(b.lengthCm || 0);
  const br = Number(b.breadthCm || 0);
  const ht = Number(b.heightCm || 0);
  const volKg = len > 0 && br > 0 && ht > 0 ? Number(((len * br * ht) / 5000).toFixed(3)) : 0;
  const chargeableKg = Math.max(actualKg, volKg);

  const paymentMode = String(b.paymentMode || 'prepaid').toLowerCase() === 'cod' ? 'cod' : 'prepaid';
  const codAmount = paymentMode === 'cod' ? Math.max(0, Number(b.codAmount || b.declaredValue || 0)) : 0;
  const freightAmount = Number((Math.max(50, chargeableKg * 60) + (paymentMode === 'cod' ? 25 : 0)).toFixed(2));
  const commissionAmount = Number(((freightAmount * Number(fr?.commission_rate || 10)) / 100).toFixed(2));

  const awb = genCode('CG');
  const eddDate = new Date();
  eddDate.setDate(eddDate.getDate() + 3);

  const shipment = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_shipments
      (awb, franchise_id, booking_source, payment_mode, sender_json, receiver_json, origin_pincode, dest_pincode,
       pieces, actual_weight_kg, volumetric_weight_kg, chargeable_weight_kg, declared_value, contents, order_ref,
       is_fragile, freight_amount, cod_amount, paid_by, amount_collected, payment_ref, status, edd, commission_amount, idempotency_key)
     VALUES
      (@awb, @fid, @bookingSource, @paymentMode, @sender::jsonb, @receiver::jsonb, @originPin, @destPin,
       @pieces, @actualKg, @volKg, @chargeableKg, @declaredValue, @contents, @orderRef,
       @fragile, @freight, @codAmount, @paidBy, @collected, @payRef, 'booked', @edd, @commission, @idempotencyKey)
     RETURNING *`,
    {
      awb,
      fid,
      bookingSource: String(b.bookingSource || 'walk_in'),
      paymentMode,
      sender: JSON.stringify(b.sender || {}),
      receiver: JSON.stringify(b.receiver || {}),
      originPin: String(b.sender?.pincode || fr?.pincode || ''),
      destPin: String(b.receiver?.pincode || ''),
      pieces: Math.max(1, parseInt(b.pieces || 1, 10) || 1),
      actualKg,
      volKg,
      chargeableKg,
      declaredValue: Number(b.declaredValue || 0),
      contents: String(b.contents || ''),
      orderRef: String(b.orderRef || ''),
      fragile: Boolean(b.isFragile),
      freight: freightAmount,
      codAmount,
      paidBy: String(b.paidBy || 'unpaid'),
      collected: Number(b.amountCollected || 0),
      payRef: String(b.paymentRef || ''),
      edd: eddDate.toISOString().slice(0, 10),
      commission: commissionAmount,
      idempotencyKey: idempotencyKey || null,
    }
  );

  if (shipment) orderEmails.notifyFranchiseShipmentUpdate(shipment, 'created');
  res.json({ status: 'true', shipment, message: `Booking created (${awb})` });
}));

router.post('/api/franchise/shipments/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id) || 0;
  const { agentId } = req.body || {};
  const nextStatus = str(req.body?.status).toLowerCase();

  const current = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_shipments WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!current) return res.status(404).json({ status: 'false', message: 'Shipment not found' });
  const allowedNext = SHIPMENT_FLOW[current.status] || [];
  if (!allowedNext.includes(nextStatus)) {
    return bad(res, allowedNext.length
      ? `A ${current.status.replace(/_/g, ' ')} shipment can only move to: ${allowedNext.map((s) => s.replace(/_/g, ' ')).join(', ')}`
      : `A ${current.status.replace(/_/g, ' ')} shipment cannot be changed any more`);
  }
  let agent = null;
  if (agentId !== undefined && agentId !== null && agentId !== '') {
    agent = await ownActiveAgent(fid, agentId);
    if (!agent) return bad(res, 'Select one of your active delivery agents');
  }
  if (nextStatus === 'out_for_delivery' && !agent && !current.agent_id) {
    return bad(res, 'Assign a delivery agent before sending the shipment out for delivery');
  }
  const reason = str(req.body?.reason);
  if (['ndr', 'cancelled', 'rts'].includes(nextStatus)) {
    const rErr = checkText(reason, 'Reason', { required: true, min: 3, max: 200 });
    if (rErr) return bad(res, rErr);
  }

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_shipments
     SET status = @status::text,
         agent_id = COALESCE(@agentId, agent_id),
         cod_status = CASE WHEN payment_mode = 'cod' AND @status::text = 'delivered' THEN 'with_agent' ELSE cod_status END,
         status_note = CASE WHEN @reason::text <> '' THEN @reason::text ELSE status_note END,
         updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid AND status = @from
     RETURNING *`,
    { id, fid, status: nextStatus, from: current.status, agentId: agent ? agent.id : null, reason }
  );
  if (!updated) return res.status(409).json({ status: 'false', message: 'The shipment changed meanwhile. Refresh and try again.' });
  res.json({ status: 'true', message: `Shipment ${updated.awb} is now ${nextStatus.replace(/_/g, ' ')}`, shipment: updated });
}));

/** The agent hands the COD cash they collected over to the franchise counter. */
router.post('/api/franchise/shipments/:id/cod-collected', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_shipments SET cod_status = 'with_franchise', updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid AND payment_mode = 'cod' AND status = 'delivered' AND cod_status = 'with_agent'
     RETURNING *`,
    { id: posId(req.params.id) || 0, fid }
  );
  if (!updated) return bad(res, 'Only a delivered COD shipment whose cash is still with the agent can be marked as received');
  res.json({ status: 'true', message: `₹${updated.cod_amount} received from the agent for ${updated.awb}`, shipment: updated });
}));

router.post('/api/franchise/shipments/:id/proof', ...guard, proofUpload.single('proof'), asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId), id = posId(req.params.id) || 0;
  const shipment = await db.queryOne(DB, 'SELECT id, awb, status FROM dbo.commerza_franchise_shipments WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!shipment) return res.status(404).json({ status: 'false', message: 'Shipment not found' });
  if (!['out_for_delivery', 'delivered', 'ndr'].includes(shipment.status)) return bad(res, 'Delivery proof can only be added during or after a delivery attempt');
  const url = await saveProof(req.file, `shipments/${id}`);
  await db.exec(DB, 'UPDATE dbo.commerza_franchise_shipments SET delivery_proof_url = @url, updated_at = NOW() WHERE id = @id AND franchise_id = @fid', { id, fid, url });
  res.status(201).json({ status: 'true', message: `Proof saved for ${shipment.awb}`, proofUrl: url });
}));

// ---- Pickups ----
router.get('/api/franchise/pickups', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || '').trim();
  const date = String(req.query.date || '').trim();

  const conds = ['p.franchise_id = @fid'];
  const params = { fid };
  if (status && status !== 'all') {
    conds.push('UPPER(p.status) = UPPER(@status)');
    params.status = status;
  }
  if (date) {
    conds.push('p.pickup_date = @date::date');
    params.date = date;
  }
  if (q) {
    conds.push('(p.pickup_code ILIKE @q OR p.seller_name ILIKE @q OR p.contact_phone ILIKE @q)');
    params.q = `%${q}%`;
  }

  const pickups = await db.query(
    DB,
    `SELECT p.*, a.name AS agent_name, s.awb
     FROM dbo.commerza_franchise_pickups p
     LEFT JOIN dbo.commerza_franchise_agents a ON a.id = p.agent_id
     LEFT JOIN dbo.commerza_franchise_shipments s ON s.id = p.shipment_id
     WHERE ${conds.join(' AND ')}
     ORDER BY p.created_at DESC
     LIMIT 200`,
    params
  );
  res.json({ status: 'true', pickups });
}));

const PICKUP_SLOTS = ['Any time', '09:00-12:00', '12:00-15:00', '15:00-18:00', '18:00-21:00'];
/** Allowed next steps for a pickup request. */
const PICKUP_FLOW = {
  REQUESTED: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['ASSIGNED', 'COMPLETED', 'FAILED', 'CANCELLED'],
  FAILED: ['ASSIGNED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

router.post('/api/franchise/pickups', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const pincode = str(b.pincode);
  const pickupDate = str(b.pickup_date);
  const slot = str(b.slot) || 'Any time';
  const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + (5.5 * 3600 + 30 * 86400) * 1000).toISOString().slice(0, 10);

  const err = firstError([
    checkText(b.seller_name, 'Seller name', { required: true, min: 2, max: 150 }),
    checkMobile(b.contact_phone, 'Contact phone'),
    checkText(b.address, 'Pickup address', { required: true, min: 5, max: 300 }),
    checkPin(pincode),
    PICKUP_SLOTS.includes(slot) ? null : 'Select a valid pickup slot',
    pickupDate && !isDate(pickupDate) ? 'Pickup date is invalid' : null,
    pickupDate && pickupDate < today ? 'Pickup date cannot be in the past' : null,
    pickupDate && pickupDate > maxDate ? 'Pickup date can be at most 30 days ahead' : null,
    !(Number.isInteger(Number(b.expected_pieces ?? 1)) && Number(b.expected_pieces ?? 1) >= 1 && Number(b.expected_pieces ?? 1) <= 100)
      ? 'Expected pieces must be a whole number from 1 to 100' : null,
  ]);
  if (err) return bad(res, err);
  const pins = await territoryPincodes(fid);
  if (!pins.includes(pincode)) return bad(res, `Pickup pincode must be in your territory (${pins.join(', ') || 'none assigned'})`);

  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_pickups
      (pickup_code, franchise_id, seller_name, contact_phone, address, pincode, slot, pickup_date, expected_pieces)
     VALUES
      (@code, @fid, @seller, @phone, @address, @pin, @slot, COALESCE(@pdate::date, CURRENT_DATE), @pieces)
     RETURNING *`,
    {
      code: genCode('PK'),
      fid,
      seller: str(b.seller_name),
      phone: cleanMobile(b.contact_phone),
      address: str(b.address),
      pin: pincode,
      slot,
      pdate: pickupDate || null,
      pieces: Number(b.expected_pieces ?? 1),
    }
  );
  res.status(201).json({ status: 'true', message: `Pickup ${row.pickup_code} created`, pickup: row });
}));

router.post('/api/franchise/pickups/:id/action', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id) || 0;
  const { agentId, collectedPieces } = req.body || {};
  const current = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_pickups WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!current) return res.status(404).json({ status: 'false', message: 'Pickup not found' });

  // Assigning an agent without a status means ASSIGNED.
  const nextStatus = str(req.body?.status).toUpperCase() || (agentId ? 'ASSIGNED' : '');
  const allowedNext = PICKUP_FLOW[current.status] || [];
  if (!allowedNext.includes(nextStatus)) {
    return bad(res, allowedNext.length
      ? `A ${current.status} pickup can only move to: ${[...new Set(allowedNext)].join(', ')}`
      : `A ${current.status} pickup cannot be changed any more`);
  }

  let agent = null;
  if (nextStatus === 'ASSIGNED') {
    agent = await ownActiveAgent(fid, agentId);
    if (!agent) return bad(res, 'Select one of your active delivery agents');
  }
  let collected = null;
  if (nextStatus === 'COMPLETED') {
    collected = Number(collectedPieces ?? current.expected_pieces);
    if (!Number.isInteger(collected) || collected < 1 || collected > 100) {
      return bad(res, 'Collected pieces must be a whole number from 1 to 100');
    }
  }
  const reason = str(req.body?.reason);
  if (['FAILED', 'CANCELLED'].includes(nextStatus)) {
    const rErr = checkText(reason, 'Reason', { required: true, min: 3, max: 200 });
    if (rErr) return bad(res, rErr);
  }

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_pickups
     SET agent_id = COALESCE(@agentId, agent_id),
         status = @status,
         collected_pieces = COALESCE(@collected, collected_pieces),
         status_note = CASE WHEN @reason::text <> '' THEN @reason::text ELSE status_note END,
         updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid AND status = @from
     RETURNING *`,
    { id, fid, from: current.status, status: nextStatus, agentId: agent ? agent.id : null, collected, reason }
  );
  if (!updated) return res.status(409).json({ status: 'false', message: 'The pickup changed meanwhile. Refresh and try again.' });
  res.json({ status: 'true', message: `Pickup ${updated.pickup_code} is now ${nextStatus}`, pickup: updated });
}));

router.post('/api/franchise/pickups/:id/proof', ...guard, proofUpload.single('proof'), asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId), id = posId(req.params.id) || 0;
  const pickup = await db.queryOne(DB, 'SELECT id, pickup_code, status FROM dbo.commerza_franchise_pickups WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!pickup) return res.status(404).json({ status: 'false', message: 'Pickup not found' });
  if (!['IN_PROGRESS', 'COMPLETED'].includes(pickup.status)) return bad(res, 'Pickup proof can only be added after the pickup starts');
  const url = await saveProof(req.file, `pickups/${id}`);
  await db.exec(DB, 'UPDATE dbo.commerza_franchise_pickups SET proof_url = @url, updated_at = NOW() WHERE id = @id AND franchise_id = @fid', { id, fid, url });
  res.status(201).json({ status: 'true', message: `Proof saved for ${pickup.pickup_code}`, proofUrl: url });
}));

// ---- Bags & Manifests ----
/** OPEN (add/remove parcels) -> SEALED (seal no.) -> DISPATCHED (vehicle) -> RECEIVED. */
const BAG_FLOW = { OPEN: ['SEALED'], SEALED: ['OPEN', 'DISPATCHED'], DISPATCHED: ['RECEIVED'], RECEIVED: [] };

router.get('/api/franchise/bags', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || '').trim();
  const conds = ['b.franchise_id = @fid'];
  const params = { fid };
  if (status && status !== 'all') {
    conds.push('UPPER(b.status) = UPPER(@status)');
    params.status = status;
  }
  if (q) {
    conds.push('(b.bag_code ILIKE @q OR b.vehicle_no ILIKE @q)');
    params.q = `%${q}%`;
  }
  const bags = await db.query(
    DB,
    `SELECT b.*,
            (SELECT COUNT(*)::int FROM dbo.commerza_franchise_bag_items bi WHERE bi.bag_id = b.id) AS item_count
     FROM dbo.commerza_franchise_bags b
     WHERE ${conds.join(' AND ')}
     ORDER BY b.created_at DESC
     LIMIT 100`,
    params
  );
  res.json({ status: 'true', bags });
}));

router.get('/api/franchise/bags/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const bag = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_bags WHERE id = @id AND franchise_id = @fid', { id: posId(req.params.id) || 0, fid });
  if (!bag) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  const items = await db.query(
    DB,
    `SELECT s.id, s.awb, s.status, s.dest_pincode, s.pieces, s.chargeable_weight_kg, s.receiver_json
     FROM dbo.commerza_franchise_bag_items bi JOIN dbo.commerza_franchise_shipments s ON s.id = bi.shipment_id
     WHERE bi.bag_id = @id ORDER BY bi.id`,
    { id: bag.id }
  );
  res.json({ status: 'true', bag, items });
}));

router.get('/api/franchise/bags/:id/manifest', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id) || 0;
  const bag = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_bags WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!bag) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  const items = await db.query(
    DB,
    `SELECT s.awb, s.status, s.origin_pincode, s.dest_pincode, s.pieces,
            s.chargeable_weight_kg, s.receiver_json
     FROM dbo.commerza_franchise_bag_items bi
     JOIN dbo.commerza_franchise_shipments s ON s.id = bi.shipment_id
     WHERE bi.bag_id = @id ORDER BY bi.id`,
    { id }
  );
  const safeCode = String(bag.bag_code || `bag-${id}`).replace(/[^A-Za-z0-9_-]/g, '-');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="manifest-${safeCode}.pdf"`);
  const pdf = new PDFDocument({ margin: 42, size: 'A4' });
  pdf.on('error', (error) => { if (!res.headersSent) res.status(500).end(); else res.destroy(error); });
  pdf.pipe(res);
  pdf.fontSize(20).text('ZzOON Franchise Manifest');
  pdf.moveDown(0.5).fontSize(11);
  pdf.text(`Bag: ${bag.bag_code}`);
  pdf.text(`Direction: ${bag.direction || '-'}`);
  pdf.text(`Route: ${bag.origin_pincode || '-'} to ${bag.dest_pincode || '-'}`);
  pdf.text(`Status: ${bag.status}   Seal: ${bag.seal_no || '-'}   Vehicle: ${bag.vehicle_no || '-'}`);
  pdf.text(`Generated: ${new Date().toISOString()}`);
  pdf.moveDown().fontSize(12).text(`Parcels (${items.length})`, { underline: true });
  items.forEach((item, index) => {
    const receiver = typeof item.receiver_json === 'string' ? JSON.parse(item.receiver_json) : (item.receiver_json || {});
    pdf.moveDown(0.45).fontSize(10).text(`${index + 1}. ${item.awb} | ${item.origin_pincode || '-'} -> ${item.dest_pincode || '-'} | ${item.pieces} pc | ${item.chargeable_weight_kg} kg`);
    pdf.fontSize(9).fillColor('#555555').text(`   Receiver: ${receiver.name || '-'} ${receiver.phone ? `| ${receiver.phone}` : ''}`).fillColor('#000000');
    if (pdf.y > 740) pdf.addPage();
  });
  pdf.moveDown(2).fontSize(10).text('Handover by: ____________________    Received by: ____________________');
  pdf.end();
}));

router.post('/api/franchise/bags', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const direction = str(b.direction || 'outbound').toLowerCase();
  const err = firstError([
    ['outbound', 'inbound'].includes(direction) ? null : 'Direction must be outbound or inbound',
    checkText(b.from_hub, 'From hub', { required: true, min: 2, max: 150 }),
    checkText(b.to_hub, 'To hub', { required: true, min: 2, max: 150 }),
    str(b.from_hub) && str(b.from_hub).toLowerCase() === str(b.to_hub).toLowerCase() ? 'From hub and To hub must be different' : null,
    checkVehicle(b.vehicle_no),
    checkText(b.seal_no, 'Seal number', { required: false, max: 50 }),
  ]);
  if (err) return bad(res, err);
  const bag = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_bags
      (bag_code, franchise_id, direction, from_hub, to_hub, vehicle_no, seal_no, status)
     VALUES
      (@code, @fid, @dir, @fromHub, @toHub, @vehicle, @seal, 'OPEN')
     RETURNING *`,
    {
      code: genCode('BAG'),
      fid,
      dir: direction,
      fromHub: str(b.from_hub),
      toHub: str(b.to_hub),
      vehicle: str(b.vehicle_no).toUpperCase(),
      seal: str(b.seal_no).toUpperCase(),
    }
  );
  res.status(201).json({ status: 'true', message: `Bag ${bag.bag_code} opened`, bag });
}));

/** Add a parcel (by AWB) to an OPEN bag: it must be this franchise's, in the hub, and not in another unreceived bag. */
router.post('/api/franchise/bags/:id/items', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const awb = str(req.body?.awb).toUpperCase();
  if (!/^[A-Z0-9-]{6,40}$/.test(awb)) return bad(res, 'Enter a valid AWB number');
  const bag = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_bags WHERE id = @id AND franchise_id = @fid', { id: posId(req.params.id) || 0, fid });
  if (!bag) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  if (bag.status !== 'OPEN') return bad(res, 'Parcels can only be added to an OPEN bag');
  const s = await db.queryOne(DB, 'SELECT id, awb, status FROM dbo.commerza_franchise_shipments WHERE UPPER(awb) = @awb AND franchise_id = @fid', { awb, fid });
  if (!s) return bad(res, `AWB ${awb} is not one of your shipments`);
  if (s.status !== 'in_hub') return bad(res, `AWB ${awb} is ${s.status.replace(/_/g, ' ')}; only parcels in the hub can be bagged`);
  const inBag = await db.queryOne(
    DB,
    `SELECT b.bag_code FROM dbo.commerza_franchise_bag_items bi JOIN dbo.commerza_franchise_bags b ON b.id = bi.bag_id
     WHERE bi.shipment_id = @sid AND b.status <> 'RECEIVED' LIMIT 1`,
    { sid: s.id }
  );
  if (inBag) return bad(res, `AWB ${awb} is already in bag ${inBag.bag_code}`);
  await db.exec(DB, 'INSERT INTO dbo.commerza_franchise_bag_items (bag_id, shipment_id) VALUES (@bid, @sid) ON CONFLICT DO NOTHING', { bid: bag.id, sid: s.id });
  await db.exec(DB, 'UPDATE dbo.commerza_franchise_bags SET updated_at = NOW() WHERE id = @id', { id: bag.id });
  res.status(201).json({ status: 'true', message: `${awb} added to ${bag.bag_code}` });
}));

router.delete('/api/franchise/bags/:id/items/:shipmentId', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const bag = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_bags WHERE id = @id AND franchise_id = @fid', { id: posId(req.params.id) || 0, fid });
  if (!bag) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  if (bag.status !== 'OPEN') return bad(res, 'Parcels can only be removed from an OPEN bag');
  const n = await db.exec(DB, 'DELETE FROM dbo.commerza_franchise_bag_items WHERE bag_id = @bid AND shipment_id = @sid', { bid: bag.id, sid: posId(req.params.shipmentId) || 0 });
  if (!n) return res.status(404).json({ status: 'false', message: 'That parcel is not in this bag' });
  res.json({ status: 'true', message: 'Parcel removed from the bag' });
}));

router.post('/api/franchise/bags/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = posId(req.params.id) || 0;
  const bag = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_bags WHERE id = @id AND franchise_id = @fid', { id, fid });
  if (!bag) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  const next = str(req.body?.status).toUpperCase();
  const allowedNext = BAG_FLOW[bag.status] || [];
  if (!allowedNext.includes(next)) {
    return bad(res, allowedNext.length ? `A ${bag.status} bag can only move to: ${allowedNext.join(', ')}` : `A ${bag.status} bag cannot be changed any more`);
  }
  const seal = str(req.body?.seal_no || bag.seal_no).toUpperCase();
  const vehicle = str(req.body?.vehicle_no || bag.vehicle_no).toUpperCase();
  if (next === 'SEALED') {
    const items = await db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_franchise_bag_items WHERE bag_id = @id', { id });
    if (!items) return bad(res, 'Add at least one parcel before sealing the bag');
    if (!/^[A-Z0-9-]{3,50}$/.test(seal)) return bad(res, 'Enter the seal number (3-50 letters / digits) to seal the bag');
  }
  if (next === 'DISPATCHED') {
    const vErr = checkVehicle(vehicle, { required: true });
    if (vErr) return bad(res, vErr);
  }
  const note = str(req.body?.discrepancy_note);
  if (note.length > 500) return bad(res, 'Discrepancy note must be 500 characters or fewer');

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_bags
     SET status = @status, seal_no = @seal, vehicle_no = @vehicle,
         discrepancy_note = CASE WHEN @note::text <> '' THEN @note::text ELSE discrepancy_note END, updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid AND status = @from
     RETURNING *`,
    { id, fid, from: bag.status, status: next, seal, vehicle, note }
  );
  if (!updated) return res.status(409).json({ status: 'false', message: 'The bag changed meanwhile. Refresh and try again.' });
  res.json({ status: 'true', message: `Bag ${updated.bag_code} is now ${next}`, bag: updated });
}));

// ---- Custody & Reports ----
router.get('/api/franchise/custody', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const from = String(req.query.from || '').trim() || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
  const to = String(req.query.to || '').trim() || new Date().toISOString().slice(0, 10);
  if (!isDate(from) || !isDate(to)) return bad(res, 'Dates must be valid (YYYY-MM-DD)');
  if (from > to) return bad(res, '"From" date must be on or before "To" date');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 366) return bad(res, 'Date range can be at most one year');

  const [
    parcelsInHand,
    bookedCount,
    pickedUpCount,
    inHubCount,
    bagsHere,
    bagsOnRoad,
    cashHeld,
    bags,
    bookedRange,
    deliveredRange,
    rtsRange,
    bagsDispatched,
    bagsReceived,
    cashCollected,
    cashRemitted,
  ] = await Promise.all([
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status IN ('booked','picked_up','in_hub')", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'booked'", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'picked_up'", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'in_hub'", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_bags WHERE franchise_id = @fid AND status IN ('OPEN','SEALED')", { fid }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_bags WHERE franchise_id = @fid AND status = 'DISPATCHED'", { fid }),
    db.scalar(DB, "SELECT COALESCE(SUM(cod_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status = 'with_franchise'", { fid }),
    db.query(DB, 'SELECT * FROM dbo.commerza_franchise_bags WHERE franchise_id = @fid ORDER BY created_at DESC LIMIT 20', { fid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND created_at::date BETWEEN @from::date AND @to::date', { fid, from, to }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'delivered' AND updated_at::date BETWEEN @from::date AND @to::date", { fid, from, to }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND status = 'rts' AND updated_at::date BETWEEN @from::date AND @to::date", { fid, from, to }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_bags WHERE franchise_id = @fid AND direction = 'outbound' AND created_at::date BETWEEN @from::date AND @to::date", { fid, from, to }),
    db.scalar(DB, "SELECT COUNT(*)::int FROM dbo.commerza_franchise_bags WHERE franchise_id = @fid AND status = 'RECEIVED' AND updated_at::date BETWEEN @from::date AND @to::date", { fid, from, to }),
    db.scalar(DB, "SELECT COALESCE(SUM(cod_amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_shipments WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status IN ('with_franchise','remitted') AND updated_at::date BETWEEN @from::date AND @to::date", { fid, from, to }),
    db.scalar(DB, 'SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM dbo.commerza_franchise_cod_remittances WHERE franchise_id = @fid AND remitted_at::date BETWEEN @from::date AND @to::date', { fid, from, to }),
  ]);

  const concluded = (deliveredRange || 0) + (rtsRange || 0);
  const firstTimePct = concluded > 0 ? Number((((deliveredRange || 0) / concluded) * 100).toFixed(1)) : 100.0;

  res.json({
    status: 'true',
    from,
    to,
    summary: {
      parcelsInHand: parcelsInHand || 0,
      bagsHere: bagsHere || 0,
      bagsOnRoad: bagsOnRoad || 0,
      cashHeld: Number(cashHeld || 0),
    },
    inBuilding: {
      booked: bookedCount || 0,
      pickedUp: pickedUpCount || 0,
      inHub: inHubCount || 0,
    },
    bags,
    report: {
      bookedHere: bookedRange || 0,
      delivered: deliveredRange || 0,
      returnedToSender: rtsRange || 0,
      deliveredFirstTimePct: firstTimePct,
      bagsDispatched: bagsDispatched || 0,
      bagsReceived: bagsReceived || 0,
      cashCollected: Number(cashCollected || 0),
      cashRemitted: Number(cashRemitted || 0),
    },
  });
}));

// ---- Territory Partners (Shops inside this Franchise's pincodes) ----
router.get('/api/franchise/partners', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const fr = await db.queryOne(DB, 'SELECT pincode FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  const pinRows = await db.query(
    DB,
    'SELECT pincode FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @fid AND is_active = true',
    { fid }
  );
  const pincodes = [...new Set([fr?.pincode, ...pinRows.map((p) => p.pincode)].map((x) => String(x || '').trim()).filter(Boolean))];
  if (pincodes.length === 0) {
    return res.json({ status: 'true', pincodes: [], partners: [] });
  }

  const partners = await db.query(
    DB,
    `SELECT pm.pmid, pm.companyname,
            COALESCE(NULLIF(pm.seller_name, ''), '') AS contactperson,
            COALESCE(NULLIF(pm.mobileno, ''), pm.seller_contactno, '') AS mobileno,
            COALESCE(NULLIF(pm.comemailid, ''), pm.seller_email, '') AS emailid,
            pm.address, pm.pincode, COALESCE(sd.city, pm.city, '') AS city, COALESCE(sd.state, pm.state, '') AS state,
            COALESCE(pm.active, true) AS active,
            (SELECT COUNT(*)::int FROM dbo.ims_masterproduct mp WHERE mp.companyid = pm.pmid) AS product_count,
            (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.pmid = pm.pmid) AS order_count
     FROM dbo.portal_master pm
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
     WHERE TRIM(COALESCE(pm.pincode, '')) = ANY(@pincodes::text[])
     ORDER BY pm.companyname ASC`,
    { pincodes }
  );

  res.json({ status: 'true', pincodes, partners });
}));

// ---- Prime Sellers (by Category) & Shops Under This Town Franchise's Pincode(s) ----
router.get('/api/franchise/prime-sellers', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensurePrimeMeetingSchema();
  const fid = Number(req.user.franchiseId);
  const fr = await db.queryOne(DB, 'SELECT pincode FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  const pinRows = await db.query(
    DB,
    'SELECT pincode FROM dbo.commerza_franchise_pincodes WHERE franchise_id = @fid AND is_active = true ORDER BY pincode',
    { fid }
  );
  const pincodes = [...new Set([fr?.pincode, ...pinRows.map((p) => p.pincode)].map((x) => String(x || '').trim()).filter(Boolean))];

  const [categories, primeRows, shopRows] = await Promise.all([
    db.query(DB, 'SELECT id, name, description, sort_order FROM dbo.commerza_prime_categories WHERE is_active = true ORDER BY sort_order ASC, name ASC'),
    pincodes.length > 0
      ? db.query(
          DB,
          `SELECT pp.pmid, pp.prime_level, pp.pincode, pp.category_id, pp.status AS prime_status,
                  pp.state_name, pp.city_name, pp.created_at,
                  pm.companyname, COALESCE(NULLIF(pm.seller_name, ''), '') AS owner_name,
                  COALESCE(NULLIF(pm.mobileno, ''), pm.seller_contactno, '') AS phone,
                  COALESCE(NULLIF(pm.comemailid, ''), pm.seller_email, '') AS email,
                  pm.address
           FROM dbo.commerza_partner_prime pp
           JOIN dbo.portal_master pm ON pm.pmid = pp.pmid
           WHERE TRIM(COALESCE(pp.pincode, '')) = ANY(@pincodes::text[])
              OR EXISTS (
                SELECT 1 FROM dbo.commerza_prime_pincode_access pa
                WHERE pa.pmid = pp.pmid AND pa.status = 'approved' AND TRIM(pa.pincode) = ANY(@pincodes::text[])
              )
           ORDER BY pp.created_at DESC`,
          { pincodes }
        )
      : Promise.resolve([]),
    pincodes.length > 0
      ? db.query(
          DB,
          `SELECT pm.pmid, pm.companyname, pm.catid, pc.catname,
                  COALESCE(NULLIF(pm.seller_name, ''), '') AS owner_name,
                  COALESCE(NULLIF(pm.mobileno, ''), pm.seller_contactno, '') AS phone,
                  pm.address, pm.pincode, COALESCE(pm.active, true) AS active,
                  (SELECT COUNT(*)::int FROM dbo.ims_masterproduct mp WHERE mp.companyid = pm.pmid) AS product_count,
                  (SELECT COUNT(*)::int FROM dbo.commerza_orders o WHERE o.pmid = pm.pmid) AS order_count
           FROM dbo.portal_master pm
           LEFT JOIN dbo.product_category pc ON pc.catid::text = pm.catid::text
           WHERE TRIM(COALESCE(pm.pincode, '')) = ANY(@pincodes::text[])
           ORDER BY pm.companyname ASC`,
          { pincodes }
        )
      : Promise.resolve([]),
  ]);

  const byCategory = categories.map((cat) => {
    const primeSellers = primeRows.filter((p) => Number(p.category_id) === Number(cat.id));
    const catLow = String(cat.name || '').toLowerCase();
    const shops = shopRows.filter((s) => {
      const sc = String(s.catname || '').toLowerCase();
      return sc && (sc === catLow || sc.includes(catLow) || catLow.includes(sc));
    });
    return {
      categoryId: cat.id,
      categoryName: cat.name,
      description: cat.description,
      primeSellers,
      shops,
    };
  });

  res.json({
    status: 'true',
    pincodes,
    categories: byCategory,
    allPrimeSellers: primeRows,
    allShops: shopRows,
  });
}));

// ---- COD Remittance ----
/**
 * Hand all COD cash held at the counter (cod_status = with_franchise) over to head office.
 * The amount is the sum of those shipments; if the client sends an amount it must match.
 */
router.post('/api/franchise/cod/remit', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const reference_no = str(req.body?.reference_no).toUpperCase();
  const notes = str(req.body?.notes);
  const err = firstError([
    !/^[A-Z0-9/-]{4,80}$/.test(reference_no) ? 'Enter the bank / UPI reference number (4-80 letters or digits)' : null,
    checkText(notes, 'Notes', { required: false, max: 300 }),
    checkNumber(req.body?.amount, 'Amount', { required: false, min: 1, max: 10000000 }),
  ]);
  if (err) return bad(res, err);

  const result = await db.tx(DB, async (t) => {
    const rows = await t.query(
      `SELECT id, cod_amount FROM dbo.commerza_franchise_shipments
       WHERE franchise_id = @fid AND payment_mode = 'cod' AND cod_status = 'with_franchise' FOR UPDATE`,
      { fid }
    );
    const total = Number(rows.reduce((s, r) => s + Number(r.cod_amount || 0), 0).toFixed(2));
    if (!rows.length || total <= 0) return { error: 'There is no COD cash at your counter to remit' };
    const sent = req.body?.amount;
    if (sent !== undefined && sent !== null && sent !== '' && Math.abs(Number(sent) - total) > 0.009) {
      return { error: `Amount must equal the COD cash at your counter: ₹${total.toFixed(2)}` };
    }
    const row = await t.queryOne(
      `INSERT INTO dbo.commerza_franchise_cod_remittances (franchise_id, amount, reference_no, notes, shipment_count)
       VALUES (@fid, @amount, @ref, @notes, @n) RETURNING *`,
      { fid, amount: total, ref: reference_no, notes, n: rows.length }
    );
    await t.exec(
      `UPDATE dbo.commerza_franchise_shipments SET cod_status = 'remitted', cod_remittance_id = @rid, updated_at = NOW()
       WHERE id = ANY(@ids::int[])`,
      { rid: row.id, ids: rows.map((r) => r.id) }
    );
    return { row };
  });
  if (result.error) return bad(res, result.error);
  res.status(201).json({ status: 'true', message: `₹${Number(result.row.amount).toFixed(2)} remitted for ${result.row.shipment_count} shipment(s)`, remittance: result.row });
}));

router.get('/api/franchise/cod/remittances', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const [remittances, pending] = await Promise.all([
    db.query(DB, 'SELECT * FROM dbo.commerza_franchise_cod_remittances WHERE franchise_id = @fid ORDER BY remitted_at DESC LIMIT 100', { fid }),
    db.query(
      DB,
      `SELECT s.id, s.awb, s.cod_amount, s.cod_status, s.receiver_json, s.updated_at, a.name AS agent_name
       FROM dbo.commerza_franchise_shipments s LEFT JOIN dbo.commerza_franchise_agents a ON a.id = s.agent_id
       WHERE s.franchise_id = @fid AND s.payment_mode = 'cod' AND s.status = 'delivered' AND s.cod_status IN ('with_agent','with_franchise')
       ORDER BY s.updated_at DESC`,
      { fid }
    ),
  ]);
  res.json({ status: 'true', remittances, pending });
}));

module.exports = router;
