'use strict';
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { roadDistanceKm } = require('../lib/deliveryPricing');
const { str, checkText, checkNumber, firstError } = require('../lib/validators');
const { cleanMobile, checkMobile, checkPin } = require('../lib/franchiseValidation');

const router = express.Router();
const DB = 'shopping';

let schemaPromise = null;
async function ensureParcelSchema() {
  if (schemaPromise) return schemaPromise;
  schemaPromise = (async () => {
    await ensureCommerzaSchema();
    await db.exec(
      DB,
      `CREATE TABLE IF NOT EXISTS dbo.commerza_parcel_pricing_settings (
        id integer PRIMARY KEY DEFAULT 1,
        base_charge numeric(10,2) NOT NULL DEFAULT 40,
        included_km numeric(10,2) NOT NULL DEFAULT 2,
        per_km_rate numeric(10,2) NOT NULL DEFAULT 8,
        per_kg_rate numeric(10,2) NOT NULL DEFAULT 25,
        volumetric_divisor integer NOT NULL DEFAULT 5000,
        cod_fee numeric(10,2) NOT NULL DEFAULT 25,
        fragile_fee numeric(10,2) NOT NULL DEFAULT 20,
        gst_percent numeric(5,2) NOT NULL DEFAULT 18,
        min_charge numeric(10,2) NOT NULL DEFAULT 50,
        franchise_commission_percent numeric(5,2) NOT NULL DEFAULT 10,
        require_origin_franchise boolean NOT NULL DEFAULT true,
        require_verified_coords boolean NOT NULL DEFAULT true,
        updated_by varchar(120) DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT NOW()
      )`
    );
    await db.exec(
      DB,
      `INSERT INTO dbo.commerza_parcel_pricing_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`
    );

    await db.exec(
      DB,
      `CREATE TABLE IF NOT EXISTS dbo.commerza_parcel_box_types (
        id bigserial PRIMARY KEY,
        franchise_id bigint NULL,
        code varchar(40) NOT NULL,
        name varchar(120) NOT NULL,
        length_cm numeric(8,2) NOT NULL DEFAULT 20,
        breadth_cm numeric(8,2) NOT NULL DEFAULT 15,
        height_cm numeric(8,2) NOT NULL DEFAULT 10,
        max_weight_kg numeric(8,2) NOT NULL DEFAULT 5,
        box_fee numeric(10,2) NOT NULL DEFAULT 0,
        per_km_override numeric(10,2) NULL,
        per_kg_override numeric(10,2) NULL,
        is_active boolean NOT NULL DEFAULT true,
        sort_order integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW()
      )`
    );

    const boxCount = Number(await db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_parcel_box_types WHERE franchise_id IS NULL')) || 0;
    if (boxCount === 0) {
      await db.exec(
        DB,
        `INSERT INTO dbo.commerza_parcel_box_types (franchise_id, code, name, length_cm, breadth_cm, height_cm, max_weight_kg, box_fee, sort_order)
         VALUES
           (NULL, 'BOX-S', 'Small Parcel Box', 20, 15, 10, 2, 10, 1),
           (NULL, 'BOX-M', 'Medium Carton', 35, 25, 20, 5, 20, 2),
           (NULL, 'BOX-L', 'Large Crate', 50, 40, 30, 15, 40, 3)`
      );
    }

    await db.exec(
      DB,
      `CREATE TABLE IF NOT EXISTS dbo.commerza_franchise_delivery_charges (
        franchise_id bigint PRIMARY KEY,
        use_backoffice_defaults boolean NOT NULL DEFAULT true,
        base_charge numeric(10,2) NOT NULL DEFAULT 40,
        included_km numeric(10,2) NOT NULL DEFAULT 2,
        per_km_rate numeric(10,2) NOT NULL DEFAULT 8,
        per_kg_rate numeric(10,2) NOT NULL DEFAULT 25,
        cod_fee numeric(10,2) NOT NULL DEFAULT 25,
        fragile_fee numeric(10,2) NOT NULL DEFAULT 20,
        pickup_fee numeric(10,2) NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT NOW()
      )`
    );

    await db.exec(
      DB,
      `ALTER TABLE dbo.commerza_franchise_shipments
         ADD COLUMN IF NOT EXISTS booking_source varchar(30) NOT NULL DEFAULT 'franchise_counter',
         ADD COLUMN IF NOT EXISTS member_regno bigint NULL,
         ADD COLUMN IF NOT EXISTS origin_franchise_id bigint NULL,
         ADD COLUMN IF NOT EXISTS destination_franchise_id bigint NULL,
         ADD COLUMN IF NOT EXISTS sender_latitude numeric(10,6) NULL,
         ADD COLUMN IF NOT EXISTS sender_longitude numeric(10,6) NULL,
         ADD COLUMN IF NOT EXISTS receiver_latitude numeric(10,6) NULL,
         ADD COLUMN IF NOT EXISTS receiver_longitude numeric(10,6) NULL,
         ADD COLUMN IF NOT EXISTS distance_km numeric(10,2) NULL,
         ADD COLUMN IF NOT EXISTS box_type_id bigint NULL,
         ADD COLUMN IF NOT EXISTS box_type_name varchar(120) DEFAULT '',
         ADD COLUMN IF NOT EXISTS fragile boolean NOT NULL DEFAULT false,
         ADD COLUMN IF NOT EXISTS gst_amount numeric(10,2) NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS pricing_breakdown_json jsonb NULL,
         ADD COLUMN IF NOT EXISTS payment_status varchar(30) NOT NULL DEFAULT 'pending',
         ADD COLUMN IF NOT EXISTS payment_ref varchar(120) DEFAULT ''`
    );
  })().catch((e) => {
    schemaPromise = null;
    throw e;
  });
  return schemaPromise;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Number((2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(2));
}

function validCoords(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && la >= -90 && la <= 90 && ln >= -180 && ln <= 180 && (la !== 0 || ln !== 0);
}

async function findActiveFranchiseByPincode(pincode) {
  const pin = str(pincode);
  if (!/^\d{6}$/.test(pin)) return null;
  return db.queryOne(
    DB,
    `SELECT f.id, f.code, f.name, f.owner_name, f.phone, f.pincode, f.place, f.counter_address, f.commission_rate
     FROM dbo.commerza_franchise_pincodes fp
     JOIN dbo.commerza_franchises f ON f.id = fp.franchise_id
     WHERE fp.pincode = @pin
       AND fp.is_active = true
       AND f.approval_status = 'approved'
       AND f.status = 'ACTIVE'
       AND (f.expires_at IS NULL OR f.expires_at > NOW())
     ORDER BY f.id ASC
     LIMIT 1`,
    { pin }
  );
}

async function getEffectivePricing(franchiseId) {
  const globalRow = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_parcel_pricing_settings WHERE id = 1');
  const frRow = franchiseId
    ? await db.queryOne(DB, 'SELECT * FROM dbo.commerza_franchise_delivery_charges WHERE franchise_id = @fid', { fid: franchiseId })
    : null;
  const useCustom = Boolean(frRow && !frRow.use_backoffice_defaults);
  return {
    global: globalRow,
    franchiseOverride: frRow,
    effective: {
      baseCharge: Number(useCustom ? frRow.base_charge : globalRow.base_charge),
      includedKm: Number(useCustom ? frRow.included_km : globalRow.included_km),
      perKmRate: Number(useCustom ? frRow.per_km_rate : globalRow.per_km_rate),
      perKgRate: Number(useCustom ? frRow.per_kg_rate : globalRow.per_kg_rate),
      codFee: Number(useCustom ? frRow.cod_fee : globalRow.cod_fee),
      fragileFee: Number(useCustom ? frRow.fragile_fee : globalRow.fragile_fee),
      pickupFee: Number(useCustom ? frRow.pickup_fee : 0),
      volumetricDivisor: Number(globalRow.volumetric_divisor || 5000),
      gstPercent: Number(globalRow.gst_percent || 18),
      minCharge: Number(globalRow.min_charge || 50),
      franchiseCommissionPercent: Number(globalRow.franchise_commission_percent || 10),
      requireOriginFranchise: Boolean(globalRow.require_origin_franchise),
      requireVerifiedCoords: Boolean(globalRow.require_verified_coords),
      pricingSource: useCustom ? 'franchise_custom' : 'backoffice_default',
    },
  };
}

async function computeParcelQuote({
  senderPincode, receiverPincode, senderLat, senderLng, receiverLat, receiverLng,
  actualWeightKg, lengthCm, breadthCm, heightCm, boxTypeId, paymentMode, fragile,
}) {
  const originFranchise = await findActiveFranchiseByPincode(senderPincode);
  const destinationFranchise = await findActiveFranchiseByPincode(receiverPincode);
  const { effective } = await getEffectivePricing(originFranchise?.id || null);

  if (effective.requireOriginFranchise && !originFranchise) {
    return {
      error: `No active Town Franchise covers pickup pincode ${senderPincode}.`,
      originFranchise: null,
      destinationFranchise,
    };
  }

  let boxType = null;
  if (boxTypeId) {
    boxType = await db.queryOne(
      DB,
      `SELECT * FROM dbo.commerza_parcel_box_types
       WHERE id = @id AND is_active = true AND (franchise_id IS NULL OR franchise_id = @fid)`,
      { id: Number(boxTypeId), fid: Number(originFranchise?.id || 0) }
    );
    if (!boxType) return { error: 'Selected box type is not available for this area.' };
  }

  const hasCoords = validCoords(senderLat, senderLng) && validCoords(receiverLat, receiverLng);
  if (effective.requireVerifiedCoords && !hasCoords) {
    return { error: 'Verified From and To Latitude & Longitude coordinates are required.' };
  }

  const road = hasCoords
    ? await roadDistanceKm(Number(senderLat), Number(senderLng), Number(receiverLat), Number(receiverLng))
    : { distanceKm: 0, distanceSource: '' };
  const distanceKm = road.distanceKm;
  const len = boxType ? Number(boxType.length_cm) : Number(lengthCm || 0);
  const br = boxType ? Number(boxType.breadth_cm) : Number(breadthCm || 0);
  const ht = boxType ? Number(boxType.height_cm) : Number(heightCm || 0);
  const actualKg = Math.max(0.1, Number(actualWeightKg || 0.5));
  if (boxType && actualKg > Number(boxType.max_weight_kg)) {
    return { error: `Actual weight (${actualKg} kg) exceeds ${boxType.name} max weight (${boxType.max_weight_kg} kg).` };
  }

  const volumetricWeightKg = len > 0 && br > 0 && ht > 0
    ? Number(((len * br * ht) / effective.volumetricDivisor).toFixed(3))
    : 0;
  const chargeableWeightKg = Number(Math.max(actualKg, volumetricWeightKg).toFixed(3));

  const perKm = boxType?.per_km_override != null ? Number(boxType.per_km_override) : effective.perKmRate;
  const perKg = boxType?.per_kg_override != null ? Number(boxType.per_kg_override) : effective.perKgRate;
  const extraKm = Math.max(0, distanceKm - effective.includedKm);
  const distanceCharge = Number((extraKm * perKm).toFixed(2));
  const weightCharge = Number((chargeableWeightKg * perKg).toFixed(2));
  const boxFee = Number(boxType?.box_fee || 0);
  const codCharge = String(paymentMode || '').toLowerCase() === 'cod' ? effective.codFee : 0;
  const fragileCharge = fragile ? effective.fragileFee : 0;
  const pickupFee = effective.pickupFee;

  const rawSubtotal = effective.baseCharge + distanceCharge + weightCharge + boxFee + codCharge + fragileCharge + pickupFee;
  const subtotal = Number(Math.max(effective.minCharge, rawSubtotal).toFixed(2));
  const gstAmount = Number((subtotal * (effective.gstPercent / 100)).toFixed(2));
  const totalAmount = Number((subtotal + gstAmount).toFixed(2));
  const commissionAmount = Number((subtotal * (effective.franchiseCommissionPercent / 100)).toFixed(2));

  return {
    originFranchise,
    destinationFranchise,
    boxType,
    quote: {
      distanceKm,
      distanceSource: road.distanceSource,
      actualWeightKg: actualKg,
      volumetricWeightKg,
      chargeableWeightKg,
      dimensionsCm: { length: len, breadth: br, height: ht },
      baseCharge: effective.baseCharge,
      includedKm: effective.includedKm,
      distanceCharge,
      weightCharge,
      boxFee,
      codCharge,
      fragileCharge,
      pickupFee,
      subtotal,
      gstPercent: effective.gstPercent,
      gstAmount,
      totalAmount,
      commissionAmount,
      pricingSource: effective.pricingSource,
      routingType: originFranchise && destinationFranchise && Number(originFranchise.id) === Number(destinationFranchise.id)
        ? 'same_franchise_local'
        : 'inter_franchise_handoff',
    },
  };
}

/* ==================== ADMIN BACKOFFICE ==================== */
const adminGuard = [auth, requireType('admin')];

router.get('/api/admin/parcel-delivery-settings', ...adminGuard, asyncHandler(async (_req, res) => {
  await ensureParcelSchema();
  const settings = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_parcel_pricing_settings WHERE id = 1');
  const boxTypes = await db.query(DB, 'SELECT * FROM dbo.commerza_parcel_box_types WHERE franchise_id IS NULL ORDER BY sort_order ASC, id ASC');
  res.json({ status: 'true', settings, boxTypes });
}));

router.put('/api/admin/parcel-delivery-settings', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const b = req.body || {};
  const err = firstError([
    checkNumber(b.base_charge, 'Base charge', { required: true, min: 0, max: 50000 }),
    checkNumber(b.included_km, 'Included km', { required: true, min: 0, max: 500 }),
    checkNumber(b.per_km_rate, 'Per-km rate', { required: true, min: 0, max: 5000 }),
    checkNumber(b.per_kg_rate, 'Per-kg rate', { required: true, min: 0, max: 5000 }),
    checkNumber(b.volumetric_divisor, 'Volumetric divisor', { required: true, min: 1000, max: 10000 }),
    checkNumber(b.cod_fee, 'COD fee', { required: true, min: 0, max: 5000 }),
    checkNumber(b.fragile_fee, 'Fragile fee', { required: true, min: 0, max: 5000 }),
    checkNumber(b.gst_percent, 'GST %', { required: true, min: 0, max: 28 }),
    checkNumber(b.min_charge, 'Minimum charge', { required: true, min: 0, max: 50000 }),
    checkNumber(b.franchise_commission_percent, 'Franchise commission %', { required: true, min: 0, max: 100 }),
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });

  const settings = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_parcel_pricing_settings
     SET base_charge = @base_charge,
         included_km = @included_km,
         per_km_rate = @per_km_rate,
         per_kg_rate = @per_kg_rate,
         volumetric_divisor = @volumetric_divisor,
         cod_fee = @cod_fee,
         fragile_fee = @fragile_fee,
         gst_percent = @gst_percent,
         min_charge = @min_charge,
         franchise_commission_percent = @franchise_commission_percent,
         require_origin_franchise = COALESCE(@require_origin_franchise, require_origin_franchise),
         require_verified_coords = COALESCE(@require_verified_coords, require_verified_coords),
         updated_by = @actor,
         updated_at = NOW()
     WHERE id = 1
     RETURNING *`,
    {
      base_charge: Number(b.base_charge),
      included_km: Number(b.included_km),
      per_km_rate: Number(b.per_km_rate),
      per_kg_rate: Number(b.per_kg_rate),
      volumetric_divisor: parseInt(b.volumetric_divisor, 10),
      cod_fee: Number(b.cod_fee),
      fragile_fee: Number(b.fragile_fee),
      gst_percent: Number(b.gst_percent),
      min_charge: Number(b.min_charge),
      franchise_commission_percent: Number(b.franchise_commission_percent),
      require_origin_franchise: typeof b.require_origin_franchise === 'boolean' ? b.require_origin_franchise : null,
      require_verified_coords: typeof b.require_verified_coords === 'boolean' ? b.require_verified_coords : null,
      actor: String(req.user?.email || req.user?.name || 'Admin'),
    }
  );
  res.json({ status: 'true', message: 'Backoffice parcel delivery settings saved', settings });
}));

router.get('/api/admin/parcel-box-types', ...adminGuard, asyncHandler(async (_req, res) => {
  await ensureParcelSchema();
  const boxTypes = await db.query(DB, 'SELECT * FROM dbo.commerza_parcel_box_types WHERE franchise_id IS NULL ORDER BY sort_order ASC, id ASC');
  res.json({ status: 'true', boxTypes });
}));

router.post('/api/admin/parcel-box-types', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const b = req.body || {};
  const err = firstError([
    checkText(str(b.code), 'Box code', { required: true, min: 2, max: 40 }),
    checkText(str(b.name), 'Box name', { required: true, min: 2, max: 120 }),
    checkNumber(b.length_cm, 'Length', { required: true, min: 1, max: 500 }),
    checkNumber(b.breadth_cm, 'Breadth', { required: true, min: 1, max: 500 }),
    checkNumber(b.height_cm, 'Height', { required: true, min: 1, max: 500 }),
    checkNumber(b.max_weight_kg, 'Max weight', { required: true, min: 0.1, max: 500 }),
    checkNumber(b.box_fee ?? 0, 'Box fee', { required: false, min: 0, max: 10000 }),
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });
  const boxType = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_parcel_box_types (franchise_id, code, name, length_cm, breadth_cm, height_cm, max_weight_kg, box_fee, sort_order)
     VALUES (NULL, @code, @name, @l, @b, @h, @w, @fee, @sort) RETURNING *`,
    {
      code: str(b.code).toUpperCase(), name: str(b.name),
      l: Number(b.length_cm), b: Number(b.breadth_cm), h: Number(b.height_cm),
      w: Number(b.max_weight_kg), fee: Number(b.box_fee || 0), sort: parseInt(b.sort_order || 0, 10) || 0,
    }
  );
  res.status(201).json({ status: 'true', boxType });
}));

