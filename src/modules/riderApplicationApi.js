'use strict';

const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { hashStaffPassword } = require('../lib/staffPassword');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { str, checkText, checkEmail, firstError } = require('../lib/validators');
const { cleanMobile, checkMobile, checkVehicle } = require('../lib/franchiseValidation');

const router = express.Router();
const DB = 'shopping';
const customerGuard = [auth, requireType('customer', 'member')];
const franchiseGuard = [auth, requireType('franchise')];

let schemaReady = false;
async function ensureRiderApplicationSchema() {
  if (schemaReady) return;
  await ensureCommerzaSchema();
  await db.exec(
    DB,
    `CREATE TABLE IF NOT EXISTS dbo.commerza_rider_applications (
       id SERIAL PRIMARY KEY,
       customer_clid INTEGER NOT NULL,
       franchise_id INTEGER NOT NULL,
       full_name VARCHAR(150) NOT NULL,
       phone VARCHAR(20) NOT NULL,
       email VARCHAR(150) DEFAULT '',
       pincode VARCHAR(10) DEFAULT '',
       rider_type VARCHAR(20) NOT NULL DEFAULT 'full_time',
       vehicle_type VARCHAR(30) NOT NULL DEFAULT 'Bike',
       vehicle_no VARCHAR(40) DEFAULT '',
       license_number VARCHAR(60) DEFAULT '',
       password_hash TEXT NOT NULL,
       notes TEXT DEFAULT '',
       status VARCHAR(20) NOT NULL DEFAULT 'pending',
       rejection_reason TEXT DEFAULT '',
       reviewed_by INTEGER NULL,
       reviewed_at TIMESTAMPTZ NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     );
     CREATE INDEX IF NOT EXISTS ix_commerza_rider_apps_customer
       ON dbo.commerza_rider_applications (customer_clid, created_at DESC);
     CREATE INDEX IF NOT EXISTS ix_commerza_rider_apps_franchise_status
       ON dbo.commerza_rider_applications (franchise_id, status, created_at DESC);
     ALTER TABLE dbo.commerza_franchise_agents
       ADD COLUMN IF NOT EXISTS rider_type VARCHAR(20) NOT NULL DEFAULT 'full_time';`
  );
  schemaReady = true;
}

function clidOf(req) {
  return Number(req.user?.clid || req.user?.id || req.user?.uid || 0);
}

// ── Customer: list active approved Town Franchises (matching pincode first) ──
router.get('/api/customer/rider-franchises', ...customerGuard, asyncHandler(async (req, res) => {
  await ensureRiderApplicationSchema();
  const pin = str(req.query?.pincode).replace(/\D/g, '').slice(0, 6);
  const q = str(req.query?.q).toLowerCase();

  const rows = await db.query(
    DB,
    `SELECT f.id, f.code, f.name, f.place, f.pincode, f.district_name AS district, f.state_name AS state, f.counter_address,
            EXISTS (
              SELECT 1 FROM dbo.commerza_franchise_pincodes fp
              WHERE fp.franchise_id = f.id AND fp.is_active = TRUE AND fp.pincode = @pin
            ) OR f.pincode = @pin AS matches_pincode
     FROM dbo.commerza_franchises f
     WHERE UPPER(COALESCE(f.status, '')) = 'ACTIVE'
       AND LOWER(COALESCE(f.approval_status, 'approved')) = 'approved'
       AND (f.expires_at IS NULL OR f.expires_at > NOW())
       AND (
         @q = ''
         OR LOWER(COALESCE(f.name, '')) LIKE @qLike
         OR LOWER(COALESCE(f.code, '')) LIKE @qLike
         OR LOWER(COALESCE(f.place, '')) LIKE @qLike
         OR LOWER(COALESCE(f.district_name, '')) LIKE @qLike
         OR COALESCE(f.pincode, '') LIKE @qLike
       )
     ORDER BY matches_pincode DESC, f.name ASC
     LIMIT 100`,
    { pin, q, qLike: `%${q}%` }
  );

  res.json({ status: 'true', franchises: rows });
}));

// ── Customer: get my rider applications ──
router.get('/api/customer/rider-application', ...customerGuard, asyncHandler(async (req, res) => {
  await ensureRiderApplicationSchema();
  const clid = clidOf(req);
  const rows = await db.query(
    DB,
    `SELECT a.id, a.franchise_id, a.full_name, a.phone, a.email, a.pincode,
            a.rider_type, a.vehicle_type, a.vehicle_no, a.license_number, a.notes,
            a.status, a.rejection_reason, a.reviewed_at, a.created_at,
            f.name AS franchise_name, f.code AS franchise_code, f.place AS franchise_place, f.pincode AS franchise_pincode
     FROM dbo.commerza_rider_applications a
     LEFT JOIN dbo.commerza_franchises f ON f.id = a.franchise_id
     WHERE a.customer_clid = @clid
     ORDER BY a.created_at DESC
     LIMIT 20`,
    { clid }
  );
  res.json({ status: 'true', applications: rows });
}));

