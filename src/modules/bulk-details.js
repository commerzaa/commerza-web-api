'use strict';
/**
 * Bulk Seller Requests: any seller, when adding a product (Add Product, section 3), can offer it for bulk buying with a
 * minimum order quantity (kg, pieces, litres, ...), a bulk price per one unit and the commission per unit, which only the seller can set.
 * Admin approves or rejects each request (Admin → Bulk Sellers → Bulk Seller Requests); approved ones show to logged-in
 * Bulk Sellers (approved Bulk Sellers package) in their Bulk Product List, WITHOUT the commission.
 *
 *   partner submits  ->  'pending'  ->  admin approves  ->  'approved'  (shown in Bulk Product List)
 *                                  \->  admin rejects   ->  'rejected'  (partner may edit and resubmit -> 'pending')
 *
 * Partner (partner token)
 *   GET    /api/partner/bulk/meta              units + the shop's own products to link a listing to
 *   GET    /api/partner/bulk/listings          own listings (with commission), ?status=
 *   POST   /api/partner/bulk/listings          { sprid?, productName, description?, category?, unitCode, minQty,
 *                                                pricePerUnit, availableQty?, commissionType: percent|amount,
 *                                                commissionValue (per unit; admin cannot change it), deliveryArea }; deliveryArea = { areaLevel: all|state|zone|
 *                                                district|taluk|pincode, areaState, areaZone, areaDistrict, areaTaluk,
 *                                                areaPincodes[] }, required (PUT: left out = keeps the saved area)
 *   PUT    /api/partner/bulk/listings/:id      same body; goes back to 'pending' (an approved one leaves the list until re-approved)
 *   DELETE /api/partner/bulk/listings/:id      withdraw the listing (also an approved one)
 *   GET    /api/partner/bulk/catalogue         the Bulk Product List (same list as Admin → Bulk Products), no commission,
 *                                               ?search=&category=&sort=newest|price_asc|price_desc|min_qty_asc|
 *                                               min_value_asc|savings_desc|name_asc&id=&page=&limit=
 *                                               &delivery=area|nearby|india|pincode|taluk|district|zone|state&seller=&minPrice=&maxPrice=&maxOrderValue=
 *                                               &inStock=1&discount=1; also returns sellers [{ pmid, name, count }] and
 *                                               categories [{ name, count }]. Active Bulk Sellers package: all sellers' approved listings
 *                                               that deliver to the shop's area (lib/bulkDeliveryArea.js);
 *                                               otherwise the shop's own approved listings (403 for a Bulk shop
 *                                               without an active package). Returns scope: all|own
 *
 * Admin (backoffice token)
 *   GET    /api/admin/bulk-listings?status=&search=&page=&limit=
 *   POST   /api/admin/bulk-listings/:id/approve    { split: { state, zone, ... }, commissionPerUnit (as shown to admin), note? }
 *   GET    /api/admin/bulk-listings/:id/marketers  { levels: { state: [{ pmid, name }], ... } } active Bulk Marketers in its delivery area
 *   PATCH  /api/admin/bulk-listings/:id/commission { split, commissionPerUnit }  change the split of an approved product (new orders only)
 *                                               split = percent of the commission per level; ZzOON keeps the rest.
 *                                               Only recorded on the listing, nothing is paid out; sellers never see it
 *   PATCH  /api/admin/bulk-listings/:id           { minQty, pricePerUnit, availableQty, commissionType, commissionValue }  admin edit, any status
 *   POST   /api/admin/bulk-listings/:id/reject    { reason }
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { featureOfType } = require('../lib/partnerMenus');
const { parsePagination, buildPagination } = require('../lib/pagination');
const {
  STATUSES, ensureBulkSchema, listingOut, hasActiveBulkPackage, activeUnits, readListing, insertListing, posId, text,
  bulkItems, bulkItemOut, bulkCategories, bulkAreaCounts, bulkSellers, readBulkFilters, readSplit,
} = require('../lib/bulkListings');
const { shopLogoSql } = require('../lib/shopLogo');
const { memberRegnoForPartner } = require('../lib/memberAccount');
const { bulkViewer, viewerAreaText, deliveryAreaOut, deliveryAreasOut } = require('../lib/bulkDeliveryArea');

const { requireApprovedSubscription } = require('./partnerApi');

const { marketersFor } = require('../lib/bulkCommission');
const productNotifications = require('../lib/productNotifications');
const { announceOffers } = require('../lib/offerNotifications');

const router = express.Router();
const DB = 'shopping';
const partnerGuard = [auth, requireType('merchant'), partnerMenuAccess];
const adminGuard = [auth, requireType('admin'), adminAccess];

const bad = (res, message) => res.status(400).json({ status: 'false', message });
const notFound = (res, message = 'Bulk listing not found') => res.status(404).json({ status: 'false', message });

/**
 * Any seller whose package allows products may send bulk requests (requireApprovedSubscription on POST / PUT); the member
 * regno is kept on the listing.
 */