router.put('/api/admin/parcel-box-types/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const boxType = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_parcel_box_types
     SET code = COALESCE(NULLIF(@code, ''), code),
         name = COALESCE(NULLIF(@name, ''), name),
         length_cm = COALESCE(@l, length_cm),
         breadth_cm = COALESCE(@b, breadth_cm),
         height_cm = COALESCE(@h, height_cm),
         max_weight_kg = COALESCE(@w, max_weight_kg),
         box_fee = COALESCE(@fee, box_fee),
         updated_at = NOW()
     WHERE id = @id AND franchise_id IS NULL RETURNING *`,
    {
      id,
      code: str(b.code).toUpperCase(), name: str(b.name),
      l: b.length_cm !== undefined ? Number(b.length_cm) : null,
      b: b.breadth_cm !== undefined ? Number(b.breadth_cm) : null,
      h: b.height_cm !== undefined ? Number(b.height_cm) : null,
      w: b.max_weight_kg !== undefined ? Number(b.max_weight_kg) : null,
      fee: b.box_fee !== undefined ? Number(b.box_fee) : null,
    }
  );
  if (!boxType) return res.status(404).json({ status: 'false', message: 'Box type not found' });
  res.json({ status: 'true', boxType });
}));

router.patch('/api/admin/parcel-box-types/:id/toggle', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const boxType = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_parcel_box_types SET is_active = NOT is_active, updated_at = NOW()
     WHERE id = @id AND franchise_id IS NULL RETURNING *`,
    { id }
  );
  if (!boxType) return res.status(404).json({ status: 'false', message: 'Box type not found' });
  res.json({ status: 'true', boxType });
}));

