'use strict';
/**
 * Brand review (Admin → Raw Products → Brands, backoffice BrandsPage).
 *
 * Brands a seller's File Upload Product creates start inactive (is_active = false): they are hidden from the
 * storefront brand list and filters until admin approves them here. Products still carry their brand name meanwhile.
 * created_by_pmid is the shop whose upload created the brand (NULL for brands admin or seed data made).
 *
 *   GET  /api/admin/brands              ?status=inactive|active|all&search=&page=&limit=  -> brands, counts, pagination
 *   POST /api/admin/brands/:id/approve  show the brand on the storefront
 *   POST /api/admin/brands/:id/hide     hide it again
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { parsePagination, buildPagination } = require('../lib/pagination');

const router = express.Router();
const DB = 'shopping';
const adminGuard = [auth, requireType('admin'), adminAccess];

let ready = null;
function ensureBrandSchema() {
  if (!ready) {
    ready = ensureCommerzaSchema()
      .then(() => db.exec(DB, 'ALTER TABLE dbo.commerza_brands ADD COLUMN IF NOT EXISTS created_by_pmid BIGINT'))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

router.get('/api/admin/brands', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBrandSchema();
  const status = ['inactive', 'active', 'all'].includes(String(req.query.status)) ? String(req.query.status) : 'inactive';
  const search = String(req.query.search || '').trim().slice(0, 100);
  const { page, limit, offset } = parsePagination(req.query, 25, 100);

  const conds = ['TRUE'];
  const params = { limit, offset };
  if (status === 'inactive') conds.push('br.is_active = false');
  if (status === 'active') conds.push('br.is_active = true');
  if (search) {
    conds.push('(br.name ILIKE @search OR pm.companyname ILIKE @search)');
    params.search = `%${search}%`;
  }
  const where = conds.join(' AND ');
  const from = `FROM dbo.commerza_brands br
    LEFT JOIN dbo.product_category pc ON pc.catid = br.catid
    LEFT JOIN dbo.portal_master pm ON pm.pmid = br.created_by_pmid`;

  const [rows, total, counts] = await Promise.all([
    db.query(
      DB,
      `SELECT br.id, br.catid, br.name, br.slug, br.logo_url, br.is_active, br.created_at, br.created_by_pmid,
              COALESCE(pc.catname, 'All Categories') AS category_name, pm.companyname AS created_by_shop,
              (SELECT COUNT(*)::int FROM dbo.ims_masterproduct mp WHERE mp.brandid = br.id) AS product_count
       ${from} WHERE ${where}
       ORDER BY br.is_active ASC, br.created_at DESC, br.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
    db.scalar(DB, `SELECT COUNT(*)::int ${from} WHERE ${where}`, params),
    db.queryOne(
      DB,
      `SELECT COUNT(*) FILTER (WHERE is_active = false)::int AS inactive,
              COUNT(*) FILTER (WHERE is_active = true)::int AS active,
              COUNT(*)::int AS "all"
       FROM dbo.commerza_brands`
    ),
  ]);

  res.json({
    status: 'true',
    brands: rows.map((r) => ({
      id: Number(r.id),
      catid: Number(r.catid),
      name: r.name,
      slug: r.slug,
      logoUrl: r.logo_url,
      isActive: Boolean(r.is_active),
      categoryName: r.category_name,
      createdAt: r.created_at,
      createdByPmid: r.created_by_pmid == null ? null : Number(r.created_by_pmid),
      createdByShop: r.created_by_shop || '',
      productCount: Number(r.product_count || 0),
    })),
    counts: counts || { inactive: 0, active: 0, all: 0 },
    pagination: buildPagination(page, limit, total),
  });
}));

const setActive = (active) => asyncHandler(async (req, res) => {
  await ensureBrandSchema();
  const id = parseInt(req.params.id, 10) || 0;
  const row = await db.queryOne(
    DB,
    'UPDATE dbo.commerza_brands SET is_active = @active WHERE id = @id RETURNING id, name',
    { id, active }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Brand not found' });
  res.json({ status: 'true', message: active ? `${row.name} is now shown on the storefront` : `${row.name} is hidden from the storefront` });
});

router.post('/api/admin/brands/:id/approve', ...adminGuard, setActive(true));
router.post('/api/admin/brands/:id/hide', ...adminGuard, setActive(false));

module.exports = router;
module.exports.ensureBrandSchema = ensureBrandSchema;