const withSchema = asyncHandler(async (req, res, next) => {
  await ensureBulkSchema();
  req.bulkRegno = await memberRegnoForPartner(Number(req.user.pmid), Number(req.user.memberRegno || 0));
  return next();
});

/**
 * Bulk Product List scope: a shop with an active Bulk Sellers package sees every seller's approved bulk products that
 * deliver to its area (req.bulkViewer);
 * any other seller sees its own bulk products once admin approves them. A shop registered as a Bulk type gets nothing
 * until that package is active (not bought, pending, rejected or expired = locked).
 */
const bulkScope = asyncHandler(async (req, res, next) => {
  await ensureBulkSchema();
  const { ok, requestIds } = await hasActiveBulkPackage(req);
  if (!ok) {
    const type = await db.queryOne(
      DB,
      `SELECT COALESCE(t.name, b.business_type) AS name, COALESCE(t.area, 'partner') AS area
       FROM dbo.commerza_partner_business_type b
       LEFT JOIN dbo.commerza_package_types t
         ON t.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(t.name) = lower(b.business_type))
       WHERE b.pmid = @pmid`,
      { pmid: Number(req.user.pmid) }
    );
    if (type && featureOfType(type) === 'bulk') {
      return res.status(403).json({
        status: 'false',
        code: 'SUBSCRIPTION_REQUIRED',
        message: `The Bulk Product List opens when your ${type.name} package is active.`,
      });
    }
  }
  req.bulkScope = ok ? 'all' : 'own';
  req.bulkViewer = ok ? await bulkViewer(Number(req.user.pmid), requestIds) : null;
  return next();
});

// ----------------------------------------------------------------------------- Partner

router.get('/api/partner/bulk/meta', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const unitsOnly = String(req.query.unitsOnly || '') === '1'; // Add Product page only needs the units
  const [units, products] = await Promise.all([
    activeUnits(),
    unitsOnly ? [] : db.query(
      DB,
      `SELECT sp.sprid, mp.producttitle, sp.unit, sp.color, sp.size, sp.sellmrp, sp.productimages, pc.catname
       FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN product_category pc ON pc.catid = mp.catid
       WHERE mp.companyid = @pmid AND COALESCE(sp.isverified, 0) <> 3
       ORDER BY mp.producttitle, sp.sprid
       LIMIT 500`,
      { pmid }
    ),
  ]);
  res.json({
    status: 'true',
    units: units.map((u) => ({ code: u.code, name: u.name, symbol: u.symbol || u.code, group: u.unit_group || '' })),
    products: products.map((p) => ({
      sprid: Number(p.sprid),
      name: [p.producttitle, p.color, p.size].filter(Boolean).join(' · '),
      unit: p.unit || '',
      mrp: Number(p.sellmrp || 0),
      category: p.catname || '',
      imageUrl: String(p.productimages || '').split('^').filter(Boolean)[0] || '',
    })),
  });
}));