router.get('/api/admin/parcel-orders', ...adminGuard, asyncHandler(async (_req, res) => {
  await ensureParcelSchema();
  const orders = await db.query(
    DB,
    `SELECT s.*,
            COALESCE(s.sender_json->>'name', '') AS sender_name,
            COALESCE(s.sender_json->>'phone', '') AS sender_phone,
            COALESCE(s.origin_pincode, s.sender_json->>'pincode', '') AS sender_pincode,
            COALESCE(s.receiver_json->>'name', '') AS receiver_name,
            COALESCE(s.receiver_json->>'phone', '') AS receiver_phone,
            COALESCE(s.dest_pincode, s.receiver_json->>'pincode', '') AS receiver_pincode,
            fo.name AS origin_franchise_name, fo.code AS origin_franchise_code,
            fd.name AS destination_franchise_name, fd.code AS destination_franchise_code
     FROM dbo.commerza_franchise_shipments s
     LEFT JOIN dbo.commerza_franchises fo ON fo.id = COALESCE(s.origin_franchise_id, s.franchise_id)
     LEFT JOIN dbo.commerza_franchises fd ON fd.id = s.destination_franchise_id
     WHERE s.booking_source = 'member_portal'
     ORDER BY s.id DESC
     LIMIT 200`
  );
  res.json({ status: 'true', orders });
}));

