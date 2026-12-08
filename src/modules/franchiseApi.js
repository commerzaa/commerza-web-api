'use strict';
const express = require('express');
const db = require('../db');
const { signToken, auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { hashStaffPassword, verifyStaffPassword, checkStrongPassword } = require('../lib/staffPassword');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { ensurePrimeMeetingSchema } = require('../lib/primeMeetings');
const { authLimiter, portalMethodLimiter } = require('../lib/rateLimiters');
const orderEmails = require('../lib/orderEmails');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('franchise')];

router.use('/api/franchise', portalMethodLimiter);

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
    db.query(DB, 'SELECT * FROM dbo.commerza_franchise_packages WHERE is_active = true ORDER BY price ASC'),
    db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchises WHERE member_regno = @regno ORDER BY id DESC LIMIT 1', { regno }),
    db.queryOne(DB, "SELECT * FROM dbo.commerza_franchise_purchases WHERE member_regno = @regno AND status = 'purchased' AND payment_status = 'paid_wallet' ORDER BY id DESC LIMIT 1", { regno }),
  ]);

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
    packages,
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
    "SELECT id, approval_status FROM dbo.commerza_franchises WHERE member_regno = @regno AND approval_status IN ('pending', 'approved') LIMIT 1",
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

  const pkg = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_packages WHERE id = @pid AND is_active = true', { pid: packageId });
  if (!pkg) return res.status(404).json({ status: 'false', message: 'Selected Town Franchise package not found' });

  const price = Number(pkg.price || 0);
  const debited = await db.queryOne(
    'affiliate',
    `UPDATE member_performance
     SET available_fund = COALESCE(available_fund, 0) - @amt,
         debited_fund = COALESCE(debited_fund, 0) + @amt
     WHERE regno = @regno AND COALESCE(available_fund, 0) >= @amt
     RETURNING available_fund`,
    { regno, amt: price }
  );
  if (!debited) {
    return res.status(400).json({ status: 'false', message: `Insufficient Member E-Wallet balance. Required: ₹${price.toLocaleString()}` });
  }

  const purchase = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_purchases
      (member_regno, package_id, package_code, package_name, amount, commission_rate, quick_delivery_included, payment_status, status)
     VALUES
      (@regno, @pid, @pcode, @pname, @amt, @comm, @quick, 'paid_wallet', 'purchased')
     RETURNING *`,
    {
      regno,
      pid: pkg.id,
      pcode: pkg.code,
      pname: pkg.name,
      amt: price,
      comm: Number(pkg.commission_rate || 10),
      quick: Boolean(pkg.quick_delivery_included),
    }
  );

  res.status(201).json({
    status: 'true',
    message: `${pkg.name} purchased via E-Wallet! You can now send your Town Franchise registration request to Admin.`,
    walletBalance: Number(debited.available_fund || 0),
    purchase,
  });
}));

router.post('/api/member/town-franchise/apply', auth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = Number(req.user?.plid || 0);
  if (!regno) return res.status(401).json({ status: 'false', message: 'Member login required' });

  const existing = await db.queryOne(
    DB,
    "SELECT id, approval_status FROM dbo.commerza_franchises WHERE member_regno = @regno AND approval_status IN ('pending', 'approved') LIMIT 1",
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

  const b = req.body || {};
  const requestedPincode = String(b.requestedPincode || '').trim();
  const branchName = String(b.branchName || '').trim();
  const ownerName = String(b.ownerName || '').trim();
  const phone = String(b.phone || '').trim();
  const email = String(b.email || '').trim();
  const place = String(b.place || '').trim();
  const counterAddress = String(b.counterAddress || '').trim();
  const password = String(b.password || '');

  if (!/^[1-9]\d{5}$/.test(requestedPincode)) {
    return res.status(400).json({ status: 'false', message: 'Enter a valid 6-digit pincode you want for your Town Franchise' });
  }
  if (!branchName || !phone) {
    return res.status(400).json({ status: 'false', message: 'Branch name and phone are required' });
  }
  const pwErr = checkStrongPassword(password, { required: true });
  if (pwErr) return res.status(400).json({ status: 'false', message: pwErr });

  const code = `FRN${String(regno).slice(-3)}${Math.floor(100 + Math.random() * 900)}`;
  const pwHash = hashStaffPassword(password);

  const fr = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchises
      (code, name, tier, status, owner_name, phone, email, counter_address, place, pincode,
       facility_name, quick_delivery_enabled, commission_rate, password_hash,
       member_regno, requested_pincode, package_name, package_amount, payment_status, approval_status)
     VALUES
      (@code, @name, 'Town', 'INACTIVE', @owner, @phone, @email, @addr, @place, '',
       @facility, @quick, @comm, @pwHash,
       @regno, @reqPin, @pkgName, @pkgAmt, 'paid_wallet', 'pending')
     RETURNING *`,
    {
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
      pkgName: purchased.package_name,
      pkgAmt: Number(purchased.amount || 0),
    }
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

  const fr = await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_franchises
     WHERE UPPER(code) = @codeUpper OR LOWER(email) = LOWER(@raw) OR phone = @raw
     ORDER BY id DESC LIMIT 1`,
    { codeUpper, raw: rawCode }
  );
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

  const check = verifyStaffPassword(fr.password_hash, password);
  if (!check.valid) {
    return res.status(401).json({ status: 'false', message: 'Invalid franchise credentials' });
  }

  // used by Email Ads to find recently active franchises
  await db.exec(DB, 'UPDATE dbo.commerza_franchises SET last_login_at = NOW() WHERE id = @id', { id: fr.id })
    .catch((e) => console.error('[franchise] could not record login time:', e.message));

  const token = signToken({
    userType: 'franchise',
    franchiseId: fr.id,
    did: fr.id,
    code: fr.code,
    name: fr.name,
    email: fr.email || '',
  });

  res.json({
    status: 'true',
    token,
    franchise: sanitizeFranchise(fr),
  });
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
  const { owner_name, phone, email, counter_address, quick_delivery_enabled } = req.body || {};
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
      owner_name: owner_name !== undefined ? String(owner_name).trim() : null,
      phone: phone !== undefined ? String(phone).trim() : null,
      email: email !== undefined ? String(email).trim() : null,
      counter_address: counter_address !== undefined ? String(counter_address).trim() : null,
      quick: typeof quick_delivery_enabled === 'boolean' ? quick_delivery_enabled : null,
    }
  );
  const fr = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  res.json({ status: 'true', message: 'Profile updated', franchise: sanitizeFranchise(fr) });
}));

router.put('/api/franchise/password', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const { currentPassword, newPassword } = req.body || {};
  const fr = await db.queryOne(DB, 'SELECT id, password_hash FROM dbo.commerza_franchises WHERE id = @fid', { fid });
  if (!fr) return res.status(404).json({ status: 'false', message: 'Franchise not found' });

  const check = verifyStaffPassword(fr.password_hash, currentPassword);
  if (!check.valid) {
    return res.status(400).json({ status: 'false', message: 'Current password is incorrect' });
  }
  const err = checkStrongPassword(newPassword, { required: true });
  if (err) return res.status(400).json({ status: 'false', message: err });

  const nextHash = hashStaffPassword(newPassword);
  await db.exec(
    DB,
    'UPDATE dbo.commerza_franchises SET password_hash = @nextHash, updated_at = NOW() WHERE id = @fid',
    { fid, nextHash }
  );
  res.json({ status: 'true', message: 'Password updated successfully' });
}));

// ---- Agents ----
router.get('/api/franchise/agents', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const agents = await db.query(
    DB,
    'SELECT * FROM dbo.commerza_franchise_agents WHERE franchise_id = @fid ORDER BY is_active DESC, name ASC',
    { fid }
  );
  res.json({ status: 'true', agents });
}));

router.post('/api/franchise/agents', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const { name, phone = '', vehicle_no = '' } = req.body || {};
  if (!String(name || '').trim()) {
    return res.status(400).json({ status: 'false', message: 'Agent name is required' });
  }
  const agent = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_agents (franchise_id, name, phone, vehicle_no)
     VALUES (@fid, @name, @phone, @vehicle_no) RETURNING *`,
    { fid, name: String(name).trim(), phone: String(phone).trim(), vehicle_no: String(vehicle_no).trim() }
  );
  res.json({ status: 'true', agent });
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