router.get('/api/partner/bulk/listings', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const status = String(req.query.status || '').toLowerCase();
  const params = { pmid: Number(req.user.pmid) };
  let where = 'pmid = @pmid';
  if (STATUSES.includes(status)) { where += ' AND status = @status'; params.status = status; }
  const [rows, counts] = await Promise.all([
    db.query(DB, `SELECT * FROM dbo.commerza_bulk_listings WHERE ${where} ORDER BY id DESC LIMIT 500`, params),
    db.query(DB, 'SELECT status, COUNT(*)::int AS n FROM dbo.commerza_bulk_listings WHERE pmid = @pmid GROUP BY status', params),
  ]);
  res.json({ status: 'true', listings: rows.map(listingOut), counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) });
}));

router.post('/api/partner/bulk/listings', ...partnerGuard, requireApprovedSubscription, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const { error, values } = await readListing(req.body, pmid);
  if (error) return bad(res, error);
  const row = await insertListing(values, { pmid, regno: req.bulkRegno });
  productNotifications.bulkRequested({ id: Number(row.id) });
  res.status(201).json({ status: 'true', message: 'Bulk details sent to admin for approval', listing: listingOut(row) });
}));

router.put('/api/partner/bulk/listings/:id', ...partnerGuard, requireApprovedSubscription, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const id = posId(req.params.id);
  const current = id ? await db.queryOne(DB, 'SELECT * FROM dbo.commerza_bulk_listings WHERE id = @id AND pmid = @pmid', { id, pmid }) : null;
  if (!current) return notFound(res);
  const { error, values } = await readListing({ ...req.body, deliveryArea: req.body?.deliveryArea ?? deliveryAreaOut(current), deliveryAreas: req.body?.deliveryAreas ?? (req.body?.deliveryArea ? undefined : deliveryAreasOut(current)) }, pmid);
  if (error) return bad(res, error);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings
     SET sprid = @sprid, product_name = @productName, description = @description, category = @category, image_url = @imageUrl,
         unit_code = @unitCode, unit_label = @unitLabel, min_qty = @minQty, price_per_unit = @pricePerUnit,
         available_qty = @availableQty, commission_type = @commissionType, commission_value = @commissionValue,
         commission_per_unit = @commissionPerUnit, area_level = @areaLevel, area_state = @areaState, area_zone = @areaZone,
         area_district = @areaDistrict, area_taluk = @areaTaluk, area_pincodes = @areaPincodes, area_extra = @areaExtra::jsonb, status = 'pending', reject_reason = '', admin_note = '',
         commission_split = '{}'::jsonb,
         reviewed_by = '', reviewed_at = NULL, updated_at = NOW()
     WHERE id = @id AND pmid = @pmid
     RETURNING *`,
    { id, pmid, ...values }
  );
  if (!row) return notFound(res);
  // Still waiting from before: admin was told already.
  if (current.status !== 'pending') productNotifications.bulkRequested({ id });
  res.json({ status: 'true', message: 'Bulk details updated and sent to admin for approval', listing: listingOut(row) });
}));

router.delete('/api/partner/bulk/listings/:id', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const row = await db.queryOne(
    DB,
    `DELETE FROM dbo.commerza_bulk_listings WHERE id = @id AND pmid = @pmid RETURNING id`,
    { id: posId(req.params.id), pmid: Number(req.user.pmid) }
  );
  if (!row) return notFound(res);
  res.json({ status: 'true', message: 'Bulk listing withdrawn' });
}));

router.get('/api/partner/bulk/catalogue', ...partnerGuard, bulkScope, asyncHandler(async (req, res) => {
  // Same list as Admin → Bulk Sellers → Bulk Products (own products only without a Bulk Sellers package).
  const { page, limit, offset } = parsePagination(req.query, 24, 100);
  const pmid = req.bulkScope === 'own' ? Number(req.user.pmid) : 0;
  const search = text(req.query.search, 100);
  const category = text(req.query.category, 120);
  const sort = String(req.query.sort || 'newest');
  const id = Math.max(0, Math.trunc(Number(req.query.id) || 0)); // one product, e.g. "Take order" past the first page
  const filters = readBulkFilters(req.query);
  const [{ rows, total }, categories, sellers, areaCounts] = await Promise.all([
    bulkItems({ search, category, sort, limit, offset, pmid, id, viewer: req.bulkViewer, filters }),
    bulkCategories({ search, pmid, viewer: req.bulkViewer, filters }),
    req.bulkViewer ? bulkSellers({ viewer: req.bulkViewer }) : [],
    bulkAreaCounts({ search, pmid, category, viewer: req.bulkViewer, filters }),
  ]);
  // Names for the delivery tabs ("All Kerala", "Malappuram district"), from the viewer's first area.
  const first = req.bulkViewer?.areas?.[0] || {};
  const viewerPlace = { state: first.area_state || '', zone: first.area_zone || '', district: first.area_district || '', taluk: first.area_taluk || first.taluks?.[0] || '' };
  res.json({
    status: 'true',
    scope: req.bulkScope,
    viewerArea: req.bulkViewer ? viewerAreaText(req.bulkViewer) : '', // the shop's area; other areas' products are left out
    viewerPlace,
    areaCounts, // { india, state, zone, district, taluk, pincode, nearby }: products per delivery level
    listings: rows.map(bulkItemOut),
    categories,
    sellers,
    pagination: buildPagination(page, limit, total),
  });
}));

// ----------------------------------------------------------------------------- Admin

router.get('/api/admin/bulk-listings', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const status = String(req.query.status || '').toLowerCase();
  const search = text(req.query.search, 100);
  const where = ['1 = 1'];
  const params = { limit, offset };
  if (STATUSES.includes(status)) { where.push('l.status = @status'); params.status = status; }
  if (search) {
    where.push('(l.product_name ILIKE @like OR l.category ILIKE @like OR pm.companyname ILIKE @like OR pm.mobileno ILIKE @like OR sd.city ILIKE @like)');
    params.like = `%${search}%`;
  }
  const whereSql = where.join(' AND ');
  const from = `FROM dbo.commerza_bulk_listings l
                LEFT JOIN portal_master pm ON pm.pmid = l.pmid
                LEFT JOIN commerza_shop_details sd ON sd.pmid = l.pmid
                LEFT JOIN ims_subproduct sp ON sp.sprid = l.sprid
                LEFT JOIN ims_masterproduct mp ON mp.mprid = sp.mprid`;
  const select = `SELECT l.*, pm.companyname, ${shopLogoSql('l.pmid')} AS shop_logo, pm.mobileno, pm.comemailid, sd.city, sd.state, sp.sellmrp AS mrp,
                         sp.mprid, sp.color, sp.size, mp.producttitle ${from}`;
  // groupBy=product: page and count products (one per linked master product, or the listing itself when it has no
  // product); each comes with all its matching listings, one per variant.
  const byProduct = String(req.query.groupBy || '') === 'product';
  const groupKey = `CASE WHEN sp.mprid IS NOT NULL THEN 'p' || sp.mprid::text ELSE 'l' || l.id::text END`;
  let rows; let total;
  if (byProduct) {
    const [keys, n] = await Promise.all([
      db.query(DB, `SELECT ${groupKey} AS k, MAX(l.updated_at) AS last, MAX(l.id) AS lastid ${from} WHERE ${whereSql} GROUP BY 1 ORDER BY last DESC NULLS LAST, lastid DESC LIMIT @limit OFFSET @offset`, params),
      db.scalar(DB, `SELECT COUNT(DISTINCT ${groupKey})::int ${from} WHERE ${whereSql}`, params),
    ]);
    total = n;
    rows = keys.length
      ? await db.query(DB, `${select} WHERE ${whereSql} AND ${groupKey} = ANY(@keys::text[]) ORDER BY l.updated_at DESC NULLS LAST, l.id DESC LIMIT 5000`, { ...params, keys: keys.map((k) => k.k) })
      : [];
  } else {
    [rows, total] = await Promise.all([
      db.query(DB, `${select} WHERE ${whereSql} ORDER BY l.updated_at DESC NULLS LAST, l.id DESC LIMIT @limit OFFSET @offset`, params),
      db.scalar(DB, `SELECT COUNT(*)::int ${from} WHERE ${whereSql}`, params),
    ]);
  }
  const counts = await db.query(DB, 'SELECT status, COUNT(*)::int AS n FROM dbo.commerza_bulk_listings GROUP BY status');
  res.json({
    status: 'true',
    groupedBy: byProduct ? 'product' : '',
    listings: rows.map((r) => ({
      ...listingOut(r),
      mprid: r.mprid == null ? null : Number(r.mprid),
      color: r.color || '',
      size: r.size || '',
      productTitle: r.producttitle || '',
      mrp: r.mrp == null ? null : Number(r.mrp), // of the linked product
      seller: { pmid: Number(r.pmid), name: r.companyname || '', logo: r.shop_logo || '', mobile: r.mobileno || '', email: r.comemailid || '', city: r.city || '', state: r.state || '' },
    })),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
    pagination: buildPagination(page, limit, Number(total || 0)),
  });
}));

router.get('/api/admin/bulk-listings/:id/marketers', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const levels = await marketersFor(posId(req.params.id));
  if (!levels) return bad(res, 'Bulk listing not found');
  res.json({ status: 'true', levels });
}));

/**
 * Reads { split, commissionPerUnit } for a listing. The commission itself is the seller's: admin only divides it, and
 * commissionPerUnit is what admin saw, so a change by the seller meanwhile is not approved unseen. Returns { error } or { params }.
 */
function readAdminSplit(req) {
  if (req.body?.commission !== undefined) return { error: 'Only the seller can set the commission of a product. Reload the page.' };
  const { error, split } = readSplit(req.body?.split);
  if (error) return { error };
  const seen = Number(req.body.commissionPerUnit ?? NaN);
  if (!Number.isFinite(seen)) return { error: 'Reload the page and try again' };
  return { params: { id: posId(req.params.id), seen, split: JSON.stringify(split) } };
}

router.post('/api/admin/bulk-listings/:id/approve', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const { error, params } = readAdminSplit(req);
  if (error) return bad(res, error);
  if (!Object.entries(JSON.parse(params.split)).some(([level, v]) => level !== 'commerzaa' && Number(v) > 0)) {
    return bad(res, 'Enter the commission split: give at least one level a share before approving.');
  }
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings
     SET status = 'approved', commission_split = @split::jsonb, updated_at = NOW(), reject_reason = '', admin_note = @note, reviewed_by = @by, reviewed_at = NOW()
     WHERE id = @id AND status = 'pending' AND commission_per_unit = @seen RETURNING *`,
    { ...params, note: text(req.body?.note, 300), by: String(req.user.userName || 'admin').slice(0, 120) }
  );
  if (!row) return bad(res, 'This listing is not pending any more, or the seller changed it. Reload the page.');
  await touchProduct(row.sprid);
  productNotifications.bulkReviewed({ id: Number(row.id), status: 'approved' });
  await announceOffers([row.sprid]); // customers: "Best choice", when the website sells it at this price
  res.json({ status: 'true', message: `${row.product_name} approved and listed for Bulk Sellers`, listing: listingOut(row) });
}));