/* ==================== DELIVERY FRANCHISE ==================== */
const franchiseGuard = [auth, requireType('franchise')];

router.get('/api/franchise/box-types', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const [ownBoxes, globalBoxes] = await Promise.all([
    db.query(DB, 'SELECT * FROM dbo.commerza_parcel_box_types WHERE franchise_id = @fid ORDER BY sort_order ASC, id ASC', { fid }),
    db.query(DB, 'SELECT * FROM dbo.commerza_parcel_box_types WHERE franchise_id IS NULL AND is_active = true ORDER BY sort_order ASC, id ASC'),
  ]);
  res.json({ status: 'true', boxTypes: ownBoxes, defaultBoxTypes: globalBoxes });
}));

router.post('/api/franchise/box-types', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const err = firstError([
    checkText(str(b.code), 'Box code', { required: true, min: 2, max: 40 }),
    checkText(str(b.name), 'Box name', { required: true, min: 2, max: 120 }),
    checkNumber(b.length_cm, 'Length', { required: true, min: 1, max: 500 }),
    checkNumber(b.breadth_cm, 'Breadth', { required: true, min: 1, max: 500 }),
    checkNumber(b.height_cm, 'Height', { required: true, min: 1, max: 500 }),
    checkNumber(b.max_weight_kg, 'Max weight', { required: true, min: 0.1, max: 500 }),
    checkNumber(b.box_fee ?? 0, 'Box fee', { required: false, min: 0, max: 10000 }),
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });
  const boxType = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_parcel_box_types (franchise_id, code, name, length_cm, breadth_cm, height_cm, max_weight_kg, box_fee, sort_order)
     VALUES (@fid, @code, @name, @l, @b, @h, @w, @fee, @sort) RETURNING *`,
    {
      fid, code: str(b.code).toUpperCase(), name: str(b.name),
      l: Number(b.length_cm), b: Number(b.breadth_cm), h: Number(b.height_cm),
      w: Number(b.max_weight_kg), fee: Number(b.box_fee || 0), sort: parseInt(b.sort_order || 0, 10) || 0,
    }
  );
  res.status(201).json({ status: 'true', boxType });
}));

router.put('/api/franchise/box-types/:id', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10) || 0;
  const b = req.body || {};
  const boxType = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_parcel_box_types
     SET code = COALESCE(NULLIF(@code, ''), code),
         name = COALESCE(NULLIF(@name, ''), name),
         length_cm = COALESCE(@l, length_cm),
         breadth_cm = COALESCE(@b, breadth_cm),
         height_cm = COALESCE(@h, height_cm),
         max_weight_kg = COALESCE(@w, max_weight_kg),
         box_fee = COALESCE(@fee, box_fee),
         updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid RETURNING *`,
    {
      id, fid,
      code: str(b.code).toUpperCase(), name: str(b.name),
      l: b.length_cm !== undefined ? Number(b.length_cm) : null,
      b: b.breadth_cm !== undefined ? Number(b.breadth_cm) : null,
      h: b.height_cm !== undefined ? Number(b.height_cm) : null,
      w: b.max_weight_kg !== undefined ? Number(b.max_weight_kg) : null,
      fee: b.box_fee !== undefined ? Number(b.box_fee) : null,
    }
  );
  if (!boxType) return res.status(404).json({ status: 'false', message: 'Franchise box type not found' });
  res.json({ status: 'true', boxType });
}));