// ---- Shipments & New Booking ----
router.get('/api/franchise/shipments', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || '').trim();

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

  const shipments = await db.query(
    DB,
    `SELECT s.*, a.name AS agent_name
     FROM dbo.commerza_franchise_shipments s
     LEFT JOIN dbo.commerza_franchise_agents a ON a.id = s.agent_id
     WHERE ${conds.join(' AND ')}
     ORDER BY s.created_at DESC
     LIMIT 200`,
    params
  );
  res.json({ status: 'true', shipments });
}));

router.post('/api/franchise/bookings', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};

  const fr = await db.queryOne(DB, 'SELECT pincode, commission_rate FROM dbo.commerza_franchises WHERE id = @fid', { fid });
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
       is_fragile, freight_amount, cod_amount, paid_by, amount_collected, payment_ref, status, edd, commission_amount)
     VALUES
      (@awb, @fid, @bookingSource, @paymentMode, @sender::jsonb, @receiver::jsonb, @originPin, @destPin,
       @pieces, @actualKg, @volKg, @chargeableKg, @declaredValue, @contents, @orderRef,
       @fragile, @freight, @codAmount, @paidBy, @collected, @payRef, 'booked', @edd, @commission)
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
    }
  );

  if (shipment) orderEmails.notifyFranchiseShipmentUpdate(shipment, 'created');
  res.json({ status: 'true', shipment, message: `Booking created (${awb})` });
}));

