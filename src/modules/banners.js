'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { portalMethodLimiter } = require('../lib/rateLimiters');
const { BANNER_RULES, ImageUploadError, checkBannerImage } = require('../lib/imageSpecs');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('admin'), adminAccess];

router.use('/api/admin/banners', portalMethodLimiter);
router.use('/api/admin/banner-types', portalMethodLimiter);

const BANNER_DIR = path.join(__dirname, '..', '..', 'uploads', 'banners');
fs.mkdirSync(BANNER_DIR, { recursive: true });

const bannerUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, BANNER_DIR),
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname) || '.jpg').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
      cb(null, `bnr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: BANNER_RULES.maxBytes },
  fileFilter: (_req, file, cb) => {
    if (['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)) return cb(null, true);
    cb(new ImageUploadError(`"${file.originalname}" is not allowed. Please upload a PNG, JPG or WEBP image.`));
  },
});

/** Remove this request's uploaded banner files (after a rejected save). */
function discardUploads(req) {
  for (const f of [req.files?.desktopImage?.[0], req.files?.mobileImage?.[0]]) {
    if (f?.path) fs.promises.unlink(f.path).catch(() => {});
  }
}

/**
 * Checks the uploaded laptop/mobile pictures against the banner type's recommended sizes and the quality rules.
 * Returns an error message, or '' when both are fine (rejected files are deleted).
 */
async function checkBannerUploads(req, bannerTypeId) {
  const desktopFile = req.files?.desktopImage?.[0];
  const mobileFile = req.files?.mobileImage?.[0];
  if (!desktopFile && !mobileFile) return '';
  const bt = bannerTypeId
    ? await db.queryOne(DB, 'SELECT recommended_desktop_size, recommended_mobile_size FROM dbo.commerza_banner_types WHERE id = @id LIMIT 1', { id: bannerTypeId })
    : null;
  try {
    if (desktopFile) await checkBannerImage(fs.readFileSync(desktopFile.path), bt?.recommended_desktop_size, 'Laptop / desktop image');
    if (mobileFile) await checkBannerImage(fs.readFileSync(mobileFile.path), bt?.recommended_mobile_size, 'Mobile image');
  } catch (e) {
    discardUploads(req);
    if (e instanceof ImageUploadError) return e.message;
    throw e;
  }
  return '';
}

let schemaReady = null;
function ensureBannerSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query(DB, `
        CREATE SCHEMA IF NOT EXISTS dbo;
        CREATE TABLE IF NOT EXISTS dbo.commerza_banner_types (
          id SERIAL PRIMARY KEY,
          code VARCHAR(60) UNIQUE NOT NULL,
          name VARCHAR(120) NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          recommended_desktop_size VARCHAR(60) NOT NULL DEFAULT '1440 x 450',
          recommended_mobile_size VARCHAR(60) NOT NULL DEFAULT '800 x 450',
          is_active BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS dbo.commerza_web_banners (
          id BIGSERIAL PRIMARY KEY,
          banner_type_id INTEGER REFERENCES dbo.commerza_banner_types(id) ON DELETE SET NULL,
          placement VARCHAR(60) NOT NULL DEFAULT 'hero',
          title VARCHAR(200) NOT NULL,
          subtitle TEXT NOT NULL DEFAULT '',
          badge_text VARCHAR(80) NOT NULL DEFAULT '',
          cta_text VARCHAR(80) NOT NULL DEFAULT 'Shop Now',
          desktop_image_url TEXT NOT NULL DEFAULT '',
          mobile_image_url TEXT NOT NULL DEFAULT '',
          target_type VARCHAR(40) NOT NULL DEFAULT 'category_group',
          target_id TEXT NOT NULL DEFAULT '',
          target_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
          target_label VARCHAR(200) NOT NULL DEFAULT '',
          custom_url TEXT NOT NULL DEFAULT '',
          filter_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
          sort_order INTEGER NOT NULL DEFAULT 0,
          has_expiry BOOLEAN NOT NULL DEFAULT false,
          starts_at TIMESTAMP,
          ends_at TIMESTAMP,
          is_active BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        ALTER TABLE dbo.commerza_web_banners ADD COLUMN IF NOT EXISTS filter_rules JSONB NOT NULL DEFAULT '{}'::jsonb;
      `);
      const count = Number(await db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_banner_types') || 0);
      if (count === 0) {
        await db.query(DB, `
          INSERT INTO dbo.commerza_banner_types (code, name, description, recommended_desktop_size, recommended_mobile_size, is_active)
          VALUES
            ('hero', 'Hero Slider', 'Main full-width top hero carousel on homepage', '1440 x 450', '800 x 450', true),
            ('promo', 'Promotional Strip', 'Secondary promotional cards below products', '720 x 320', '640 x 320', true),
            ('mid', 'Mid-Page Banner', 'Full-width mid-page campaign banner', '1440 x 360', '800 x 400', true),
            ('app_home', 'Mobile App Home', 'Mobile app home screen banner slot', '1200 x 480', '800 x 450', true)
          ON CONFLICT (code) DO NOTHING
        `);
      }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function computeExpiryState(row) {
  const now = Date.now();
  if (!row.is_active) return 'inactive';
  if (!row.has_expiry) return 'active';
  const startMs = row.starts_at ? new Date(row.starts_at).getTime() : null;
  const endMs = row.ends_at ? new Date(row.ends_at).getTime() : null;
  if (startMs && now < startMs) return 'scheduled';
  if (endMs && now > endMs) return 'expired';
  return 'active';
}

function parseFilterRules(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const p = JSON.parse(raw);
      if (p && typeof p === 'object') return p;
    } catch {
      return {};
    }
  }
  return {};
}

function buildTargetUrl(row) {
  const t = String(row.target_type || '').toLowerCase();
  const id = String(row.target_id || '').trim();
  const ids = parseTargetIds(row.target_ids);
  const label = String(row.target_label || '').trim();
  const rules = parseFilterRules(row.filter_rules);

  if (t === 'custom_url') return String(row.custom_url || '/categories').trim() || '/categories';
  if (t === 'product') {
    if (ids.length > 1) return `/category?productIds=${encodeURIComponent(ids.join(','))}${label ? `&bannerTitle=${encodeURIComponent(label)}` : ''}`;
    return id ? `/product/${encodeURIComponent(id)}` : '/category';
  }

  const qs = new URLSearchParams();
  if (rules.gmidName) qs.set('parent', String(rules.gmidName));
  else if (rules.gmid) qs.set('gmid', String(rules.gmid));
  if (rules.catName) qs.set('cat', String(rules.catName));
  else if (rules.catid) qs.set('catid', String(rules.catid));
  if (rules.subcatName) qs.set('sub', String(rules.subcatName));
  else if (rules.subcatid) qs.set('subcatid', String(rules.subcatid));
  if (rules.brandName) qs.set('brand', String(rules.brandName));
  if (rules.minPrice !== undefined && rules.minPrice !== null && rules.minPrice !== '') qs.set('minPrice', String(rules.minPrice));
  if (rules.maxPrice !== undefined && rules.maxPrice !== null && rules.maxPrice !== '') qs.set('maxPrice', String(rules.maxPrice));
  if (rules.discountMode === 'upto' && Number(rules.maxDiscount) > 0) qs.set('maxDiscount', String(rules.maxDiscount));
  else if (rules.discountMode === 'min' && Number(rules.minDiscount) > 0) qs.set('minDiscount', String(rules.minDiscount));
  else if (rules.discountMode === 'range') {
    if (Number(rules.minDiscount) > 0) qs.set('minDiscount', String(rules.minDiscount));
    if (Number(rules.maxDiscount) > 0) qs.set('maxDiscount', String(rules.maxDiscount));
  } else if (rules.discountMode === 'all' || t === 'offer_products') {
    qs.set('filter', 'offers');
  }

  if (t === 'category_group' && !qs.has('parent') && !qs.has('gmid')) {
    if (label) qs.set('parent', label);
    else if (id) qs.set('gmid', id);
  } else if (t === 'category' && !qs.has('cat') && !qs.has('catid')) {
    if (id) qs.set('catid', id);
    else if (label) qs.set('cat', label);
  } else if (t === 'brand' && !qs.has('brand')) {
    if (label) qs.set('brand', label);
  } else if (t === 'offer_products' && ids.length > 0) {
    qs.set('productIds', ids.join(','));
  }

  if (rules.displayText) qs.set('bannerTitle', String(rules.displayText));
  const query = qs.toString();
  return query ? `/category?${query}` : '/categories';
}

function parseTargetIds(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      return raw.split(',').map((x) => x.trim()).filter(Boolean);
    }
  }
  return [];
}

function formatBannerRow(r) {
  return {
    id: Number(r.id),
    bannerTypeId: r.banner_type_id ? Number(r.banner_type_id) : null,
    bannerTypeName: r.banner_type_name || r.placement || 'Hero Slider',
    placement: r.placement || 'hero',
    title: r.title,
    subtitle: r.subtitle || '',
    badgeText: r.badge_text || '',
    ctaText: r.cta_text || 'Shop Now',
    desktopImageUrl: r.desktop_image_url || '',
    mobileImageUrl: r.mobile_image_url || '',
    targetType: r.target_type || 'category_group',
    targetId: r.target_id || '',
    targetIds: Array.isArray(r.target_ids) ? r.target_ids : parseTargetIds(r.target_ids),
    targetLabel: r.target_label || '',
    customUrl: r.custom_url || '',
    filterRules: parseFilterRules(r.filter_rules),
    targetUrl: buildTargetUrl(r),
    sortOrder: Number(r.sort_order || 0),
    hasExpiry: Boolean(r.has_expiry),
    startsAt: r.starts_at || null,
    endsAt: r.ends_at || null,
    isActive: Boolean(r.is_active),
    effectiveStatus: computeExpiryState(r),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ---- Banner Types CRUD ----
router.get('/api/admin/banner-types', ...guard, asyncHandler(async (_req, res) => {
  await ensureBannerSchema();
  const types = await db.query(
    DB,
    `SELECT bt.*, (SELECT COUNT(*)::int FROM dbo.commerza_web_banners b WHERE b.banner_type_id = bt.id) AS banner_count
     FROM dbo.commerza_banner_types bt
     ORDER BY bt.id ASC`
  );
  res.json({ status: 'true', types });
}));

router.post('/api/admin/banner-types', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const name = String(req.body?.name || '').trim();
  const rawCode = String(req.body?.code || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const description = String(req.body?.description || '').trim();
  const desktopSize = String(req.body?.recommendedDesktopSize || '1440 x 450').trim();
  const mobileSize = String(req.body?.recommendedMobileSize || '800 x 450').trim();
  const isActive = req.body?.isActive !== false;

  if (!name || !rawCode) return res.status(400).json({ status: 'false', message: 'Banner type name is required' });
  const existing = await db.queryOne(DB, 'SELECT id FROM dbo.commerza_banner_types WHERE code = @code LIMIT 1', { code: rawCode });
  if (existing) return res.status(400).json({ status: 'false', message: `Banner type code "${rawCode}" already exists` });

  const type = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_banner_types (code, name, description, recommended_desktop_size, recommended_mobile_size, is_active)
     VALUES (@code, @name, @desc, @dSize, @mSize, @active)
     RETURNING *`,
    { code: rawCode, name, desc: description, dSize: desktopSize, mSize: mobileSize, active: isActive }
  );
  res.json({ status: 'true', message: 'Banner type created', type });
}));

