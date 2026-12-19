'use strict';
/**
 * Bulk Seller Requests: any seller, when adding a product (Add Product, section 3), can offer it for bulk buying with a
 * minimum order quantity (kg, pieces, litres, ...), a bulk price per one unit and the commission they offer Commerzaa.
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
 *                                                commissionValue }
 *   PUT    /api/partner/bulk/listings/:id      same body; goes back to 'pending' (an approved one leaves the list until re-approved)
 *   DELETE /api/partner/bulk/listings/:id      withdraw the listing (also an approved one)
 *   GET    /api/partner/bulk/catalogue         the Bulk Product List (same list as Admin → Bulk Products), no commission,
 *                                               ?search=&category=&sort=newest|price_asc|price_desc|min_qty_asc|
 *                                               min_value_asc|savings_desc|name_asc&id=&page=&limit=; also returns
 *                                               categories [{ name, count }]. Active Bulk Sellers package: all sellers' approved listings;
 *                                               otherwise the shop's own approved listings. Returns scope: all|own
 *
 * Admin (backoffice token)
 *   GET    /api/admin/bulk-listings?status=&search=&page=&limit=
 *   POST   /api/admin/bulk-listings/:id/approve   { note?, split: { state, zone, district, taluk, town, merchant } }
 *                                               split = percent of the commission per level; Commerzaa keeps the rest.
 *                                               Only recorded on the listing, nothing is paid out; sellers never see it
 *   POST   /api/admin/bulk-listings/:id/reject    { reason }
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const {
  STATUSES, ensureBulkSchema, listingOut, hasActiveBulkPackage, activeUnits, readListing, insertListing, posId, text,
  bulkItems, bulkItemOut, bulkCategories, readSplit, splitOut,
} = require('../lib/bulkListings');
const { memberRegnoForPartner } = require('../lib/memberAccount');

const { requireApprovedSubscription } = require('./partnerApi');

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
 * Bulk Product List scope: a shop with an active Bulk Sellers package sees every seller's approved bulk products;
 * any other seller sees its own bulk products once admin approves them.
 */
const bulkScope = asyncHandler(async (req, res, next) => {
  await ensureBulkSchema();
  const { ok } = await hasActiveBulkPackage(req);
  req.bulkScope = ok ? 'all' : 'own';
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
  res.status(201).json({ status: 'true', message: 'Bulk details sent to admin for approval', listing: listingOut(row) });
}));

router.put('/api/partner/bulk/listings/:id', ...partnerGuard, requireApprovedSubscription, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const id = posId(req.params.id);
  const current = id ? await db.queryOne(DB, 'SELECT status FROM dbo.commerza_bulk_listings WHERE id = @id AND pmid = @pmid', { id, pmid }) : null;
  if (!current) return notFound(res);
  const { error, values } = await readListing(req.body, pmid);
  if (error) return bad(res, error);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings
     SET sprid = @sprid, product_name = @productName, description = @description, category = @category, image_url = @imageUrl,
         unit_code = @unitCode, unit_label = @unitLabel, min_qty = @minQty, price_per_unit = @pricePerUnit,
         available_qty = @availableQty, commission_type = @commissionType, commission_value = @commissionValue,
         commission_per_unit = @commissionPerUnit, status = 'pending', reject_reason = '', admin_note = '',
         commission_split = '{}'::jsonb,
         reviewed_by = '', reviewed_at = NULL, updated_at = NOW()
     WHERE id = @id AND pmid = @pmid
     RETURNING *`,
    { id, pmid, ...values }
  );
  if (!row) return notFound(res);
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
  const [{ rows, total }, categories] = await Promise.all([
    bulkItems({ search, category, sort, limit, offset, pmid, id }),
    bulkCategories({ search, pmid }),
  ]);
  res.json({
    status: 'true',
    scope: req.bulkScope,
    listings: rows.map(bulkItemOut),
    categories,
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
                LEFT JOIN commerza_shop_details sd ON sd.pmid = l.pmid`;
  const [rows, total, counts] = await Promise.all([
    db.query(DB, `SELECT l.*, pm.companyname, pm.mobileno, pm.comemailid, sd.city, sd.state ${from} WHERE ${whereSql} ORDER BY l.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${from} WHERE ${whereSql}`, params),
    db.query(DB, 'SELECT status, COUNT(*)::int AS n FROM dbo.commerza_bulk_listings GROUP BY status'),
  ]);
  res.json({
    status: 'true',
    listings: rows.map((r) => ({
      ...listingOut(r),
      commissionSplit: splitOut(r),
      seller: { pmid: Number(r.pmid), name: r.companyname || '', mobile: r.mobileno || '', email: r.comemailid || '', city: r.city || '', state: r.state || '' },
    })),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
    pagination: buildPagination(page, limit, Number(total || 0)),
  });
}));

router.post('/api/admin/bulk-listings/:id/approve', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBulkSchema();
  const { error, split } = readSplit(req.body?.split);
  if (error) return bad(res, error);
  const row = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_bulk_listings
     SET status = 'approved', commission_split = @split::jsonb, reject_reason = '', admin_note = @note, reviewed_by = @by, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = @id AND status = 'pending' RETURNING *`,
    { id: posId(req.params.id), split: JSON.stringify(split), note: text(req.body?.note, 300), by: String(req.user.userName || 'admin').slice(0, 120) }
  );
  if (!row) return bad(res, 'Only a pending listing can be approved');
  res.json({ status: 'true', message: `${row.product_name} approved and listed for Bulk Sellers`, listing: listingOut(row) });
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
  res.json({ status: 'true', message: `${row.product_name} rejected`, listing: listingOut(row) });
}));

module.exports = router;