// ── Customer: submit application to become a rider for a chosen Town Franchise ──
router.post('/api/customer/rider-application', ...customerGuard, asyncHandler(async (req, res) => {
  await ensureRiderApplicationSchema();
  const clid = clidOf(req);
  if (!clid) return res.status(401).json({ status: 'false', message: 'Customer login required.' });

  const b = req.body || {};
  const franchiseId = Number(b.franchiseId || 0);
  const fullName = str(b.fullName);
  const phone = cleanMobile(b.phone);
  const email = str(b.email).toLowerCase();
  const pincode = str(b.pincode).replace(/\D/g, '').slice(0, 6);
  const riderType = str(b.riderType).toLowerCase() === 'part_time' ? 'part_time' : 'full_time';
  const vehicleType = ['Bike', 'Scooter', 'Van', 'Cycle'].includes(str(b.vehicleType)) ? str(b.vehicleType) : 'Bike';
  const vehicleNo = str(b.vehicleNo).toUpperCase();
  const licenseNumber = str(b.licenseNumber).toUpperCase();
  const password = String(b.password || '');
  const notes = str(b.notes).slice(0, 300);

  const err = firstError([
    !Number.isInteger(franchiseId) || franchiseId <= 0 ? 'Please select a Town Franchise.' : null,
    checkText(fullName, 'Full name', { required: true, min: 2, max: 150 }),
    checkMobile(phone, 'Mobile number'),
    email ? checkEmail(email, { required: false, max: 150 }) : null,
    pincode && !/^\d{6}$/.test(pincode) ? 'Pincode must be 6 digits.' : null,
    password.length < 4 ? 'Rider App password must be at least 4 characters.' : null,
    vehicleNo ? checkVehicle(vehicleNo) : null,
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });

  const franchise = await db.queryOne(
    DB,
    `SELECT id, name, code, pincode FROM dbo.commerza_franchises
     WHERE id = @fid AND UPPER(COALESCE(status, '')) = 'ACTIVE'
       AND LOWER(COALESCE(approval_status, 'approved')) = 'approved'
     LIMIT 1`,
    { fid: franchiseId }
  );
  if (!franchise) {
    return res.status(404).json({ status: 'false', message: 'Selected Town Franchise is not active.' });
  }

  const pendingDup = await db.queryOne(
    DB,
    `SELECT id, franchise_id FROM dbo.commerza_rider_applications
     WHERE (customer_clid = @clid OR phone = @phone) AND status = 'pending'
     LIMIT 1`,
    { clid, phone }
  );
  if (pendingDup) {
    return res.status(409).json({
      status: 'false',
      message: 'You already have a pending rider application awaiting franchise approval.',
    });
  }

  const activeStaff = await db.queryOne(
    DB,
    `SELECT id FROM dbo.commerza_partner_staff
     WHERE phone = @phone AND (user_type = 'delivery_boy' OR role = 'delivery_boy') AND is_active = TRUE
     LIMIT 1`,
    { phone }
  );
  if (activeStaff) {
    return res.status(409).json({
      status: 'false',
      message: 'This mobile number is already registered as an active rider on Zzoon Rider App.',
    });
  }

  const passwordHash = hashStaffPassword(password);
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_rider_applications
       (customer_clid, franchise_id, full_name, phone, email, pincode, rider_type, vehicle_type, vehicle_no, license_number, password_hash, notes, status)
     VALUES
       (@clid, @fid, @fullName, @phone, @email, @pincode, @riderType, @vehicleType, @vehicleNo, @licenseNumber, @passwordHash, @notes, 'pending')
     RETURNING id, franchise_id, full_name, phone, email, pincode, rider_type, vehicle_type, vehicle_no, license_number, notes, status, created_at`,
    {
      clid,
      fid: franchiseId,
      fullName,
      phone,
      email,
      pincode: pincode || franchise.pincode || '',
      riderType,
      vehicleType,
      vehicleNo,
      licenseNumber,
      passwordHash,
      notes,
    }
  );

  res.status(201).json({
    status: 'true',
    message: `Rider request sent to ${franchise.name}.`,
    application: {
      ...row,
      franchise_name: franchise.name,
      franchise_code: franchise.code,
    },
  });
}));

// ── Franchise: list incoming rider applications ──
router.get('/api/franchise/rider-applications', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureRiderApplicationSchema();
  const fid = Number(req.user.franchiseId);
  const rows = await db.query(
    DB,
    `SELECT id, customer_clid, franchise_id, full_name, phone, email, pincode,
            rider_type, vehicle_type, vehicle_no, license_number, notes,
            status, rejection_reason, reviewed_at, created_at
     FROM dbo.commerza_rider_applications
     WHERE franchise_id = @fid
     ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
     LIMIT 100`,
    { fid }
  );
  res.json({ status: 'true', applications: rows });
}));

// ── Franchise: approve rider application -> add agent + Rider App login ──
router.post('/api/franchise/rider-applications/:id/approve', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureRiderApplicationSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ status: 'false', message: 'Invalid application ID.' });
  }

  const appRow = await db.queryOne(
    DB,
    `SELECT * FROM dbo.commerza_rider_applications WHERE id = @id AND franchise_id = @fid LIMIT 1`,
    { id, fid }
  );
  if (!appRow) {
    return res.status(404).json({ status: 'false', message: 'Rider application not found.' });
  }
  if (appRow.status === 'approved') {
    return res.json({ status: 'true', message: 'Application is already approved.' });
  }
  if (appRow.status !== 'pending') {
    return res.status(409).json({ status: 'false', message: `Cannot approve an application with status "${appRow.status}".` });
  }

  const frPin = String(
    await db.scalar(DB, "SELECT COALESCE(pincode, '') FROM dbo.commerza_franchises WHERE id = @fid LIMIT 1", { fid }) || ''
  ).trim() || appRow.pincode || '670101';
  const staffEmail = appRow.email || `agent_${appRow.phone}@zzoon.in`;
  const riderType = appRow.rider_type === 'part_time' ? 'part_time' : 'full_time';

  await db.tx(DB, async (t) => {
    await t.exec(
      `UPDATE dbo.commerza_rider_applications
       SET status = 'approved', rejection_reason = '', reviewed_by = @fid, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = @id`,
      { id, fid }
    );

    const existingAgent = await t.queryOne(
      `SELECT id FROM dbo.commerza_franchise_agents WHERE franchise_id = @fid AND phone = @phone LIMIT 1`,
      { fid, phone: appRow.phone }
    );
    if (existingAgent) {
      await t.exec(
        `UPDATE dbo.commerza_franchise_agents
         SET name = @name, vehicle_no = @vNo, rider_type = @rType, is_active = true
         WHERE id = @id`,
        { id: existingAgent.id, name: appRow.full_name, vNo: appRow.vehicle_no || '', rType: riderType }
      );
    } else {
      await t.exec(
        `INSERT INTO dbo.commerza_franchise_agents (franchise_id, name, phone, vehicle_no, rider_type)
         VALUES (@fid, @name, @phone, @vNo, @rType)`,
        { fid, name: appRow.full_name, phone: appRow.phone, vNo: appRow.vehicle_no || '', rType: riderType }
      );
    }

    const existingStaff = await t.queryOne(
      `SELECT id FROM dbo.commerza_partner_staff WHERE phone = @phone OR LOWER(email) = LOWER(@email) LIMIT 1`,
      { phone: appRow.phone, email: staffEmail }
    );
    if (existingStaff) {
      await t.exec(
        `UPDATE dbo.commerza_partner_staff
         SET full_name = @name, email = @email, phone = @phone, password = @pw,
             vehicle_type = @vType, vehicle_number = @vNo, license_number = @lic,
             rider_scope = 'franchise', employment_type = @empType, franchise_id = @fid, pincode = @pin,
             is_active = true, updated_at = NOW()
         WHERE id = @id`,
        {
          id: existingStaff.id,
          name: appRow.full_name,
          email: staffEmail,
          phone: appRow.phone,
          pw: appRow.password_hash,
          vType: appRow.vehicle_type || 'Bike',
          vNo: appRow.vehicle_no || '',
          lic: appRow.license_number || '',
          empType: riderType,
          fid,
          pin: appRow.pincode || frPin,
        }
      );
    } else {
      await t.exec(
        `INSERT INTO dbo.commerza_partner_staff
           (pmid, user_type, role, full_name, email, phone, password, vehicle_type, vehicle_number, license_number,
            rider_scope, employment_type, franchise_id, pincode, is_active)
         VALUES
           (0, 'delivery_boy', 'delivery_boy', @name, @email, @phone, @pw, @vType, @vNo, @lic,
            'franchise', @empType, @fid, @pin, true)`,
        {
          name: appRow.full_name,
          email: staffEmail,
          phone: appRow.phone,
          pw: appRow.password_hash,
          vType: appRow.vehicle_type || 'Bike',
          vNo: appRow.vehicle_no || '',
          lic: appRow.license_number || '',
          empType: riderType,
          fid,
          pin: appRow.pincode || frPin,
        }
      );
    }
  });

  res.json({
    status: 'true',
    message: `${appRow.full_name} approved and activated for Zzoon Rider App.`,
  });
}));

// ── Franchise: reject rider application ──
router.post('/api/franchise/rider-applications/:id/reject', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureRiderApplicationSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10);
  const reason = str(req.body?.reason).slice(0, 300);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ status: 'false', message: 'Invalid application ID.' });
  }

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_rider_applications
     SET status = 'rejected', rejection_reason = @reason, reviewed_by = @fid, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid AND status = 'pending'
     RETURNING id`,
    { id, fid, reason }
  );
  if (!updated) {
    return res.status(404).json({ status: 'false', message: 'Pending rider application not found.' });
  }

  res.json({ status: 'true', message: 'Rider application rejected.' });
}));

module.exports = router;