router.patch('/api/franchise/box-types/:id/toggle', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const id = parseInt(req.params.id, 10) || 0;
  const boxType = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_parcel_box_types SET is_active = NOT is_active, updated_at = NOW()
     WHERE id = @id AND franchise_id = @fid RETURNING *`,
    { id, fid }
  );
  if (!boxType) return res.status(404).json({ status: 'false', message: 'Franchise box type not found' });
  res.json({ status: 'true', boxType });
}));

router.get('/api/franchise/delivery-charges', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const pricing = await getEffectivePricing(fid);
  res.json({ status: 'true', ...pricing });
}));

router.put('/api/franchise/delivery-charges', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const b = req.body || {};
  const useDefaults = Boolean(b.use_backoffice_defaults);
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_delivery_charges
       (franchise_id, use_backoffice_defaults, base_charge, included_km, per_km_rate, per_kg_rate, cod_fee, fragile_fee, pickup_fee, updated_at)
     VALUES
       (@fid, @useDef, @base, @incKm, @perKm, @perKg, @cod, @fragile, @pickup, NOW())
     ON CONFLICT (franchise_id) DO UPDATE SET
       use_backoffice_defaults = EXCLUDED.use_backoffice_defaults,
       base_charge = EXCLUDED.base_charge,
       included_km = EXCLUDED.included_km,
       per_km_rate = EXCLUDED.per_km_rate,
       per_kg_rate = EXCLUDED.per_kg_rate,
       cod_fee = EXCLUDED.cod_fee,
       fragile_fee = EXCLUDED.fragile_fee,
       pickup_fee = EXCLUDED.pickup_fee,
       updated_at = NOW()
     RETURNING *`,
    {
      fid,
      useDef: useDefaults,
      base: Number(b.base_charge ?? 40),
      incKm: Number(b.included_km ?? 2),
      perKm: Number(b.per_km_rate ?? 8),
      perKg: Number(b.per_kg_rate ?? 25),
      cod: Number(b.cod_fee ?? 25),
      fragile: Number(b.fragile_fee ?? 20),
      pickup: Number(b.pickup_fee ?? 0),
    }
  );
  res.json({ status: 'true', message: 'Franchise delivery charges updated', franchiseOverride: row });
}));