router.put('/api/admin/banner-types/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  const desktopSize = String(req.body?.recommendedDesktopSize || '1440 x 450').trim();
  const mobileSize = String(req.body?.recommendedMobileSize || '800 x 450').trim();
  const isActive = req.body?.isActive !== false;
  if (!name) return res.status(400).json({ status: 'false', message: 'Banner type name is required' });

  const type = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_banner_types
     SET name = @name, description = @desc, recommended_desktop_size = @dSize, recommended_mobile_size = @mSize, is_active = @active
     WHERE id = @id
     RETURNING *`,
    { id, name, desc: description, dSize: desktopSize, mSize: mobileSize, active: isActive }
  );
  if (!type) return res.status(404).json({ status: 'false', message: 'Banner type not found' });
  res.json({ status: 'true', message: 'Banner type updated', type });
}));

router.patch('/api/admin/banner-types/:id/toggle', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const type = await db.queryOne(
    DB,
    'UPDATE dbo.commerza_banner_types SET is_active = NOT is_active WHERE id = @id RETURNING *',
    { id }
  );
  if (!type) return res.status(404).json({ status: 'false', message: 'Banner type not found' });
  res.json({ status: 'true', type });
}));

router.delete('/api/admin/banner-types/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const deleted = await db.exec(DB, 'DELETE FROM dbo.commerza_banner_types WHERE id = @id', { id });
  if (!deleted) return res.status(404).json({ status: 'false', message: 'Banner type not found' });
  res.json({ status: 'true', message: 'Banner type deleted' });
}));

// ---- Target Lookup for Binding (Products, Category Groups, Categories, Brands, Offer Products) ----
router.get('/api/admin/banners/targets', ...guard, asyncHandler(async (req, res) => {
  const type = String(req.query.type || '').trim().toLowerCase();
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;

  if (type === 'category_group') {
    const rows = await db.query(
      DB,
      `SELECT gmid AS id, groupname AS label, groupname AS raw_name
       FROM tbl_categorygroupmaster
       WHERE COALESCE(status, 1) = 1 AND (@q = '' OR groupname ILIKE @like)
       ORDER BY groupname ASC LIMIT 100`,
      { q, like }
    );
    return res.json({ status: 'true', items: rows });
  }

  if (type === 'category') {
    const gmid = parseInt(req.query.gmid || 0, 10) || 0;
    const rows = await db.query(
      DB,
      `SELECT pc.catid AS id,
              CASE WHEN gm.groupname IS NOT NULL THEN pc.catname || ' (' || gm.groupname || ')' ELSE pc.catname END AS label,
              pc.catname AS raw_name,
              pc.gmid
       FROM product_category pc
       LEFT JOIN tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
       WHERE COALESCE(pc.catactive, true) = true
         AND (@gmid = 0 OR pc.gmid = @gmid)
         AND (@q = '' OR pc.catname ILIKE @like OR gm.groupname ILIKE @like)
       ORDER BY pc.catname ASC LIMIT 150`,
      { gmid, q, like }
    );
    return res.json({ status: 'true', items: rows });
  }

  if (type === 'subcategory') {
    const catid = parseInt(req.query.catid || 0, 10) || 0;
    const rows = await db.query(
      DB,
      `SELECT sc.scatid AS id,
              sc.scatname AS label,
              sc.scatname AS raw_name,
              sc.catid
       FROM product_subcategory sc
       WHERE COALESCE(sc.scatactive, true) = true
         AND (@catid = 0 OR sc.catid = @catid)
         AND (@q = '' OR sc.scatname ILIKE @like)
       ORDER BY sc.scatname ASC LIMIT 150`,
      { catid, q, like }
    );
    return res.json({ status: 'true', items: rows });
  }

  if (type === 'brand') {
    const rows = await db.query(
      DB,
      `SELECT id, name AS label
       FROM dbo.commerza_brands
       WHERE COALESCE(is_active, true) = true AND (@q = '' OR name ILIKE @like)
       ORDER BY name ASC LIMIT 150`,
      { q, like }
    );
    return res.json({ status: 'true', items: rows });
  }

  if (type === 'product') {
    const rows = await db.query(
      DB,
      `SELECT sp.sprid AS id,
              mp.producttitle || COALESCE(' - ' || NULLIF(TRIM(COALESCE(sp.color, '') || ' ' || COALESCE(sp.size, '')), ''), '') AS label,
              sp.sellmrp AS price,
              COALESCE(br.name, '') AS brand
       FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid
       WHERE COALESCE(sp.isverified, 0) = 1
         AND (@q = '' OR mp.producttitle ILIKE @like OR sp.subprcode ILIKE @like OR mp.productcode ILIKE @like)
       ORDER BY sp.sprid DESC LIMIT 100`,
      { q, like }
    );
    return res.json({ status: 'true', items: rows });
  }

  if (type === 'offer_products') {
    const rows = await db.query(
      DB,
      `SELECT sp.sprid AS id,
              mp.producttitle || ' (' || COALESCE(ROUND(sp.discountpercentage)::text, '0') || '% OFF)' AS label,
              sp.sellmrp AS price,
              sp.sprid
       FROM ims_subproduct sp
       JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
       WHERE COALESCE(sp.isverified, 0) = 1
         AND (COALESCE(sp.discountpercentage, 0) > 0 OR COALESCE(sp.actualprice, 0) > COALESCE(sp.sellmrp, 0))
         AND (@q = '' OR mp.producttitle ILIKE @like OR sp.subprcode ILIKE @like)
       ORDER BY sp.discountpercentage DESC NULLS LAST, sp.sprid DESC LIMIT 100`,
      { q, like }
    ).catch(() => []);
    return res.json({ status: 'true', items: rows });
  }

  res.json({ status: 'true', items: [] });
}));

router.get('/api/admin/banners/preview-match', ...guard, asyncHandler(async (req, res) => {
  const gmid = parseInt(req.query.gmid || 0, 10) || 0;
  const catid = parseInt(req.query.catid || 0, 10) || 0;
  const subcatid = parseInt(req.query.subcatid || 0, 10) || 0;
  const brandid = parseInt(req.query.brandid || 0, 10) || 0;
  const discountMode = String(req.query.discountMode || '').trim().toLowerCase();
  const minDiscount = req.query.minDiscount !== undefined && req.query.minDiscount !== '' ? Number(req.query.minDiscount) : null;
  const maxDiscount = req.query.maxDiscount !== undefined && req.query.maxDiscount !== '' ? Number(req.query.maxDiscount) : null;
  const minPrice = req.query.minPrice !== undefined && req.query.minPrice !== '' ? Number(req.query.minPrice) : null;
  const maxPrice = req.query.maxPrice !== undefined && req.query.maxPrice !== '' ? Number(req.query.maxPrice) : null;
  const productIds = String(req.query.productIds || '')
    .split(',')
    .map((x) => parseInt(x.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);

  const conds = [
    'COALESCE(sp.isactive, true) = true',
    'COALESCE(sp.isverified, 0) = 1',
    'COALESCE(pm.active, true) = true',
    'COALESCE(pm.isverified, 0) = 1',
    require('../lib/storeType').productOnWebsiteSql(),
  ];
  const params = {};

  if (gmid > 0) { conds.push('pc.gmid = @gmid'); params.gmid = gmid; }
  if (catid > 0) { conds.push('mp.catid = @catid'); params.catid = catid; }
  if (subcatid > 0) { conds.push('mp.subcategoryid = @subcatid'); params.subcatid = subcatid; }
  if (brandid > 0) { conds.push('mp.brandid = @brandid'); params.brandid = brandid; }
  if (productIds.length > 0) { conds.push('sp.sprid = ANY(@productIds::bigint[])'); params.productIds = productIds; }

  if (discountMode === 'all') {
    conds.push('COALESCE(sp.discountpercentage, 0) > 0');
  } else if (discountMode === 'upto' && maxDiscount !== null && Number.isFinite(maxDiscount) && maxDiscount > 0) {
    conds.push('COALESCE(sp.discountpercentage, 0) > 0 AND COALESCE(sp.discountpercentage, 0) <= @maxDiscount');
    params.maxDiscount = maxDiscount;
  } else if (discountMode === 'min' && minDiscount !== null && Number.isFinite(minDiscount) && minDiscount > 0) {
    conds.push('COALESCE(sp.discountpercentage, 0) >= @minDiscount');
    params.minDiscount = minDiscount;
  } else if (discountMode === 'range') {
    if (minDiscount !== null && Number.isFinite(minDiscount)) { conds.push('COALESCE(sp.discountpercentage, 0) >= @minDiscount'); params.minDiscount = minDiscount; }
    if (maxDiscount !== null && Number.isFinite(maxDiscount) && maxDiscount > 0) { conds.push('COALESCE(sp.discountpercentage, 0) <= @maxDiscount'); params.maxDiscount = maxDiscount; }
  }

  if (minPrice !== null && Number.isFinite(minPrice)) {
    conds.push('COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) >= @minPrice');
    params.minPrice = minPrice;
  }
  if (maxPrice !== null && Number.isFinite(maxPrice) && maxPrice > 0) {
    conds.push('COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) <= @maxPrice');
    params.maxPrice = maxPrice;
  }

  const fromSql = `
    FROM ims_subproduct sp
    JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
    JOIN portal_master pm ON pm.pmid = mp.companyid
    LEFT JOIN product_category pc ON pc.catid = mp.catid
  `;
  const whereSql = conds.join(' AND ');
  const [count, samples] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int ${fromSql} WHERE ${whereSql}`, params),
    db.query(
      DB,
      `SELECT sp.sprid AS id, mp.producttitle AS title,
              COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) AS price,
              COALESCE(sp.discountpercentage, 0) AS discount
       ${fromSql}
       WHERE ${whereSql}
       ORDER BY sp.sprid DESC LIMIT 5`,
      params
    ),
  ]);
  res.json({ status: 'true', count: Number(count || 0), samples });
}));