router.post('/api/franchise/shipments/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10) || 0;
  const { status, agentId } = req.body || {};
  const allowed = ['booked', 'picked_up', 'in_hub', 'out_for_delivery', 'delivered', 'ndr', 'rts'];
  if (!allowed.includes(String(status || '').toLowerCase())) {
    return res.status(400).json({ status: 'false', message: 'Invalid status' });
  }
  const nextStatus = String(status).toLowerCase();
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_shipments
     SET status = @status,
         agent_id = COALESCE(@agentId, agent_id),
         cod_status = CASE WHEN payment_mode = 'cod' AND @status = 'delivered' THEN 'with_agent' ELSE cod_status END,
         updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid
     RETURNING *`,
    { id, fid, status: nextStatus, agentId: agentId ? parseInt(agentId, 10) : null }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Shipment not found' });
  orderEmails.notifyFranchiseShipmentUpdate(updated, 'status');
  res.json({ status: 'true', shipment: updated });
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

router.post('/api/franchise/pickups', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const pickupCode = genCode('PK');
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_pickups
      (pickup_code, franchise_id, seller_name, contact_phone, address, pincode, slot, pickup_date, expected_pieces)
     VALUES
      (@code, @fid, @seller, @phone, @address, @pin, @slot, COALESCE(@pdate::date, CURRENT_DATE), @pieces)
     RETURNING *`,
    {
      code: pickupCode,
      fid,
      seller: String(b.seller_name || '').trim(),
      phone: String(b.contact_phone || '').trim(),
      address: String(b.address || '').trim(),
      pin: String(b.pincode || '').trim(),
      slot: String(b.slot || 'Any time'),
      pdate: b.pickup_date || null,
      pieces: Math.max(1, parseInt(b.expected_pieces || 1, 10) || 1),
    }
  );
  res.json({ status: 'true', pickup: row });
}));

router.post('/api/franchise/pickups/:id/action', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10) || 0;
  const { agentId, status, collectedPieces } = req.body || {};
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_pickups
     SET agent_id = COALESCE(@agentId, agent_id),
         status = COALESCE(@status, status),
         collected_pieces = COALESCE(@collected, collected_pieces),
         updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid
     RETURNING *`,
    {
      id,
      fid,
      agentId: agentId ? parseInt(agentId, 10) : null,
      status: status ? String(status).toUpperCase() : null,
      collected: collectedPieces !== undefined ? parseInt(collectedPieces, 10) : null,
    }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Pickup not found' });
  res.json({ status: 'true', pickup: updated });
}));

// ---- Bags & Manifests ----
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

router.post('/api/franchise/bags', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const bagCode = genCode('BAG');
  const bag = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_bags
      (bag_code, franchise_id, direction, from_hub, to_hub, vehicle_no, seal_no, status)
     VALUES
      (@code, @fid, @dir, @fromHub, @toHub, @vehicle, @seal, 'OPEN')
     RETURNING *`,
    {
      code: bagCode,
      fid,
      dir: String(b.direction || 'outbound'),
      fromHub: String(b.from_hub || ''),
      toHub: String(b.to_hub || ''),
      vehicle: String(b.vehicle_no || ''),
      seal: String(b.seal_no || ''),
    }
  );
  res.json({ status: 'true', bag });
}));

router.post('/api/franchise/bags/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10) || 0;
  const { status, seal_no } = req.body || {};
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_franchise_bags
     SET status = COALESCE(@status, status),
         seal_no = COALESCE(@seal, seal_no),
         updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid
     RETURNING *`,
    { id, fid, status: status ? String(status).toUpperCase() : null, seal: seal_no || null }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Bag not found' });
  res.json({ status: 'true', bag: updated });
}));

// ---- Custody & Reports ----
router.get('/api/franchise/custody', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const from = String(req.query.from || '').trim() || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
  const to = String(req.query.to || '').trim() || new Date().toISOString().slice(0, 10);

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
router.post('/api/franchise/cod/remit', ...guard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fid = Number(req.user.franchiseId);
  const amount = Number(req.body?.amount || 0);
  const reference_no = String(req.body?.reference_no || '').trim();
  const notes = String(req.body?.notes || '').trim();
  if (!(amount > 0)) {
    return res.status(400).json({ status: 'false', message: 'Amount must be greater than 0' });
  }
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_cod_remittances (franchise_id, amount, reference_no, notes)
     VALUES (@fid, @amount, @ref, @notes) RETURNING *`,
    { fid, amount, ref: reference_no, notes }
  );
  res.json({ status: 'true', remittance: row });
}));

module.exports = router;