/** A new bulk price is an update of the product: product lists show the latest updated first. */
function touchProduct(sprid) {
  return sprid ? db.exec(DB, 'UPDATE ims_subproduct SET modifydate = NOW() WHERE sprid = @sprid AND COALESCE(isverified, 0) = 1', { sprid }) : null;
}

/** Changes the split of an approved product. Orders already taken keep the split they were taken with. */
router.patch('/api/admin/bulk-listings/:id/commission', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const { error, params } = readAdminSplit(req);
  if (error) return bad(res, error);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings SET commission_split = @split::jsonb, updated_at = NOW()
     WHERE id = @id AND status = 'approved' AND commission_per_unit = @seen RETURNING *`,
    params
  );
  if (!row) return bad(res, 'This product is not in the Bulk Product List any more, or the seller changed it. Reload the page.');
  res.json({ status: 'true', message: `Commission split of ${row.product_name} saved`, listing: listingOut(row) });
}));

/**
 * Admin edits the numbers of a listing of any status: min. quantity, bulk price, available quantity and commission.
 * The status stays as it is (an approved listing stays listed). The commission split is a percent of the commission,
 * so it keeps working; orders already taken keep the values they were taken with.
 */
router.patch('/api/admin/bulk-listings/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const id = posId(req.params.id);
  const current = id ? await db.queryOne(DB, 'SELECT * FROM dbo.commerza_bulk_listings WHERE id = @id', { id }) : null;
  if (!current) return notFound(res);
  const b = req.body || {};
  const r2 = (n) => Math.round(Number(n) * 100) / 100;
  const minQty = b.minQty === undefined ? Number(current.min_qty) : Number(b.minQty);
  const pricePerUnit = b.pricePerUnit === undefined ? Number(current.price_per_unit) : Number(b.pricePerUnit);
  const availableQty = b.availableQty === undefined ? (current.available_qty == null ? null : Number(current.available_qty))
    : (b.availableQty === '' || b.availableQty === null ? null : Number(b.availableQty));
  const commissionType = String(b.commissionType ?? current.commission_type).toLowerCase();
  const commissionValue = b.commissionValue === undefined ? Number(current.commission_value) : Number(b.commissionValue);

  if (!Number.isFinite(minQty) || minQty <= 0 || minQty > 1e9) return bad(res, 'Minimum quantity must be more than 0');
  if (!Number.isFinite(pricePerUnit) || pricePerUnit <= 0 || pricePerUnit > 99999999) return bad(res, 'Bulk price per unit must be more than 0');
  if (availableQty !== null && (!Number.isFinite(availableQty) || availableQty < 0 || availableQty > 1e9)) return bad(res, 'Available quantity is not valid');
  if (availableQty !== null && availableQty > 0 && availableQty < minQty) return bad(res, 'Available quantity cannot be less than the minimum quantity');
  if (!['percent', 'amount'].includes(commissionType)) return bad(res, 'Choose the commission type: percent or amount');
  if (!Number.isFinite(commissionValue) || commissionValue < 0) return bad(res, 'Enter the commission (0 or more)');
  if (commissionType === 'percent' && commissionValue > 100) return bad(res, 'Commission percent cannot be more than 100');
  const perUnit = r2(commissionType === 'percent' ? (pricePerUnit * commissionValue) / 100 : commissionValue);
  if (perUnit >= pricePerUnit) return bad(res, 'Commission per unit must be less than the bulk price per unit');

  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings
     SET min_qty = @minQty, price_per_unit = @price, available_qty = @availableQty,
         commission_type = @commissionType, commission_value = @commissionValue, commission_per_unit = @perUnit,
         admin_note = CASE WHEN status = 'approved' THEN @note ELSE admin_note END, updated_at = NOW()
     WHERE id = @id RETURNING *`,
    {
      id, minQty, price: r2(pricePerUnit), availableQty, commissionType, commissionValue: r2(commissionValue), perUnit,
      note: `Edited by ${String(req.user.userName || 'admin').slice(0, 80)}`,
    }
  );
  if (row && row.status === 'approved' && Number(row.price_per_unit) !== Number(current.price_per_unit)) await touchProduct(row.sprid);
  res.json({ status: 'true', message: `${row.product_name} updated`, listing: listingOut(row) });
}));

router.post('/api/admin/bulk-listings/:id/reject', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const reason = text(req.body?.reason, 300);
  if (reason.length < 3) return bad(res, 'Enter the reason for rejecting');
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings
     SET status = 'rejected', reject_reason = @reason, reviewed_by = @by, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = @id AND status IN ('pending', 'approved') RETURNING *`,
    { id: posId(req.params.id), reason, by: String(req.user.userName || 'admin').slice(0, 120) }
  );
  if (!row) return bad(res, 'Bulk listing not found or already rejected');
  productNotifications.bulkReviewed({ id: Number(row.id), status: 'rejected' });
  res.json({ status: 'true', message: `${row.product_name} rejected`, listing: listingOut(row) });
}));

module.exports = router;