router.get('/api/franchise/member-parcels', ...franchiseGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const fid = Number(req.user.franchiseId);
  const parcels = await db.query(
    DB,
    `SELECT s.*,
            COALESCE(s.sender_json->>'name', '') AS sender_name,
            COALESCE(s.sender_json->>'phone', '') AS sender_phone,
            COALESCE(s.origin_pincode, s.sender_json->>'pincode', '') AS sender_pincode,
            COALESCE(s.receiver_json->>'name', '') AS receiver_name,
            COALESCE(s.receiver_json->>'phone', '') AS receiver_phone,
            COALESCE(s.dest_pincode, s.receiver_json->>'pincode', '') AS receiver_pincode,
            fo.name AS origin_franchise_name, fd.name AS destination_franchise_name
     FROM dbo.commerza_franchise_shipments s
     LEFT JOIN dbo.commerza_franchises fo ON fo.id = COALESCE(s.origin_franchise_id, s.franchise_id)
     LEFT JOIN dbo.commerza_franchises fd ON fd.id = s.destination_franchise_id
     WHERE s.booking_source = 'member_portal'
       AND (s.franchise_id = @fid OR s.origin_franchise_id = @fid OR s.destination_franchise_id = @fid)
     ORDER BY s.id DESC
     LIMIT 150`,
    { fid }
  );
  res.json({ status: 'true', parcels });
}));

/* ==================== MEMBER PORTAL ==================== */
const memberGuard = [auth, requireType('member')];

router.get('/api/member/parcel-orders/meta', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const regno = Number(req.user?.plid || 0);
  const senderPin = str(req.query?.pincode);
  const originFranchise = /^\d{6}$/.test(senderPin) ? await findActiveFranchiseByPincode(senderPin) : null;
  const fid = Number(originFranchise?.id || 0);

  const [boxTypes, pricing] = await Promise.all([
    db.query(
      DB,
      `SELECT * FROM dbo.commerza_parcel_box_types
       WHERE is_active = true AND (franchise_id IS NULL OR franchise_id = @fid)
       ORDER BY (CASE WHEN franchise_id IS NOT NULL THEN 0 ELSE 1 END), sort_order ASC, id ASC`,
      { fid }
    ),
    getEffectivePricing(fid || null),
  ]);
  const walletBalance = Number(await db.scalar('affiliate', 'SELECT COALESCE(available_fund, 0) FROM member_performance WHERE regno = @regno LIMIT 1', { regno }) || 0);
  res.json({ status: 'true', boxTypes, pricing: pricing.effective, originFranchise, walletBalance });
}));

router.post('/api/member/parcel-orders/verify-location', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const b = req.body || {};
  const err = firstError([
    checkPin(b.senderPincode, 'From pincode'),
    checkPin(b.receiverPincode, 'To pincode'),
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });
  if (!validCoords(b.senderLat, b.senderLng) || !validCoords(b.receiverLat, b.receiverLng)) {
    return res.status(400).json({ status: 'false', message: 'Valid From and To Latitude & Longitude are required.' });
  }
  const road = await roadDistanceKm(Number(b.senderLat), Number(b.senderLng), Number(b.receiverLat), Number(b.receiverLng));
  const distanceKm = road.distanceKm;
  const [originFranchise, destinationFranchise, settings] = await Promise.all([
    findActiveFranchiseByPincode(b.senderPincode),
    findActiveFranchiseByPincode(b.receiverPincode),
    db.queryOne(DB, 'SELECT require_origin_franchise FROM dbo.commerza_parcel_pricing_settings WHERE id = 1'),
  ]);
  if (settings?.require_origin_franchise && !originFranchise) {
    return res.status(400).json({ status: 'false', message: `No active Town Franchise covers pickup pincode ${b.senderPincode}.` });
  }
  res.json({
    status: 'true',
    verified: true,
    distanceKm,
    distanceSource: road.distanceSource,
    originFranchise,
    destinationFranchise,
    routingType: originFranchise && destinationFranchise && Number(originFranchise.id) === Number(destinationFranchise.id)
      ? 'same_franchise_local'
      : 'inter_franchise_handoff',
  });
}));

