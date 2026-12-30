'use strict';
/**
 * Bulk Details shared logic: schema, validation, output shapes and the Bulk Sellers package check.
 * Used by src/modules/bulk-details.js (bulk routes) and src/modules/partnerApi.js (Add Product, section 3).
 */
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');
const { memberRegnoForPartner } = require('./memberAccount');
const { memberRequests } = require('./businessPackages');
const { readDeliveryAreas, deliveryAreaOut, deliveryAreasOut, areaText, deliversTo, toRow } = require('./bulkDeliveryArea');
const { completePincodeArea } = require('./pincodeArea');
const { shopLogoSql } = require('./shopLogo');

const DB = 'shopping';
const STATUSES = ['pending', 'approved', 'rejected'];
const COMMISSION_TYPES = ['percent', 'amount'];
const MAX_MONEY = 99999999;

const posId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;

let ready = null;
function ensureBulkSchema() {
  if (!ready) {
    ready = ensureCommerzaSchema().then(() => db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_bulk_listings (
        id SERIAL PRIMARY KEY,
        pmid BIGINT NOT NULL,                              -- the Bulk Seller's shop (portal_master)
        member_regno BIGINT,
        sprid BIGINT,                                      -- optional link to the shop's own product (ims_subproduct)
        product_name VARCHAR(200) NOT NULL,
        description VARCHAR(2000) NOT NULL DEFAULT '',
        category VARCHAR(120) NOT NULL DEFAULT '',
        image_url VARCHAR(500) NOT NULL DEFAULT '',
        unit_code VARCHAR(20) NOT NULL,                    -- commerza_units.code: kg, pcs, l, box, ...
        unit_label VARCHAR(60) NOT NULL DEFAULT '',
        min_qty NUMERIC(14,3) NOT NULL,                    -- minimum order, in unit_code
        price_per_unit NUMERIC(12,2) NOT NULL,             -- bulk price of ONE unit
        available_qty NUMERIC(14,3),                       -- optional stock on hand, in unit_code
        commission_type VARCHAR(10) NOT NULL,              -- set by the seller only: percent (% of bulk price) | amount (per unit)
        commission_value NUMERIC(12,2) NOT NULL,
        commission_per_unit NUMERIC(12,2) NOT NULL,        -- commission of ONE unit in rupees
        status VARCHAR(20) NOT NULL DEFAULT 'pending',     -- pending | approved | rejected
        reject_reason VARCHAR(300) NOT NULL DEFAULT '',
        admin_note VARCHAR(300) NOT NULL DEFAULT '',
        reviewed_by VARCHAR(120) NOT NULL DEFAULT '',
        reviewed_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      -- who shares the commission: percent OF THE COMMISSION per level, set by admin on approval (see SPLIT_LEVELS)
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS commission_split JSONB NOT NULL DEFAULT '{}'::jsonb;
      -- where the seller delivers (lib/bulkDeliveryArea.js); area_level NULL = All India
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_level VARCHAR(20);   -- state | zone | district | taluk | pincode
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_state VARCHAR(100);
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_zone VARCHAR(100);
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_district VARCHAR(100);
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_taluk VARCHAR(100);
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_pincodes TEXT;       -- comma separated
      -- more areas after the main one above: [{ area_level, area_state, area_zone, area_district, area_taluk, area_pincodes }]
      ALTER TABLE dbo.commerza_bulk_listings ADD COLUMN IF NOT EXISTS area_extra JSONB NOT NULL DEFAULT '[]'::jsonb;
      CREATE INDEX IF NOT EXISTS ix_cbl_pmid ON dbo.commerza_bulk_listings (pmid, id DESC);
      CREATE INDEX IF NOT EXISTS ix_cbl_status ON dbo.commerza_bulk_listings (status, id DESC);
    `)).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** Levels admin can share a listing's commission with; ZzOON keeps whatever is not given to them. */
const SPLIT_LEVELS = ['state', 'zone', 'district', 'taluk', 'town', 'merchant'];

/**
 * Validates admin's commission split: { level: percent of the commission }. Returns { error } or { split }, where split
 * holds every level plus commerzaa (the rest), totalling 100.
 */
function readSplit(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Enter how the commission is split' };
  if (Object.keys(body).some((k) => !SPLIT_LEVELS.includes(k))) return { error: 'Unknown level in the commission split' };
  const split = {};
  let given = 0;
  for (const level of SPLIT_LEVELS) {
    const n = Number(body[level] ?? 0);
    if (!Number.isFinite(n) || n < 0 || n > 100) return { error: `The ${level} share must be between 0 and 100%` };
    split[level] = round4(n);
    given = round4(given + split[level]);
  }
  if (given > 100) return { error: `The commission split adds up to ${given}%. It cannot be more than 100%` };
  split.commerzaa = round4(100 - given);
  return { split };
}

/** For the owner and admin: the saved split, or null when the listing has none (not approved yet, or approved before splits). */
function splitOut(r) {
  const s = r.commission_split;
  return s && Object.keys(s).length ? s : null;
}

/** Listing as the partner (owner) and admin see it. */
function listingOut(r) {
  return {
    id: Number(r.id),
    pmid: Number(r.pmid),
    sprid: r.sprid == null ? null : Number(r.sprid),
    productName: r.product_name,
    description: r.description || '',
    category: r.category || '',
    imageUrl: r.image_url || '',
    unitCode: r.unit_code,
    unitLabel: r.unit_label || r.unit_code,
    minQty: Number(r.min_qty),
    pricePerUnit: Number(r.price_per_unit),
    minOrderValue: round2(Number(r.min_qty) * Number(r.price_per_unit)),
    availableQty: r.available_qty == null ? null : Number(r.available_qty),
    commissionType: r.commission_type,
    commissionValue: Number(r.commission_value),
    commissionPerUnit: Number(r.commission_per_unit),
    commissionSplit: splitOut(r),
    deliveryArea: deliveryAreaOut(r),
    deliveryAreas: deliveryAreasOut(r),
    deliveryAreaText: areaText(r),
    status: r.status,
    rejectReason: r.reject_reason || '',
    adminNote: r.admin_note || '',
    reviewedBy: r.reviewed_by || '',
    reviewedAt: r.reviewed_at || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** ok when this shop (pmid) has an approved, unexpired Bulk Sellers package; requestIds = those package requests. */
async function hasActiveBulkPackage(req) {
  const regno = await memberRegnoForPartner(Number(req.user.pmid), Number(req.user.memberRegno || 0));
  if (!regno) return { ok: false, regno: 0, requestIds: [] };
  const pmid = Number(req.user.pmid);
  const requests = await memberRequests(regno);
  // A member can own several shops (Seller, Professional, Bulk Sellers, ...), each with its own login: only the shop
  // the Bulk Sellers package was approved for is a Bulk Seller.
  const active = requests.filter((r) => String(r.businessType).toLowerCase().startsWith('bulk') && r.active && r.pmid === pmid);
  return { ok: active.length > 0, regno, requestIds: active.map((r) => Number(r.id)) };
}

async function activeUnits() {
  return db.query(DB, 'SELECT code, name, symbol, unit_group FROM commerza_units WHERE is_active = true ORDER BY sort_order, id');
}

/** Validates the partner's form. Returns { error } or { values } ready for SQL. */
async function readListing(body, pmid, runner = null) {
  const b = body || {};
  const productName = text(b.productName, 200);
  const unitCode = text(b.unitCode, 20).toLowerCase();
  const minQty = Number(b.minQty);
  const pricePerUnit = Number(b.pricePerUnit);
  const availableQty = b.availableQty === '' || b.availableQty == null ? null : Number(b.availableQty);
  // Only the seller sets it; admin approves it or rejects the request.
  const commissionType = text(b.commissionType, 10).toLowerCase();
  const commissionValue = b.commissionValue == null || b.commissionValue === '' ? NaN : Number(b.commissionValue);
  const sprid = posId(b.sprid) || null;

  if (productName.length < 2) return { error: 'Enter the product name' };
  if (!unitCode) return { error: 'Choose the unit (kg, piece, litre, ...)' };
  if (!Number.isFinite(minQty) || minQty <= 0 || minQty > 1e9) return { error: 'Minimum quantity must be more than 0' };
  if (!Number.isFinite(pricePerUnit) || pricePerUnit <= 0 || pricePerUnit > MAX_MONEY) return { error: 'Bulk price per unit must be more than 0' };
  if (availableQty !== null && (!Number.isFinite(availableQty) || availableQty < 0 || availableQty > 1e9)) return { error: 'Available quantity is not valid' };
  if (availableQty !== null && availableQty > 0 && availableQty < minQty) return { error: 'Available quantity cannot be less than the minimum quantity' };
  if (!COMMISSION_TYPES.includes(commissionType)) return { error: 'Choose the commission type: percent or amount' };
  if (!Number.isFinite(commissionValue) || commissionValue < 0) return { error: 'Enter the commission (0 or more)' };
  if (commissionType === 'percent' && commissionValue > 100) return { error: 'Commission percent cannot be more than 100' };
  if ((commissionType === 'amount' ? commissionValue : (pricePerUnit * commissionValue) / 100) >= pricePerUnit) return { error: 'Commission per unit must be less than the bulk price per unit' };

  const read = readDeliveryAreas(b);
  if (read.error) return { error: read.error };
  // Pincode area: every pincode must exist and be in the state; the district comes from them (one district).
  for (const a of read.list) {
    if (a.areaLevel !== 'pincode') continue;
    const pin = { level: 'pincode', state: a.areaState, district: a.areaDistrict, pincodes: a.areaPincodes };
    const pinError = await completePincodeArea(pin, { oneDistrict: true });
    if (pinError) return { error: `Delivery area: ${pinError}` };
    a.areaDistrict = pin.district;
  }
  const [mainArea, ...moreAreas] = read.list;
  const area = { values: { ...mainArea, areaExtra: JSON.stringify(moreAreas.map(toRow)) } };

  const unit = await db.queryOne(DB, 'SELECT code, name FROM commerza_units WHERE lower(code) = @code AND is_active = true', { code: unitCode });
  if (!unit) return { error: 'Unknown unit' };

  let imageUrl = '';
  let category = text(b.category, 120);
  if (b.imageUrl) imageUrl = text(b.imageUrl, 500);
  if (sprid) {
    const sql = `SELECT sp.productimages, pc.catname FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN product_category pc ON pc.catid = mp.catid
       WHERE sp.sprid = @sprid AND mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> 3`;
    const p = runner ? await runner.queryOne(sql, { sprid, pmid }) : await db.queryOne(DB, sql, { sprid, pmid });
    if (!p) return { error: 'That product is not one of your shop products' };
    imageUrl = String(p.productimages || '').split('^').filter(Boolean)[0] || imageUrl;
    if (!category) category = p.catname || '';
  }

  const commissionPerUnit = round2(commissionType === 'percent' ? (pricePerUnit * commissionValue) / 100 : commissionValue);
  return {
    values: {
      sprid,
      productName,
      description: text(b.description, 2000),
      category,
      imageUrl: imageUrl.slice(0, 500),
      unitCode: unit.code,
      unitLabel: text(unit.name, 60),
      minQty,
      pricePerUnit: round2(pricePerUnit),
      availableQty,
      commissionType,
      commissionValue: round2(commissionValue),
      commissionPerUnit,
      ...area.values,
    },
  };
}


const INSERT_SQL = `INSERT INTO dbo.commerza_bulk_listings
   (pmid, member_regno, sprid, product_name, description, category, image_url, unit_code, unit_label, min_qty,
    price_per_unit, available_qty, commission_type, commission_value, commission_per_unit,
    area_level, area_state, area_zone, area_district, area_taluk, area_pincodes, area_extra, status)
 VALUES (@pmid, @regno, @sprid, @productName, @description, @category, @imageUrl, @unitCode, @unitLabel, @minQty,
         @pricePerUnit, @availableQty, @commissionType, @commissionValue, @commissionPerUnit,
         @areaLevel, @areaState, @areaZone, @areaDistrict, @areaTaluk, @areaPincodes, @areaExtra::jsonb, 'pending')
 RETURNING *`;

/** Inserts a pending listing from readListing() values; `runner` = a db.tx handle, or null for a plain query. */
async function insertListing(values, { pmid, regno }, runner = null) {
  const params = { pmid, regno: regno || null, ...values };
  return runner ? runner.queryOne(INSERT_SQL, params) : db.queryOne(DB, INSERT_SQL, params);
}


// ----------------------------------------------------------------------------- Bulk Product List
// ONE list, shown the same in Admin → Bulk Sellers → Bulk Products and in the partner panel (Bulk Sellers → Bulk
// Product List, for shops with an active Bulk Sellers package): seller bulk requests admin approved in Bulk Seller
// Requests. MRP and image come from the seller's linked product when the request has none. Commission is never selected.
const BULK_ITEMS_SQL = `
  SELECT 'seller'::text AS source, l.id, l.sprid, l.product_name AS name, l.description, l.category,
         COALESCE(NULLIF(l.image_url, ''), NULLIF(split_part(COALESCE(sp.productimages, ''), '^', 1), ''), '') AS image_url,
         l.unit_code AS unit, l.min_qty, l.price_per_unit AS price, sp.sellmrp AS mrp, COALESCE(l.available_qty, sp.stocknet) AS available_qty,
         COALESCE(l.reviewed_at, l.updated_at) AS approved_at, l.pmid,
         l.area_level, l.area_state, l.area_zone, l.area_district, l.area_taluk, l.area_pincodes, l.area_extra,
         COALESCE(pm.companyname, '') AS seller_name, ${shopLogoSql('l.pmid')} AS seller_logo, COALESCE(sd.city, '') AS seller_city, COALESCE(sd.state, '') AS seller_state,
         COALESCE(pm.mobileno, '') AS seller_mobile, COALESCE(pm.address, '') AS seller_address
  FROM dbo.commerza_bulk_listings l
  LEFT JOIN ims_subproduct sp ON sp.sprid = l.sprid
  LEFT JOIN portal_master pm ON pm.pmid = l.pmid
  LEFT JOIN commerza_shop_details sd ON sd.pmid = l.pmid
  WHERE l.status = 'approved' AND NOT COALESCE(sp.seller_off, false)`; // not while the seller switched the product off

/** Bulk Product List sort keys (?sort=) -> ORDER BY. Unknown keys fall back to newest. */
const BULK_SORTS = {
  newest: 'i.approved_at DESC NULLS LAST, i.id DESC',
  price_asc: 'i.price ASC, i.id DESC',
  price_desc: 'i.price DESC, i.id DESC',
  min_qty_asc: 'i.min_qty ASC, i.id DESC',
  min_value_asc: '(i.min_qty * i.price) ASC, i.id DESC',
  savings_desc: `CASE WHEN i.mrp > 0 AND i.mrp > i.price THEN (i.mrp - i.price) / i.mrp ELSE 0 END DESC, i.id DESC`,
  name_asc: 'i.name ASC, i.id DESC',
};

/** SQL: the listing is open to the viewer only because its pincode is near (same taluk), not in the viewer's own area. */
const nearbySql = (viewer, params) => `(${deliversTo(viewer, params, { nearby: false })}) IS NOT TRUE`;

/** Delivery filters: area = the viewer's own area, or one delivery-area level of the listing. */
const DELIVERY_FILTERS = ['area', 'nearby', 'india', 'pincode', 'taluk', 'district', 'zone', 'state'];

/** SQL key of a listing's delivery level for the Bulk Product List tabs: india | state | zone | district | taluk | pincode | nearby. */
const areaKeySql = (nearby) => `CASE WHEN i.area_level IS NULL THEN 'india' WHEN i.area_level = 'pincode' AND ${nearby} THEN 'nearby' ELSE i.area_level END`;

/** Bulk Product List filters of a request (?delivery=area|nearby|india|pincode|taluk|district|zone|state&seller=&minPrice=&maxPrice=&maxOrderValue=&inStock=1&discount=1). */
function readBulkFilters(q) {
  const money = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, 1e15) : 0; };
  return {
    delivery: DELIVERY_FILTERS.includes(q.delivery) ? q.delivery : '',
    seller: posId(q.seller),
    minPrice: money(q.minPrice),
    maxPrice: money(q.maxPrice),
    maxOrderValue: money(q.maxOrderValue),
    inStock: q.inStock === '1',
    discount: q.discount === '1',
  };
}

/** WHERE for the Bulk Product List: scope (pmid), the viewer's area (see bulkViewer), search, category and readBulkFilters(). */
function bulkWhere({ search = '', pmid = 0, category = '', id = 0, viewer = null, filters = {} }, params) {
  const conds = [];
  if (viewer) conds.push(deliversTo(viewer, params));
  const f = filters;
  if (f.delivery === 'india') conds.push('i.area_level IS NULL');
  if (viewer && f.delivery === 'area') conds.push(`i.area_level IS NOT NULL AND ${deliversTo(viewer, params, { nearby: false })}`);
  if (viewer && f.delivery === 'nearby') conds.push(`i.area_level = 'pincode' AND ${nearbySql(viewer, params)}`);
  if (f.delivery === 'pincode') conds.push(`i.area_level = 'pincode'${viewer ? ` AND NOT ${nearbySql(viewer, params)}` : ''}`);
  if (['taluk', 'district', 'zone', 'state'].includes(f.delivery)) { conds.push('i.area_level = @deliveryLevel'); params.deliveryLevel = f.delivery; }
  if (f.seller) { conds.push('i.pmid = @seller'); params.seller = f.seller; }
  if (f.minPrice) { conds.push('i.price >= @minPrice'); params.minPrice = f.minPrice; }
  if (f.maxPrice) { conds.push('i.price <= @maxPrice'); params.maxPrice = f.maxPrice; }
  if (f.maxOrderValue) { conds.push('i.min_qty * i.price <= @maxOrderValue'); params.maxOrderValue = f.maxOrderValue; }
  if (f.inStock) conds.push('i.available_qty > 0');
  if (f.discount) conds.push('i.mrp > i.price');
  if (pmid) { conds.push('i.pmid = @pmid'); params.pmid = pmid; }
  if (id) { conds.push('i.id = @itemId'); params.itemId = id; }
  if (search) {
    conds.push('(i.name ILIKE @like OR i.category ILIKE @like OR i.description ILIKE @like OR i.seller_name ILIKE @like OR i.seller_city ILIKE @like OR i.seller_state ILIKE @like)');
    params.like = `%${search}%`;
  }
  if (category) { conds.push(`COALESCE(NULLIF(i.category, ''), 'Other') = @category`); params.category = category; }
  return conds.length ? `WHERE ${conds.join(' AND ')}` : '';
}

/** The Bulk Product List, optionally one shop's items only (pmid). Returns { rows, total }. */
async function bulkItems({ search = '', limit = 1000, offset = 0, pmid = 0, category = '', sort = 'newest', id = 0, viewer = null, filters = {} } = {}) {
  await ensureBulkSchema();
  const params = { limit, offset };
  const where = bulkWhere({ search, pmid, category, id, viewer, filters }, params);
  const nearby = viewer ? `(i.area_level = 'pincode' AND ${nearbySql(viewer, params)})` : 'FALSE';
  const orderBy = BULK_SORTS[sort] || BULK_SORTS.newest;
  const [rows, total] = await Promise.all([
    db.query(DB, `SELECT i.*, ${nearby} AS nearby FROM (${BULK_ITEMS_SQL}) i ${where} ORDER BY ${orderBy} LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM (${BULK_ITEMS_SQL}) i ${where}`, params),
  ]);
  return { rows, total: Number(total || 0) };
}

/** Category counts for the Bulk Product List filter chips (scope + search + filters, ignoring the chosen category). */
async function bulkCategories({ search = '', pmid = 0, viewer = null, filters = {} } = {}) {
  await ensureBulkSchema();
  const params = {};
  const where = bulkWhere({ search, pmid, viewer, filters }, params);
  const rows = await db.query(
    DB,
    `SELECT COALESCE(NULLIF(i.category, ''), 'Other') AS name, COUNT(*)::int AS n
     FROM (${BULK_ITEMS_SQL}) i ${where}
     GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 50`,
    params
  );
  return rows.map((r) => ({ name: r.name, count: Number(r.n) }));
}

/**
 * Counts per delivery level for the Bulk Product List tabs (scope + search + category + filters, ignoring the chosen
 * delivery tab): { india, state, zone, district, taluk, pincode, nearby }.
 */
async function bulkAreaCounts({ search = '', pmid = 0, category = '', viewer = null, filters = {} } = {}) {
  await ensureBulkSchema();
  const params = {};
  const where = bulkWhere({ search, pmid, category, viewer, filters: { ...filters, delivery: '' } }, params);
  const nearby = viewer ? nearbySql(viewer, params) : 'FALSE';
  const rows = await db.query(
    DB,
    `SELECT ${areaKeySql(nearby)} AS k, COUNT(*)::int AS n FROM (${BULK_ITEMS_SQL}) i ${where} GROUP BY 1`,
    params
  );
  return Object.fromEntries(rows.map((r) => [r.k, Number(r.n)]));
}

/** Sellers in the viewer's Bulk Product List, for the seller filter. */
async function bulkSellers({ viewer = null } = {}) {
  await ensureBulkSchema();
  const params = {};
  const where = bulkWhere({ viewer }, params);
  const rows = await db.query(
    DB,
    `SELECT i.pmid, MAX(i.seller_name) AS name, COUNT(*)::int AS n
     FROM (${BULK_ITEMS_SQL}) i ${where}
     GROUP BY i.pmid ORDER BY 2 ASC LIMIT 500`,
    params
  );
  return rows.map((r) => ({ pmid: Number(r.pmid), name: r.name || `Shop #${r.pmid}`, count: Number(r.n) }));
}

/** One Bulk Product List item, the same shape for admin and partner. */
function bulkItemOut(r) {
  const minQty = Number(r.min_qty || 0);
  const price = Number(r.price || 0);
  return {
    id: Number(r.id),
    sprid: r.sprid == null ? null : Number(r.sprid),
    productName: r.name,
    description: r.description || '',
    category: r.category || '',
    imageUrl: r.image_url || '',
    unitCode: r.unit || '',
    minQty,
    pricePerUnit: price,
    minOrderValue: round2(minQty * price),
    mrp: r.mrp == null ? null : Number(r.mrp),
    availableQty: r.available_qty == null ? null : Number(r.available_qty),
    deliveryAreaText: areaText(r),
    nearby: r.nearby === true, // delivers to a pincode near the viewer (same taluk), not to the viewer's own
    approvedAt: r.approved_at || null,
    sellerPmid: Number(r.pmid || 0),
    sellerName: r.seller_name || '',
    sellerLogo: r.seller_logo || '',
    sellerCity: r.seller_city || '',
    sellerState: r.seller_state || '',
    sellerMobile: r.seller_mobile || '',
    sellerAddress: r.seller_address || '',
  };
}

module.exports = {
  STATUSES, SPLIT_LEVELS, readSplit, splitOut, ensureBulkSchema, listingOut, hasActiveBulkPackage, activeUnits, readListing, insertListing,
  posId, text, bulkItems, bulkItemOut, bulkCategories, bulkAreaCounts, bulkSellers, readBulkFilters, BULK_SORTS,
};