// ---- Banners CRUD ----
router.get('/api/admin/banners', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const placement = String(req.query.placement || 'all').trim();
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim();

  let where = '1=1';
  if (placement && placement !== 'all') where += ' AND (b.placement = @placement OR b.banner_type_id::text = @placement)';
  if (search) where += ' AND (b.title ILIKE @q OR b.subtitle ILIKE @q OR b.target_label ILIKE @q)';

  const rows = await db.query(
    DB,
    `SELECT b.*, bt.name AS banner_type_name
     FROM dbo.commerza_web_banners b
     LEFT JOIN dbo.commerza_banner_types bt ON bt.id = b.banner_type_id
     WHERE ${where}
     ORDER BY b.sort_order ASC, b.id DESC`,
    { placement, q: `%${search}%` }
  );

  let banners = rows.map(formatBannerRow);
  if (statusFilter !== 'all') {
    banners = banners.filter((b) => b.effectiveStatus === statusFilter);
  }
  res.json({ status: 'true', banners });
}));

router.get('/api/admin/banners/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const row = await db.queryOne(
    DB,
    `SELECT b.*, bt.name AS banner_type_name
     FROM dbo.commerza_web_banners b
     LEFT JOIN dbo.commerza_banner_types bt ON bt.id = b.banner_type_id
     WHERE b.id = @id LIMIT 1`,
    { id }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Banner not found' });
  res.json({ status: 'true', banner: formatBannerRow(row) });
}));