router.post('/api/member/parcel-orders/quote', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const b = req.body || {};
  const err = firstError([
    checkPin(b.senderPincode, 'From pincode'),
    checkPin(b.receiverPincode, 'To pincode'),
    checkNumber(b.actualWeightKg, 'Actual weight (kg)', { required: true, min: 0.1, max: 500 }),
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });
  const calc = await computeParcelQuote(b);
  if (calc.error) return res.status(400).json({ status: 'false', message: calc.error });
  res.json({ status: 'true', ...calc });
}));

router.post('/api/member/parcel-orders', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const regno = Number(req.user?.plid || 0);
  const b = req.body || {};
  const s = b.sender || {};
  const r = b.receiver || {};
  const paymentMode = String(b.paymentMode || 'wallet').toLowerCase();
  if (!['wallet', 'cod'].includes(paymentMode)) {
    return res.status(400).json({ status: 'false', message: 'Payment mode must be wallet or cod.' });
  }

  const err = firstError([
    checkText(str(s.name), 'From name', { required: true, min: 2, max: 150 }),
    checkMobile(s.phone, 'From phone'),
    checkPin(s.pincode, 'From pincode'),
    checkText(str(s.address), 'From address', { required: true, min: 5, max: 300 }),
    checkText(str(r.name), 'To name', { required: true, min: 2, max: 150 }),
    checkMobile(r.phone, 'To phone'),
    checkPin(r.pincode, 'To pincode'),
    checkText(str(r.address), 'To address', { required: true, min: 5, max: 300 }),
    checkNumber(b.actualWeightKg, 'Actual weight (kg)', { required: true, min: 0.1, max: 500 }),
    checkText(str(b.contents), 'Package contents', { required: true, min: 2, max: 200 }),
  ]);
  if (err) return res.status(400).json({ status: 'false', message: err });

  const calc = await computeParcelQuote({
    senderPincode: s.pincode,
    receiverPincode: r.pincode,
    senderLat: s.latitude,
    senderLng: s.longitude,
    receiverLat: r.latitude,
    receiverLng: r.longitude,
    actualWeightKg: b.actualWeightKg,
    lengthCm: b.lengthCm,
    breadthCm: b.breadthCm,
    heightCm: b.heightCm,
    boxTypeId: b.boxTypeId,
    paymentMode,
    fragile: Boolean(b.fragile),
  });
  if (calc.error) return res.status(400).json({ status: 'false', message: calc.error });

  const totalAmount = calc.quote.totalAmount;
  let paymentStatus = paymentMode === 'cod' ? 'cod_pending' : 'paid_wallet';
  if (paymentMode === 'wallet') {
    const paid = await db.tx('affiliate', async (t) => {
      const row = await t.queryOne(
        `UPDATE member_performance
         SET available_fund = COALESCE(available_fund, 0) - @amt,
             used_fund = COALESCE(used_fund, 0) + @amt
         WHERE regno = @regno AND COALESCE(available_fund, 0) >= @amt
         RETURNING available_fund`,
        { regno, amt: totalAmount }
      );
      if (!row) return null;
      await t.exec(
        `INSERT INTO tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
         VALUES (@regno, 'Dr', @amt, @regno, NOW(), @remark, 1, 1, 1, 1, @bal, 'MEMBER PARCEL ORDER')`,
        { regno, amt: totalAmount, remark: `Member parcel order ${s.pincode} -> ${r.pincode}`, bal: Number(row.available_fund) }
      );
      return Number(row.available_fund);
    });
    if (paid === null) {
      return res.status(400).json({ status: 'false', message: `Insufficient Member E-Wallet balance. Required: ₹${totalAmount}` });
    }
  }

  const awb = `ZPM${Date.now().toString().slice(-6)}${crypto.randomInt(100, 999)}`;
  const originFid = calc.originFranchise ? Number(calc.originFranchise.id) : null;
  const destFid = calc.destinationFranchise ? Number(calc.destinationFranchise.id) : null;
  const dims = calc.quote.dimensionsCm;

  const eddDate = new Date();
  eddDate.setDate(eddDate.getDate() + 3);
  const senderJson = {
    name: str(s.name),
    phone: cleanMobile(s.phone),
    pincode: str(s.pincode),
    address: str(s.address),
    landmark: str(s.landmark),
    notes: str(s.notes),
    city: str(s.city),
    state: str(s.state),
    addressType: str(s.addressType || 'Home'),
    latitude: Number(s.latitude),
    longitude: Number(s.longitude),
  };
  const receiverJson = {
    name: str(r.name),
    phone: cleanMobile(r.phone),
    pincode: str(r.pincode),
    address: str(r.address),
    landmark: str(r.landmark),
    notes: str(r.notes),
    city: str(r.city),
    state: str(r.state),
    addressType: str(r.addressType || 'Home'),
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
  };

  const shipment = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_shipments (
       franchise_id, awb, booking_source, member_regno, origin_franchise_id, destination_franchise_id,
       sender_json, receiver_json, origin_pincode, dest_pincode,
       sender_latitude, sender_longitude, receiver_latitude, receiver_longitude,
       distance_km, actual_weight_kg, volumetric_weight_kg, chargeable_weight_kg,
       box_type_id, box_type_name, is_fragile, fragile, contents, declared_value, pieces,
       payment_mode, cod_amount, paid_by, amount_collected,
       freight_amount, gst_amount, commission_amount, status, payment_status, edd, pricing_breakdown_json
     ) VALUES (
       @fid, @awb, 'member_portal', @regno, @originFid, @destFid,
       @sender::jsonb, @receiver::jsonb, @sPin, @rPin,
       @sLat, @sLng, @rLat, @rLng,
       @distKm, @actWt, @volWt, @chgWt,
       @boxId, @boxName, @fragile, @fragile, @contents, @declVal, @pieces,
       @payMode, @codAmt, @paidBy, @collected,
       @freight, @gst, @comm, 'booked', @payStatus, @edd, @breakdown::jsonb
     ) RETURNING *`,
    {
      fid: originFid || 0,
      awb,
      regno,
      originFid,
      destFid,
      sender: JSON.stringify(senderJson),
      receiver: JSON.stringify(receiverJson),
      sPin: str(s.pincode),
      rPin: str(r.pincode),
      sLat: Number(s.latitude), sLng: Number(s.longitude),
      rLat: Number(r.latitude), rLng: Number(r.longitude),
      distKm: calc.quote.distanceKm,
      actWt: calc.quote.actualWeightKg,
      volWt: calc.quote.volumetricWeightKg, chgWt: calc.quote.chargeableWeightKg,
      boxId: calc.boxType ? Number(calc.boxType.id) : null,
      boxName: calc.boxType ? calc.boxType.name : `Custom (${dims.length}x${dims.breadth}x${dims.height} cm)`,
      fragile: Boolean(b.fragile),
      contents: str(b.contents),
      declVal: Number(b.declaredValue || 0),
      pieces: parseInt(b.pieces || 1, 10) || 1,
      payMode: paymentMode,
      codAmt: paymentMode === 'cod' ? totalAmount : 0,
      paidBy: paymentMode === 'cod' ? 'receiver' : 'sender',
      collected: paymentMode === 'wallet' ? totalAmount : 0,
      freight: totalAmount,
      gst: calc.quote.gstAmount,
      comm: calc.quote.commissionAmount,
      payStatus: paymentStatus,
      edd: eddDate.toISOString().slice(0, 10),
      breakdown: JSON.stringify(calc.quote),
    }
  );

  res.status(201).json({
    status: 'true',
    message: `Parcel booked (${awb}) and routed to ${calc.originFranchise?.name || 'Area Franchise'}`,
    shipment,
    originFranchise: calc.originFranchise,
    destinationFranchise: calc.destinationFranchise,
    quote: calc.quote,
  });
}));

router.get('/api/member/parcel-orders', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const regno = Number(req.user?.plid || 0);
  const orders = await db.query(
    DB,
    `SELECT s.*,
            COALESCE(s.sender_json->>'name', '') AS sender_name,
            COALESCE(s.sender_json->>'phone', '') AS sender_phone,
            COALESCE(s.origin_pincode, s.sender_json->>'pincode', '') AS sender_pincode,
            COALESCE(s.receiver_json->>'name', '') AS receiver_name,
            COALESCE(s.receiver_json->>'phone', '') AS receiver_phone,
            COALESCE(s.dest_pincode, s.receiver_json->>'pincode', '') AS receiver_pincode,
            fo.name AS origin_franchise_name, fo.code AS origin_franchise_code,
            fd.name AS destination_franchise_name, fd.code AS destination_franchise_code
     FROM dbo.commerza_franchise_shipments s
     LEFT JOIN dbo.commerza_franchises fo ON fo.id = COALESCE(s.origin_franchise_id, s.franchise_id)
     LEFT JOIN dbo.commerza_franchises fd ON fd.id = s.destination_franchise_id
     WHERE s.booking_source = 'member_portal' AND s.member_regno = @regno
     ORDER BY s.id DESC`,
    { regno }
  );
  res.json({ status: 'true', orders });
}));

router.get('/api/member/parcel-orders/:id', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureParcelSchema();
  const regno = Number(req.user?.plid || 0);
  const id = parseInt(req.params.id, 10) || 0;
  const order = await db.queryOne(
    DB,
    `SELECT s.*,
            fo.name AS origin_franchise_name, fo.code AS origin_franchise_code, fo.phone AS origin_franchise_phone,
            fd.name AS destination_franchise_name, fd.code AS destination_franchise_code
     FROM dbo.commerza_franchise_shipments s
     LEFT JOIN dbo.commerza_franchises fo ON fo.id = COALESCE(s.origin_franchise_id, s.franchise_id)
     LEFT JOIN dbo.commerza_franchises fd ON fd.id = s.destination_franchise_id
     WHERE s.id = @id AND s.booking_source = 'member_portal' AND s.member_regno = @regno`,
    { id, regno }
  );
  if (!order) return res.status(404).json({ status: 'false', message: 'Parcel order not found' });
  res.json({ status: 'true', order });
}));

module.exports = router;