const multerFields = bannerUpload.fields([
  { name: 'desktopImage', maxCount: 1 },
  { name: 'mobileImage', maxCount: 1 },
]);
/** multer errors (wrong type, too big) as a readable 400 instead of a 500. */
const uploadFields = (req, res, next) => multerFields(req, res, (err) => {
  if (!err) return next();
  if (err instanceof ImageUploadError) return res.status(400).json({ status: 'false', message: err.message });
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `Banner image is too large. The maximum is ${BANNER_RULES.maxBytes / 1024 / 1024} MB.`
      : err.message;
    return res.status(400).json({ status: 'false', message });
  }
  return next(err);
});

router.post('/api/admin/banners', ...guard, uploadFields, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const b = req.body || {};
  const title = String(b.title || '').trim();
  if (!title) {
    discardUploads(req);
    return res.status(400).json({ status: 'false', message: 'Banner title is required' });
  }

  const bannerTypeId = parseInt(b.bannerTypeId || 0, 10) || null;
  let placement = String(b.placement || 'hero').trim();
  if (bannerTypeId) {
    const bt = await db.queryOne(DB, 'SELECT code FROM dbo.commerza_banner_types WHERE id = @id LIMIT 1', { id: bannerTypeId });
    if (bt) placement = bt.code;
  }
  const imageProblem = await checkBannerUploads(req, bannerTypeId);
  if (imageProblem) return res.status(400).json({ status: 'false', message: imageProblem });

  const desktopFile = req.files?.desktopImage?.[0];
  const mobileFile = req.files?.mobileImage?.[0];
  const desktopImageUrl = desktopFile ? `/uploads/banners/${desktopFile.filename}` : String(b.desktopImageUrl || '').trim();
  const mobileImageUrl = mobileFile ? `/uploads/banners/${mobileFile.filename}` : String(b.mobileImageUrl || '').trim();

  if (!desktopImageUrl && !mobileImageUrl) {
    return res.status(400).json({ status: 'false', message: 'Upload at least one image (Desktop or Mobile)' });
  }

  const hasExpiry = String(b.hasExpiry || 'false') === 'true' || b.hasExpiry === true || b.hasExpiry === '1';
  const startsAt = hasExpiry && b.startsAt ? new Date(b.startsAt) : null;
  const endsAt = hasExpiry && b.endsAt ? new Date(b.endsAt) : null;
  if (hasExpiry && startsAt && endsAt && endsAt <= startsAt) {
    return res.status(400).json({ status: 'false', message: 'Expiry end date must be after start date' });
  }

  const targetIds = parseTargetIds(b.targetIds);
  const filterRules = parseFilterRules(b.filterRules);
  const created = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_web_banners
       (banner_type_id, placement, title, subtitle, badge_text, cta_text, desktop_image_url, mobile_image_url,
        target_type, target_id, target_ids, target_label, custom_url, filter_rules, sort_order, has_expiry, starts_at, ends_at, is_active)
     VALUES
       (@bannerTypeId, @placement, @title, @subtitle, @badgeText, @ctaText, @desktopImg, @mobileImg,
        @targetType, @targetId, @targetIds::jsonb, @targetLabel, @customUrl, @filterRules::jsonb, @sortOrder, @hasExpiry, @startsAt, @endsAt, @isActive)
     RETURNING *`,
    {
      bannerTypeId,
      placement,
      title,
      subtitle: String(b.subtitle || '').trim(),
      badgeText: String(b.badgeText || '').trim(),
      ctaText: String(b.ctaText || 'Shop Now').trim(),
      desktopImg: desktopImageUrl,
      mobileImg: mobileImageUrl,
      targetType: String(b.targetType || 'category_group').trim(),
      targetId: String(b.targetId || targetIds[0] || '').trim(),
      targetIds: JSON.stringify(targetIds),
      targetLabel: String(b.targetLabel || '').trim(),
      customUrl: String(b.customUrl || '').trim(),
      filterRules: JSON.stringify(filterRules),
      sortOrder: parseInt(b.sortOrder || 0, 10) || 0,
      hasExpiry,
      startsAt,
      endsAt,
      isActive: String(b.isActive ?? 'true') !== 'false',
    }
  );
  res.json({ status: 'true', message: 'Banner created', banner: formatBannerRow(created) });
}));

router.put('/api/admin/banners/:id', ...guard, uploadFields, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const existing = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_web_banners WHERE id = @id LIMIT 1', { id });
  if (!existing) {
    discardUploads(req);
    return res.status(404).json({ status: 'false', message: 'Banner not found' });
  }

  const b = req.body || {};
  const title = String(b.title || existing.title).trim();
  const bannerTypeId = b.bannerTypeId !== undefined ? (parseInt(b.bannerTypeId || 0, 10) || null) : existing.banner_type_id;
  let placement = String(b.placement || existing.placement || 'hero').trim();
  if (bannerTypeId) {
    const bt = await db.queryOne(DB, 'SELECT code FROM dbo.commerza_banner_types WHERE id = @id LIMIT 1', { id: bannerTypeId });
    if (bt) placement = bt.code;
  }
  const imageProblem = await checkBannerUploads(req, bannerTypeId);
  if (imageProblem) return res.status(400).json({ status: 'false', message: imageProblem });

  const desktopFile = req.files?.desktopImage?.[0];
  const mobileFile = req.files?.mobileImage?.[0];
  const desktopImageUrl = desktopFile
    ? `/uploads/banners/${desktopFile.filename}`
    : (b.desktopImageUrl !== undefined ? String(b.desktopImageUrl).trim() : existing.desktop_image_url);
  const mobileImageUrl = mobileFile
    ? `/uploads/banners/${mobileFile.filename}`
    : (b.mobileImageUrl !== undefined ? String(b.mobileImageUrl).trim() : existing.mobile_image_url);

  const hasExpiry = b.hasExpiry !== undefined
    ? (String(b.hasExpiry) === 'true' || b.hasExpiry === true || b.hasExpiry === '1')
    : existing.has_expiry;
  const startsAt = hasExpiry ? (b.startsAt ? new Date(b.startsAt) : existing.starts_at) : null;
  const endsAt = hasExpiry ? (b.endsAt ? new Date(b.endsAt) : existing.ends_at) : null;
  if (hasExpiry && startsAt && endsAt && endsAt <= startsAt) {
    return res.status(400).json({ status: 'false', message: 'Expiry end date must be after start date' });
  }

  const targetIds = b.targetIds !== undefined ? parseTargetIds(b.targetIds) : parseTargetIds(existing.target_ids);
  const filterRules = b.filterRules !== undefined ? parseFilterRules(b.filterRules) : parseFilterRules(existing.filter_rules);
  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_web_banners
     SET banner_type_id = @bannerTypeId,
         placement = @placement,
         title = @title,
         subtitle = @subtitle,
         badge_text = @badgeText,
         cta_text = @ctaText,
         desktop_image_url = @desktopImg,
         mobile_image_url = @mobileImg,
         target_type = @targetType,
         target_id = @targetId,
         target_ids = @targetIds::jsonb,
         target_label = @targetLabel,
         custom_url = @customUrl,
         filter_rules = @filterRules::jsonb,
         sort_order = @sortOrder,
         has_expiry = @hasExpiry,
         starts_at = @startsAt,
         ends_at = @endsAt,
         is_active = @isActive,
         updated_at = NOW()
     WHERE id = @id
     RETURNING *`,
    {
      id,
      bannerTypeId,
      placement,
      title,
      subtitle: b.subtitle !== undefined ? String(b.subtitle).trim() : existing.subtitle,
      badgeText: b.badgeText !== undefined ? String(b.badgeText).trim() : existing.badge_text,
      ctaText: b.ctaText !== undefined ? String(b.ctaText).trim() : existing.cta_text,
      desktopImg: desktopImageUrl,
      mobileImg: mobileImageUrl,
      targetType: b.targetType !== undefined ? String(b.targetType).trim() : existing.target_type,
      targetId: b.targetId !== undefined ? String(b.targetId || targetIds[0] || '').trim() : existing.target_id,
      targetIds: JSON.stringify(targetIds),
      targetLabel: b.targetLabel !== undefined ? String(b.targetLabel).trim() : existing.target_label,
      customUrl: b.customUrl !== undefined ? String(b.customUrl).trim() : existing.custom_url,
      filterRules: JSON.stringify(filterRules),
      sortOrder: b.sortOrder !== undefined ? (parseInt(b.sortOrder, 10) || 0) : existing.sort_order,
      hasExpiry,
      startsAt,
      endsAt,
      isActive: b.isActive !== undefined ? (String(b.isActive) !== 'false' && b.isActive !== false) : existing.is_active,
    }
  );
  res.json({ status: 'true', message: 'Banner updated', banner: formatBannerRow(updated) });
}));

router.patch('/api/admin/banners/:id/toggle', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const row = await db.queryOne(
    DB,
    'UPDATE dbo.commerza_web_banners SET is_active = NOT is_active, updated_at = NOW() WHERE id = @id RETURNING *',
    { id }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Banner not found' });
  res.json({ status: 'true', banner: formatBannerRow(row) });
}));

router.delete('/api/admin/banners/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const id = parseInt(req.params.id, 10);
  const deleted = await db.exec(DB, 'DELETE FROM dbo.commerza_web_banners WHERE id = @id', { id });
  if (!deleted) return res.status(404).json({ status: 'false', message: 'Banner not found' });
  res.json({ status: 'true', message: 'Banner deleted' });
}));

// ---- Public Storefront / App Endpoint (filters out inactive & expired banners) ----
router.get('/api/storefront/banners', asyncHandler(async (req, res) => {
  await ensureBannerSchema();
  const placement = String(req.query.placement || '').trim();
  const rows = await db.query(
    DB,
    `SELECT b.*, bt.name AS banner_type_name
     FROM dbo.commerza_web_banners b
     LEFT JOIN dbo.commerza_banner_types bt ON bt.id = b.banner_type_id
     WHERE b.is_active = true
       AND (bt.id IS NULL OR bt.is_active = true)
       AND (@placement = '' OR b.placement = @placement)
       AND (
         b.has_expiry = false
         OR (
           (b.starts_at IS NULL OR b.starts_at <= NOW())
           AND (b.ends_at IS NULL OR b.ends_at >= NOW())
         )
       )
     ORDER BY b.sort_order ASC, b.id DESC`,
    { placement }
  );
  res.json({ status: 'true', banners: rows.map(formatBannerRow) });
}));

module.exports = router;
