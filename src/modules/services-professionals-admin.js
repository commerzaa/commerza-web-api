'use strict';
/**
 * Admin endpoints for "Service & Professionals":
 *   1. Service Categories CRUD (soft delete only: sets status = 0 / 1, separate icon_url & image_url)
 *   2. Professional Categories CRUD (soft delete only: sets status = 0 / 1, separate icon_url & image_url)
 *   3. Media upload for category icon & image (/api/admin/service-professional-media/upload)
 *   4. Professional Package Persons list & separate single-view details
 *   5. Services Booked Users list, separate single-view details, status updates & provider assignment
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { portalMethodLimiter } = require('../lib/rateLimiters');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { ensureServiceProfessionalSchema } = require('../lib/serviceProfessionalSchema');
const { ensureBusinessPackageSchema } = require('../lib/businessPackages');
const { ImageUploadError, checkImageQuality } = require('../lib/imageSpecs');

const { announceProvider, ensureOfferNotificationSchema } = require('../lib/offerNotifications');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('admin'), adminAccess];

router.use('/api/admin/service-categories', portalMethodLimiter);
router.use('/api/admin/professional-categories', portalMethodLimiter);
router.use('/api/admin/service-professional-media', portalMethodLimiter);
router.use('/api/admin/professional-persons', portalMethodLimiter);
router.use('/api/admin/bookings', portalMethodLimiter);

const BOOKING_STATUSES = ['requested', 'confirmed', 'in_progress', 'completed', 'cancelled'];
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MIN_ICON_PX = 64;
const MIN_IMAGE_PX = 300;

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 130);
}

function parseStatusBit(raw, fallback = 1) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === 1 || raw === '1' || raw === true || String(raw).toLowerCase() === 'active') return 1;
  if (raw === 0 || raw === '0' || raw === false || String(raw).toLowerCase() === 'inactive') return 0;
  return null;
}

function normalizeUrlField(val) {
  return String(val == null ? '' : val).trim().slice(0, 1000);
}

// ---------------------------------------------------------------------------
// 1. Shared Media Upload (separate Icon / Image uploads for Service & Professional categories)
// ---------------------------------------------------------------------------
router.post('/api/admin/service-professional-media/upload', ...guard, asyncHandler(async (req, res) => {
  const { dataUrl, fileName, scope, kind } = req.body || {};
  const match = /^data:image\/(png|jpe?g|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
  if (!match) {
    return res.status(400).json({
      status: 'false',
      message: 'Please select a valid image or icon file (PNG, JPG, WEBP, SVG, GIF, ICO).',
    });
  }
  const rawMime = match[1].toLowerCase();
  const ext = rawMime === 'jpeg'
    ? 'jpg'
    : rawMime.includes('svg')
      ? 'svg'
      : rawMime.includes('icon')
        ? 'ico'
        : rawMime.replace(/[^a-z0-9]/g, '') || 'png';

  const buf = Buffer.from(match[2], 'base64');
  if (!buf.length || buf.length > MAX_MEDIA_BYTES) {
    return res.status(400).json({ status: 'false', message: 'File size must be between 1 byte and 5 MB.' });
  }

  // Pictures (not SVG / ICO): readable, big enough, not blank, and (images only) not blurry.
  if (['png', 'jpg', 'webp', 'gif'].includes(ext)) {
    const isIcon = kind === 'icon';
    const label = isIcon ? 'Icon' : 'Image';
    const min = isIcon ? MIN_ICON_PX : MIN_IMAGE_PX;
    let meta;
    try {
      meta = await require('sharp')(buf).metadata();
    } catch {
      return res.status(400).json({ status: 'false', message: 'This file is not a valid image or is damaged.' });
    }
    const rotated = Number(meta.orientation || 1) >= 5;
    const w = (rotated ? meta.height : meta.width) || 0;
    const h = (rotated ? meta.width : meta.pageHeight || meta.height) || 0;
    if (w < min || h < min) {
      return res.status(400).json({
        status: 'false',
        message: `${label} is too small (${w}×${h} px). It must be at least ${min}×${min} px; recommended ${isIcon ? '256×256' : '800×800'} px.`,
      });
    }
    try {
      await checkImageQuality(buf, { label, checkBlur: !isIcon });
    } catch (e) {
      if (e instanceof ImageUploadError) return res.status(400).json({ status: 'false', message: e.message });
      throw e;
    }
  }

  const safeScope = scope === 'professionals' ? 'professionals' : 'services';
  const safeKind = kind === 'icon' ? 'icon' : 'img';
  const dir = path.join(config.uploadDir, 'services-professionals', safeScope);
  fs.mkdirSync(dir, { recursive: true });
  const safeName = `${safeKind}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(dir, safeName), buf);

  res.json({
    status: 'true',
    url: `/uploads/services-professionals/${safeScope}/${safeName}`,
    fileName: String(fileName || safeName),
  });
}));

// ---------------------------------------------------------------------------
// 2. Shared Category CRUD Factory (Service Categories & Professional Categories)
//    Soft delete only: DELETE sets status = 0 (never removes row from DB).
// ---------------------------------------------------------------------------
function mountCategoryCrud({ basePath, tableName, label, usageSql }) {
  router.get(basePath, ...guard, asyncHandler(async (req, res) => {
    await ensureServiceProfessionalSchema();
    const statusParam = String(req.query.status ?? 'all').trim().toLowerCase();
    const search = String(req.query.search || '').trim().slice(0, 120);

    const conds = ['1=1'];
    const params = {};
    if (statusParam === '1' || statusParam === 'active') {
      conds.push('c.status = 1');
    } else if (statusParam === '0' || statusParam === 'inactive' || statusParam === 'deleted') {
      conds.push('c.status = 0');
    }
    if (search) {
      conds.push('(c.name ILIKE @like OR c.description ILIKE @like OR c.slug ILIKE @like)');
      params.like = `%${search}%`;
    }

    const [rows, counts] = await Promise.all([
      db.query(
        DB,
        `SELECT c.id, c.name, c.slug, c.description, c.icon_url, c.image_url, c.sort_order,
                c.status::int AS status, c.created_at, c.updated_at,
                ${usageSql} AS usage_count
         FROM ${tableName} c
         WHERE ${conds.join(' AND ')}
         ORDER BY c.status DESC, c.sort_order ASC, c.id ASC`,
        params
      ),
      db.queryOne(
        DB,
        `SELECT COUNT(*)::int AS all,
                COUNT(*) FILTER (WHERE status = 1)::int AS active,
                COUNT(*) FILTER (WHERE status = 0)::int AS inactive
         FROM ${tableName}`
      ),
    ]);

    res.json({
      status: 'true',
      categories: rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        slug: r.slug || '',
        description: r.description || '',
        icon_url: r.icon_url || '',
        image_url: r.image_url || '',
        sort_order: Number(r.sort_order || 0),
        status: Number(r.status),
        usage_count: Number(r.usage_count || 0),
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
      counts: counts || { all: 0, active: 0, inactive: 0 },
    });
  }));

  router.get(`${basePath}/:id`, ...guard, asyncHandler(async (req, res) => {
    await ensureServiceProfessionalSchema();
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'false', message: `Invalid ${label} id` });
    }
    const row = await db.queryOne(
      DB,
      `SELECT c.id, c.name, c.slug, c.description, c.icon_url, c.image_url, c.sort_order,
              c.status::int AS status, c.created_at, c.updated_at,
              ${usageSql} AS usage_count
       FROM ${tableName} c
       WHERE c.id = @id`,
      { id }
    );
    if (!row) return res.status(404).json({ status: 'false', message: `${label} not found` });
    res.json({ status: 'true', category: row });
  }));

  router.post(basePath, ...guard, asyncHandler(async (req, res) => {
    await ensureServiceProfessionalSchema();
    const b = req.body || {};
    const name = String(b.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 120) {
      return res.status(400).json({ status: 'false', message: `${label} name must be between 2 and 120 characters` });
    }
    const status = parseStatusBit(b.status, 1);
    if (status === null) {
      return res.status(400).json({ status: 'false', message: 'Status must be 1 (active) or 0 (inactive)' });
    }
    const duplicate = await db.queryOne(
      DB,
      `SELECT id FROM ${tableName} WHERE lower(name) = lower(@name) LIMIT 1`,
      { name }
    );
    if (duplicate) {
      return res.status(409).json({ status: 'false', message: `A ${label.toLowerCase()} named "${name}" already exists` });
    }

    const sortOrder = Number.isFinite(Number(b.sort_order ?? b.sortOrder))
      ? Math.trunc(Number(b.sort_order ?? b.sortOrder))
      : 0;
    const slug = slugify(b.slug || name) || `cat-${Date.now()}`;
    const iconUrl = normalizeUrlField(b.icon_url ?? b.iconUrl);
    const imageUrl = normalizeUrlField(b.image_url ?? b.imageUrl);
    const description = String(b.description || '').trim().slice(0, 1000);

    const created = await db.queryOne(
      DB,
      `INSERT INTO ${tableName} (name, slug, description, icon_url, image_url, sort_order, status)
       VALUES (@name, @slug, @description, @iconUrl, @imageUrl, @sortOrder, @status)
       RETURNING id, name, slug, description, icon_url, image_url, sort_order, status::int AS status, created_at, updated_at`,
      { name, slug, description, iconUrl, imageUrl, sortOrder, status }
    );

    res.status(201).json({ status: 'true', message: `${label} created`, category: created });
  }));

  router.put(`${basePath}/:id`, ...guard, asyncHandler(async (req, res) => {
    await ensureServiceProfessionalSchema();
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'false', message: `Invalid ${label} id` });
    }
    const existing = await db.queryOne(DB, `SELECT * FROM ${tableName} WHERE id = @id`, { id });
    if (!existing) return res.status(404).json({ status: 'false', message: `${label} not found` });

    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name).trim().replace(/\s+/g, ' ') : existing.name;
    if (name.length < 2 || name.length > 120) {
      return res.status(400).json({ status: 'false', message: `${label} name must be between 2 and 120 characters` });
    }
    const duplicate = await db.queryOne(
      DB,
      `SELECT id FROM ${tableName} WHERE lower(name) = lower(@name) AND id <> @id LIMIT 1`,
      { name, id }
    );
    if (duplicate) {
      return res.status(409).json({ status: 'false', message: `Another ${label.toLowerCase()} named "${name}" already exists` });
    }

    const status = b.status !== undefined ? parseStatusBit(b.status, null) : Number(existing.status);
    if (status === null) {
      return res.status(400).json({ status: 'false', message: 'Status must be 1 (active) or 0 (inactive)' });
    }
    const sortOrder = (b.sort_order !== undefined || b.sortOrder !== undefined)
      ? Math.trunc(Number(b.sort_order ?? b.sortOrder) || 0)
      : Number(existing.sort_order || 0);
    const slug = slugify(b.slug !== undefined ? b.slug : name) || existing.slug;
    const iconUrl = (b.icon_url !== undefined || b.iconUrl !== undefined)
      ? normalizeUrlField(b.icon_url ?? b.iconUrl)
      : (existing.icon_url || '');
    const imageUrl = (b.image_url !== undefined || b.imageUrl !== undefined)
      ? normalizeUrlField(b.image_url ?? b.imageUrl)
      : (existing.image_url || '');
    const description = b.description !== undefined
      ? String(b.description || '').trim().slice(0, 1000)
      : (existing.description || '');

    const updated = await db.queryOne(
      DB,
      `UPDATE ${tableName}
       SET name = @name,
           slug = @slug,
           description = @description,
           icon_url = @iconUrl,
           image_url = @imageUrl,
           sort_order = @sortOrder,
           status = @status,
           updated_at = NOW()
       WHERE id = @id
       RETURNING id, name, slug, description, icon_url, image_url, sort_order, status::int AS status, created_at, updated_at`,
      { id, name, slug, description, iconUrl, imageUrl, sortOrder, status }
    );

    res.json({ status: 'true', message: `${label} updated`, category: updated });
  }));

  router.patch(`${basePath}/:id/status`, ...guard, asyncHandler(async (req, res) => {
    await ensureServiceProfessionalSchema();
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'false', message: `Invalid ${label} id` });
    }
    const existing = await db.queryOne(DB, `SELECT id, status::int AS status FROM ${tableName} WHERE id = @id`, { id });
    if (!existing) return res.status(404).json({ status: 'false', message: `${label} not found` });

    const target = req.body?.status !== undefined
      ? parseStatusBit(req.body.status, null)
      : (Number(existing.status) === 1 ? 0 : 1);
    if (target === null) {
      return res.status(400).json({ status: 'false', message: 'Status must be 1 or 0' });
    }

    const updated = await db.queryOne(
      DB,
      `UPDATE ${tableName}
       SET status = @status, updated_at = NOW()
       WHERE id = @id
       RETURNING id, name, slug, description, icon_url, image_url, sort_order, status::int AS status, created_at, updated_at`,
      { id, status: target }
    );

    res.json({
      status: 'true',
      message: target === 1 ? `${label} set to Active` : `${label} set to Inactive`,
      category: updated,
    });
  }));

  // Soft delete ONLY: never deletes the row from the database, sets status = 0.
  router.delete(`${basePath}/:id`, ...guard, asyncHandler(async (req, res) => {
    await ensureServiceProfessionalSchema();
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ status: 'false', message: `Invalid ${label} id` });
    }
    const updated = await db.queryOne(
      DB,
      `UPDATE ${tableName}
       SET status = 0, updated_at = NOW()
       WHERE id = @id
       RETURNING id, name, slug, description, icon_url, image_url, sort_order, status::int AS status, created_at, updated_at`,
      { id }
    );
    if (!updated) return res.status(404).json({ status: 'false', message: `${label} not found` });

    res.json({
      status: 'true',
      message: `${label} set to Inactive`,
      category: updated,
    });
  }));
}

mountCategoryCrud({
  basePath: '/api/admin/service-categories',
  tableName: 'dbo.commerza_service_categories',
  label: 'Service Category',
  usageSql: `(SELECT COUNT(*)::int FROM dbo.commerza_service_bookings b
              WHERE b.service_category_id = c.id
                 OR (b.service_category_id IS NULL AND lower(COALESCE(b.category, '')) = lower(c.name)))`,
});

mountCategoryCrud({
  basePath: '/api/admin/professional-categories',
  tableName: 'dbo.commerza_professional_categories',
  label: 'Professional Category',
  usageSql: `(SELECT COUNT(*)::int FROM dbo.commerza_shop_details sd
              WHERE sd.professional_category_id = c.id
                 OR (sd.professional_category_id IS NULL AND lower(COALESCE(sd.shop_category, '')) = lower(c.name)))`,
});

// ---------------------------------------------------------------------------
// 3. Professional Package Persons (List + Separate Single View + Category Assignment)
// ---------------------------------------------------------------------------
function computeEffectiveStatus({ requestStatus, shopActive, subStatus, expiresAt }) {
  if (requestStatus === 'pending') return 'pending';
  if (requestStatus === 'rejected') return 'rejected';
  if (requestStatus === 'cancelled') return 'cancelled';
  if (shopActive === false) return 'suspended';
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) return 'expired';
  if (subStatus === 'approved' || requestStatus === 'approved' || shopActive === true) return 'active';
  return 'pending';
}

function daysRemaining(expiresAt) {
  if (!expiresAt) return null;
  const diff = new Date(expiresAt).getTime() - Date.now();
  return Math.ceil(diff / 86400000);
}

async function fetchMemberMap(regnos) {
  const unique = [...new Set(regnos.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
  const map = new Map();
  if (!unique.length) return map;
  const members = await db.query(
    'affiliate',
    `SELECT regno, loginid, username, fname, mname, lname, mobile, emailid,
            address, cityname, statename, pincode, occupation, qualification, kycstatus, active, regdate
     FROM dbo.member_master
     WHERE regno = ANY(@regnos::bigint[])`,
    { regnos: unique }
  ).catch(() => []);
  for (const m of members) map.set(Number(m.regno), m);
  return map;
}

function parseFeatures(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x)).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function loadAllProfessionalPersons() {
  await ensureServiceProfessionalSchema();
  await ensureBusinessPackageSchema();

  const [partnerRows, requestOnlyRows] = await Promise.all([
    db.query(
      DB,
      `SELECT pm.pmid, pm.companyname, pm.mobileno, pm.comemailid, pm.address, pm.pincode,
              pm.areaname, pm.city AS pm_city, pm.state AS pm_state, pm.active AS pm_active,
              pm.isverified, pm.doc AS pm_created_at, pm.gstno,
              pl.plid, pl.loginid, pl.phone AS pl_phone, pl.emailid AS pl_email,
              pl.fname, pl.lname, pl.lastlogin, pl.referalcode,
              b.member_regno, COALESCE(pt.name, b.business_type) AS business_type,
              sd.shop_category, sd.professional_category_id, sd.city AS sd_city, sd.state AS sd_state,
              sd.landmark, sd.map_address, sd.latitude, sd.longitude,
              sd.gst_number, sd.pan_number, sd.fssai_or_license,
              sd.bank_account_name, sd.bank_account_number, sd.bank_ifsc, sd.upi_id,
              sd.opening_time, sd.closing_time, sd.working_days,
              sd.shop_logo_url, sd.shop_banner_url,
              sd.service_details_json, sd.profile_approval_status, sd.profile_approval_remark,
              sd.profile_reviewed_at, sd.profile_reviewed_by, pm.companydesc, sd.is_profile_completed,
              sd.service_details_json, sd.profile_approval_status, sd.profile_approval_remark,
              sd.profile_reviewed_at, sd.profile_reviewed_by, pm.companydesc,
              sd.kyc_photo_status, sd.kyc_id_status, sd.kyc_tax_status, sd.kyc_bank_status,
              sd.kyc_profile_status, sd.kyc_all_status, sd.kyc_approved_at, sd.kyc_remark, sd.block_remark,
              pc.id AS cat_id, pc.name AS cat_name, pc.icon_url AS cat_icon, pc.image_url AS cat_image,
              sub.id AS sub_id, sub.package_id AS sub_package_id, sub.package_name AS sub_package_name,
              sub.amount_expected AS sub_amount_expected, sub.amount_paid AS sub_amount_paid,
              sub.offer_price AS sub_offer_price, sub.features_json AS sub_features_json,
              sub.notes AS sub_notes, sub.admin_remark AS sub_admin_remark, sub.verified_by AS sub_verified_by,
              sub.payment_method AS sub_payment_method, sub.transaction_ref AS sub_transaction_ref,
              sub.status AS sub_status, sub.starts_at AS sub_starts_at, sub.expires_at AS sub_expires_at,
              sub.duration_days AS sub_duration_days, sub.bonus_days AS sub_bonus_days,
              sub.effective_days AS sub_effective_days, sub.created_at AS sub_created_at,
              COALESCE(pkg.code, rpkg.code) AS resolved_pkg_code,
              COALESCE(pkg.package_type, rpkg.package_type) AS resolved_pkg_type,
              COALESCE(pkg.description, rpkg.description, '') AS resolved_pkg_description,
              COALESCE(pkg.price, rpkg.price) AS resolved_pkg_price,
              COALESCE(pkg.offer_price, rpkg.offer_price) AS resolved_pkg_offer_price,
              COALESCE(pkg.duration_days, rpkg.duration_days) AS resolved_pkg_duration_days,
              COALESCE(pkg.bonus_days, rpkg.bonus_days) AS resolved_pkg_bonus_days,
              COALESCE(pkg.max_products, rpkg.max_products) AS resolved_pkg_max_products,
              COALESCE(pkg.local_delivery_allowed, rpkg.local_delivery_allowed, true) AS resolved_pkg_local,
              COALESCE(pkg.shiprocket_allowed, rpkg.shiprocket_allowed, false) AS resolved_pkg_sr,
              COALESCE(pkg.features_json, rpkg.features_json, '[]'::jsonb) AS resolved_pkg_features,
              COALESCE(pkg.referral_commission_type, rpkg.referral_commission_type) AS resolved_pkg_comm_type,
              COALESCE(pkg.referral_commission_value, rpkg.referral_commission_value) AS resolved_pkg_comm_val,
              COALESCE(pkg.is_active, rpkg.is_active, true) AS resolved_pkg_active,
              req.id AS req_id, req.member_login AS req_login, req.member_name AS req_name,
              req.member_mobile AS req_mobile, req.member_email AS req_email,
              req.package_id AS req_package_id, req.package_code AS req_package_code,
              req.package_name AS req_package_name, req.list_price AS req_list_price,
              req.amount AS req_amount, req.payment_mode AS req_payment_mode,
              req.payment_status AS req_payment_status, req.collected_mode AS req_collected_mode,
              req.payment_reference AS req_payment_reference, req.paid_on AS req_paid_on,
              req.status AS req_status, req.reject_reason AS req_reject_reason,
              req.reviewed_by AS req_reviewed_by, req.reviewed_at AS req_reviewed_at,
              req.starts_at AS req_starts_at, req.expires_at AS req_expires_at,
              req.payment_notes AS req_payment_notes, req.created_at AS req_created_at,
              (SELECT COUNT(*)::int FROM dbo.commerza_service_bookings bk
               WHERE bk.assigned_pmid = pm.pmid
                  OR (NULLIF(regexp_replace(COALESCE(pm.mobileno, ''), '\\D', '', 'g'), '') IS NOT NULL
                      AND right(regexp_replace(COALESCE(bk.provider_phone, ''), '\\D', '', 'g'), 10)
                          = right(regexp_replace(COALESCE(pm.mobileno, ''), '\\D', '', 'g'), 10))) AS booking_count
       FROM dbo.portal_master pm
       LEFT JOIN LATERAL (
         SELECT plid, loginid, phone, emailid, fname, lname, lastlogin, referalcode
         FROM dbo.portal_login
         WHERE pmid = pm.pmid
         ORDER BY plid ASC LIMIT 1
       ) pl ON TRUE
       LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pm.pmid
       LEFT JOIN dbo.commerza_package_types pt
         ON pt.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(pt.name) = lower(b.business_type))
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       LEFT JOIN dbo.commerza_professional_categories pc
         ON pc.id = sd.professional_category_id
            OR (sd.professional_category_id IS NULL AND lower(COALESCE(sd.shop_category, '')) = lower(pc.name))
       LEFT JOIN LATERAL (
         SELECT s.*
         FROM dbo.commerza_partner_subscriptions s
         WHERE s.pmid = pm.pmid
         ORDER BY s.id DESC LIMIT 1
       ) sub ON TRUE
       LEFT JOIN dbo.commerza_packages pkg ON pkg.id = sub.package_id
       LEFT JOIN LATERAL (
         SELECT r.*
         FROM dbo.commerza_member_package_requests r
         WHERE r.pmid = pm.pmid
           AND lower(r.business_type) = 'professional'
           AND r.status <> 'paying'
         ORDER BY r.id DESC LIMIT 1
       ) req ON TRUE
       LEFT JOIN dbo.commerza_packages rpkg ON rpkg.id = req.package_id
       WHERE lower(COALESCE(pt.name, b.business_type, '')) = 'professional'
          OR lower(COALESCE(pkg.package_type, rpkg.package_type, '')) = 'professional'
          OR req.id IS NOT NULL
       ORDER BY pm.pmid DESC`
    ),
    db.query(
      DB,
      `SELECT r.*,
              pkg.description AS pkg_description,
              pkg.features_json AS pkg_features_json,
              pkg.max_products AS pkg_max_products,
              pkg.local_delivery_allowed AS pkg_local_delivery_allowed,
              pkg.shiprocket_allowed AS pkg_shiprocket_allowed,
              pkg.referral_commission_type AS pkg_comm_type,
              pkg.referral_commission_value AS pkg_comm_val,
              pkg.is_active AS pkg_is_active
       FROM dbo.commerza_member_package_requests r
       LEFT JOIN dbo.commerza_packages pkg ON pkg.id = r.package_id
       WHERE lower(r.business_type) = 'professional'
         AND r.status <> 'paying'
         AND (r.pmid IS NULL OR r.pmid = 0 OR NOT EXISTS (SELECT 1 FROM dbo.portal_master pm WHERE pm.pmid = r.pmid))
       ORDER BY r.id DESC`
    ),
  ]);

  const regnos = [
    ...partnerRows.map((r) => r.member_regno),
    ...requestOnlyRows.map((r) => r.member_regno),
  ];
  const members = await fetchMemberMap(regnos);

  const list = [];

  for (const r of partnerRows) {
    const m = members.get(Number(r.member_regno)) || {};
    const expiresAt = r.sub_expires_at || r.req_expires_at || null;
    const startsAt = r.sub_starts_at || r.req_starts_at || null;
    const effectiveStatus = computeEffectiveStatus({
      requestStatus: r.req_status || '',
      shopActive: r.pm_active !== false,
      subStatus: r.sub_status || '',
      expiresAt,
    });
    const fullName = r.companyname
      || r.req_name
      || [r.fname, r.lname].filter(Boolean).join(' ').trim()
      || [m.fname, m.lname].filter(Boolean).join(' ').trim()
      || r.loginid
      || `Partner #${r.pmid}`;

    list.push({
      personKey: `pmid-${r.pmid}`,
      source: 'partner',
      pmid: Number(r.pmid),
      requestId: r.req_id ? Number(r.req_id) : null,
      subscriptionId: r.sub_id ? Number(r.sub_id) : null,
      memberRegno: r.member_regno ? Number(r.member_regno) : (m.regno ? Number(m.regno) : null),
      name: fullName,
      loginId: r.loginid || r.req_login || m.loginid || '',
      referralCode: r.referalcode || '',
      phone: r.mobileno || r.pl_phone || r.req_mobile || m.mobile || '',
      email: r.comemailid || r.pl_email || r.req_email || m.emailid || '',
      city: r.sd_city || r.pm_city || r.areaname || m.cityname || '',
      state: r.sd_state || r.pm_state || m.statename || '',
      pincode: r.pincode || m.pincode || '',
      address: r.address || m.address || '',
      professionalCategoryId: r.cat_id ? Number(r.cat_id) : (r.professional_category_id ? Number(r.professional_category_id) : null),
      professionalCategoryName: r.cat_name || r.shop_category || '',
      professionalCategoryIcon: r.cat_icon || '',
      professionalCategoryImage: r.cat_image || '',
      shopCategory: r.shop_category || '',
      bio: r.companydesc || '',
      serviceDetails: r.service_details_json && typeof r.service_details_json === 'object' ? r.service_details_json : {},
      profileApprovalStatus: r.profile_approval_status || 'pending',
      profileApprovalRemark: r.profile_approval_remark || '',
      profileReviewedAt: r.profile_reviewed_at || null,
      profileReviewedBy: r.profile_reviewed_by || '',
      packageId: r.sub_package_id ? Number(r.sub_package_id) : (r.req_package_id ? Number(r.req_package_id) : null),
      packageCode: r.resolved_pkg_code || r.req_package_code || '',
      packageName: r.sub_package_name || r.req_package_name || '',
      packageDescription: r.resolved_pkg_description || '',
      packageFeatures: parseFeatures(r.sub_features_json || r.resolved_pkg_features),
      packageDurationDays: Number(r.sub_duration_days ?? r.resolved_pkg_duration_days ?? 365),
      packageBonusDays: Number(r.sub_bonus_days ?? r.resolved_pkg_bonus_days ?? 0),
      packageEffectiveDays: Number(
        r.sub_effective_days
        ?? (Number(r.sub_duration_days ?? r.resolved_pkg_duration_days ?? 365) + Number(r.sub_bonus_days ?? r.resolved_pkg_bonus_days ?? 0))
      ),
      packageOfferPrice: r.sub_offer_price != null ? Number(r.sub_offer_price) : (r.resolved_pkg_offer_price != null ? Number(r.resolved_pkg_offer_price) : null),
      packageMaxProducts: r.resolved_pkg_max_products != null ? Number(r.resolved_pkg_max_products) : null,
      packageLocalDeliveryAllowed: Boolean(r.resolved_pkg_local),
      packageShiprocketAllowed: Boolean(r.resolved_pkg_sr),
      packageReferralCommissionType: r.resolved_pkg_comm_type || null,
      packageReferralCommissionValue: r.resolved_pkg_comm_val != null ? Number(r.resolved_pkg_comm_val) : null,
      packageIsActive: r.resolved_pkg_active !== false,
      listPrice: r.req_list_price != null ? Number(r.req_list_price) : Number(r.sub_amount_expected ?? r.resolved_pkg_price ?? 0),
      amountPaid: Number(r.sub_amount_paid ?? r.req_amount ?? 0),
      paymentMode: r.sub_payment_method || r.collected_mode || r.req_payment_mode || '',
      collectedMode: r.req_collected_mode || r.sub_payment_method || '',
      paymentStatus: r.req_payment_status || (r.sub_status === 'approved' ? 'paid' : ''),
      transactionRef: r.sub_transaction_ref || r.req_payment_reference || '',
      paidOn: r.req_paid_on || null,
      startsAt,
      expiresAt,
      daysRemaining: daysRemaining(expiresAt),
      isVerified: Number(r.isverified || 0),
      isActive: r.pm_active !== false,
      kycStatus: r.kyc_all_status || 'PENDING',
      requestStatus: r.req_status || '',
      rejectReason: r.req_reject_reason || '',
      effectiveStatus,
      bio: r.companydesc || '',
      serviceDetails: r.service_details_json && typeof r.service_details_json === 'object' ? r.service_details_json : {},
      profileApprovalStatus: r.profile_approval_status || 'pending',
      profileApprovalRemark: r.profile_approval_remark || '',
      profileReviewedAt: r.profile_reviewed_at || null,
      profileReviewedBy: r.profile_reviewed_by || '',
      bookingCount: Number(r.booking_count || 0),
      createdAt: r.req_created_at || r.sub_created_at || r.pm_created_at || null,
      _raw: r,
      _member: m,
    });
  }

  for (const r of requestOnlyRows) {
    const m = members.get(Number(r.member_regno)) || {};
    const effectiveStatus = computeEffectiveStatus({
      requestStatus: r.status,
      shopActive: null,
      subStatus: '',
      expiresAt: r.expires_at,
    });
    const fullName = r.member_name || [m.fname, m.lname].filter(Boolean).join(' ').trim() || r.member_login || `Member #${r.member_regno}`;
    list.push({
      personKey: `req-${r.id}`,
      source: 'request',
      pmid: 0,
      requestId: Number(r.id),
      subscriptionId: r.subscription_id ? Number(r.subscription_id) : null,
      memberRegno: Number(r.member_regno),
      name: fullName,
      loginId: r.member_login || m.loginid || '',
      referralCode: '',
      phone: r.member_mobile || m.mobile || '',
      email: r.member_email || m.emailid || '',
      city: m.cityname || '',
      state: m.statename || '',
      pincode: m.pincode || '',
      address: m.address || '',
      professionalCategoryId: null,
      professionalCategoryName: m.occupation || '',
      professionalCategoryIcon: '',
      professionalCategoryImage: '',
      shopCategory: '',
      packageId: Number(r.package_id),
      packageCode: r.package_code || '',
      packageName: r.package_name || '',
      packageDescription: r.pkg_description || '',
      packageFeatures: parseFeatures(r.pkg_features_json),
      packageDurationDays: Number(r.duration_days || 365),
      packageBonusDays: Number(r.bonus_days || 0),
      packageEffectiveDays: Number(r.duration_days || 365) + Number(r.bonus_days || 0),
      packageOfferPrice: r.offer_price != null ? Number(r.offer_price) : null,
      packageMaxProducts: r.pkg_max_products != null ? Number(r.pkg_max_products) : null,
      packageLocalDeliveryAllowed: Boolean(r.pkg_local_delivery_allowed),
      packageShiprocketAllowed: Boolean(r.pkg_shiprocket_allowed),
      packageReferralCommissionType: r.pkg_comm_type || null,
      packageReferralCommissionValue: r.pkg_comm_val != null ? Number(r.pkg_comm_val) : null,
      packageIsActive: r.pkg_is_active !== false,
      listPrice: Number(r.list_price || 0),
      amountPaid: Number(r.amount || 0),
      paymentMode: r.collected_mode || r.payment_mode || '',
      collectedMode: r.collected_mode || '',
      paymentStatus: r.payment_status || '',
      transactionRef: r.payment_reference || '',
      paidOn: r.paid_on || null,
      startsAt: r.starts_at || null,
      expiresAt: r.expires_at || null,
      daysRemaining: daysRemaining(r.expires_at),
      isVerified: 0,
      isActive: r.status === 'approved',
      kycStatus: m.kycstatus ? String(m.kycstatus) : 'PENDING',
      requestStatus: r.status,
      rejectReason: r.reject_reason || '',
      effectiveStatus,
      bookingCount: 0,
      createdAt: r.created_at,
      _raw: r,
      _member: m,
    });
  }

  return list;
}

function publicPersonSummary(p) {
  const { _raw, _member, ...rest } = p;
  return rest;
}

router.get('/api/admin/professional-persons', ...guard, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const status = String(req.query.status || 'all').trim().toLowerCase();
  const categoryId = parseInt(req.query.categoryId || '0', 10) || 0;
  const packageId = parseInt(req.query.packageId || '0', 10) || 0;
  const search = String(req.query.search || '').trim().toLowerCase();

  const [allPersons, categories, rawPackages] = await Promise.all([
    loadAllProfessionalPersons(),
    db.query(
      DB,
      `SELECT id, name, icon_url, image_url, status::int AS status
       FROM dbo.commerza_professional_categories
       ORDER BY status DESC, sort_order ASC, id ASC`
    ),
    db.query(
      DB,
      `SELECT id, code, name, description, price, offer_price, offer_starts_at, offer_ends_at,
              duration_days, bonus_days, max_products, features_json,
              referral_commission_type, referral_commission_value, is_active, sort_order
       FROM dbo.commerza_packages
       WHERE lower(package_type) = 'professional'
       ORDER BY is_active DESC, sort_order ASC, id ASC`
    ),
  ]);

  const counts = { all: allPersons.length, active: 0, pending: 0, expired: 0, suspended: 0, rejected: 0 };
  for (const p of allPersons) {
    if (p.effectiveStatus in counts) counts[p.effectiveStatus] += 1;
  }

  const packages = rawPackages.map((pkg) => {
    const pid = Number(pkg.id);
    const matching = allPersons.filter((p) => p.packageId === pid);
    const activeCount = matching.filter((p) => p.effectiveStatus === 'active').length;
    const pendingCount = matching.filter((p) => p.effectiveStatus === 'pending').length;
    const offerActive = pkg.offer_price != null
      && (!pkg.offer_starts_at || new Date(pkg.offer_starts_at) <= new Date())
      && (!pkg.offer_ends_at || new Date(pkg.offer_ends_at) >= new Date());
    return {
      id: pid,
      code: pkg.code,
      name: pkg.name,
      description: pkg.description || '',
      price: Number(pkg.price || 0),
      offerPrice: offerActive ? Number(pkg.offer_price) : null,
      durationDays: Number(pkg.duration_days || 365),
      bonusDays: Number(pkg.bonus_days || 0),
      effectiveDays: Number(pkg.duration_days || 365) + Number(pkg.bonus_days || 0),
      maxProducts: Number(pkg.max_products || 0),
      features: parseFeatures(pkg.features_json),
      referralCommissionType: pkg.referral_commission_type || null,
      referralCommissionValue: pkg.referral_commission_value != null ? Number(pkg.referral_commission_value) : null,
      isActive: Boolean(pkg.is_active),
      registeredCount: matching.length,
      activeCount,
      pendingCount,
    };
  });

  let filtered = allPersons;
  if (status && status !== 'all') {
    filtered = filtered.filter((p) => p.effectiveStatus === status);
  }
  if (categoryId > 0) {
    filtered = filtered.filter((p) => p.professionalCategoryId === categoryId);
  }
  if (packageId > 0) {
    filtered = filtered.filter((p) => p.packageId === packageId);
  }
  if (search) {
    filtered = filtered.filter((p) => (
      p.name.toLowerCase().includes(search)
      || p.loginId.toLowerCase().includes(search)
      || p.phone.toLowerCase().includes(search)
      || p.email.toLowerCase().includes(search)
      || p.city.toLowerCase().includes(search)
      || p.pincode.toLowerCase().includes(search)
      || p.packageName.toLowerCase().includes(search)
      || p.packageCode.toLowerCase().includes(search)
      || p.professionalCategoryName.toLowerCase().includes(search)
    ));
  }

  const total = filtered.length;
  const pageRows = filtered.slice(offset, offset + limit).map(publicPersonSummary);

  res.json({
    status: 'true',
    persons: pageRows,
    packages,
    counts,
    categories,
    pagination: buildPagination(page, limit, total),
  });
}));

router.get('/api/admin/professional-persons/:key', ...guard, asyncHandler(async (req, res) => {
  const key = String(req.params.key || '').trim();
  const allPersons = await loadAllProfessionalPersons();

  let match = allPersons.find((p) => p.personKey.toLowerCase() === key.toLowerCase());
  if (!match && /^\d+$/.test(key)) {
    const num = Number(key);
    match = allPersons.find((p) => p.pmid === num) || allPersons.find((p) => p.requestId === num);
  }
  if (!match) {
    return res.status(404).json({ status: 'false', message: 'Professional package person not found' });
  }

  const pmid = match.pmid;
  const regno = match.memberRegno;
  const cleanPhone = String(match.phone || '').replace(/\D/g, '').slice(-10);

  const [subscriptions, packageRequests, bookings, categories] = await Promise.all([
    pmid > 0
      ? db.query(
        DB,
        `SELECT s.*, pkg.code AS package_code, pkg.package_type, pkg.description AS package_description,
                COALESCE(s.features_json, pkg.features_json, '[]'::jsonb) AS features_json
         FROM dbo.commerza_partner_subscriptions s
         LEFT JOIN dbo.commerza_packages pkg ON pkg.id = s.package_id
         WHERE s.pmid = @pmid
         ORDER BY s.id DESC`,
        { pmid }
      )
      : [],
    regno || pmid > 0
      ? db.query(
        DB,
        `SELECT *
         FROM dbo.commerza_member_package_requests
         WHERE lower(business_type) = 'professional'
           AND status <> 'paying'
           AND ((@regno > 0 AND member_regno = @regno) OR (@pmid > 0 AND pmid = @pmid))
         ORDER BY id DESC`,
        { regno: regno || 0, pmid: pmid || 0 }
      )
      : [],
    pmid > 0 || cleanPhone
      ? db.query(
        DB,
        `SELECT b.*, sc.name AS service_category_name, sc.icon_url AS service_category_icon
         FROM dbo.commerza_service_bookings b
         LEFT JOIN dbo.commerza_service_categories sc ON sc.id = b.service_category_id
         WHERE (@pmid > 0 AND b.assigned_pmid = @pmid)
            OR (@phone <> '' AND right(regexp_replace(COALESCE(b.provider_phone, ''), '\\D', '', 'g'), 10) = @phone)
         ORDER BY b.id DESC
         LIMIT 100`,
        { pmid: pmid || 0, phone: cleanPhone }
      )
      : [],
    db.query(
      DB,
      `SELECT id, name, icon_url, image_url, status::int AS status
       FROM dbo.commerza_professional_categories
       WHERE status = 1
       ORDER BY sort_order ASC, id ASC`
    ),
  ]);

  const raw = match._raw || {};
  const member = match._member || {};
  const detail = {
    ...publicPersonSummary(match),
    landmark: raw.landmark || '',
    mapAddress: raw.map_address || '',
    latitude: raw.latitude ?? null,
    longitude: raw.longitude ?? null,
    openingTime: raw.opening_time || '',
    closingTime: raw.closing_time || '',
    workingDays: raw.working_days || '',
    gstNumber: raw.gst_number || raw.gstno || '',
    panNumber: raw.pan_number || '',
    licenseNumber: raw.fssai_or_license || '',
    bankAccountName: raw.bank_account_name || '',
    bankAccountNumber: raw.bank_account_number || '',
    bankIfsc: raw.bank_ifsc || '',
    upiId: raw.upi_id || '',
    logoUrl: raw.shop_logo_url || '',
    bannerUrl: raw.shop_banner_url || '',
    isProfileCompleted: Boolean(raw.is_profile_completed),
    kycPhotoStatus: raw.kyc_photo_status || 'PENDING',
    kycIdStatus: raw.kyc_id_status || 'PENDING',
    kycTaxStatus: raw.kyc_tax_status || 'PENDING',
    kycBankStatus: raw.kyc_bank_status || 'PENDING',
    kycProfileStatus: raw.kyc_profile_status || 'PENDING',
    kycAllStatus: raw.kyc_all_status || 'PENDING',
    kycApprovedAt: raw.kyc_approved_at || null,
    kycRemark: raw.kyc_remark || '',
    blockRemark: raw.block_remark || '',
    lastLoginAt: raw.lastlogin || null,
    reviewedBy: raw.req_reviewed_by || raw.sub_verified_by || '',
    reviewedAt: raw.req_reviewed_at || null,
    adminRemark: raw.sub_admin_remark || '',
    memberFullName: [member.fname, member.mname, member.lname].filter(Boolean).join(' ').trim(),
    memberLoginId: member.loginid || '',
    memberPhone: member.mobile || '',
    memberEmail: member.emailid || '',
    memberAddress: member.address || '',
    memberCity: member.cityname || '',
    memberState: member.statename || '',
    memberPincode: member.pincode || '',
    memberRegDate: member.regdate || null,
    memberKycStatus: member.kycstatus === true ? 'Approved' : member.kycstatus === false ? 'Pending' : '',
    memberOccupation: member.occupation || '',
    memberQualification: member.qualification || '',
    paymentNotes: raw.req_payment_notes || raw.sub_notes || raw.payment_notes || '',
  };

  res.json({
    status: 'true',
    person: detail,
    subscriptions,
    packageRequests,
    bookings,
    categories,
  });
}));

router.patch('/api/admin/professional-persons/:key/category', ...guard, asyncHandler(async (req, res) => {
  await ensureServiceProfessionalSchema();
  const key = String(req.params.key || '').trim();
  const pmid = key.startsWith('pmid-') ? parseInt(key.slice(5), 10) : parseInt(key, 10);
  if (!Number.isInteger(pmid) || pmid <= 0) {
    return res.status(400).json({ status: 'false', message: 'A verified partner account (pmid) is required before assigning a professional category.' });
  }
  const catId = req.body?.professionalCategoryId ? parseInt(req.body.professionalCategoryId, 10) : null;
  let catName = '';
  if (catId) {
    const cat = await db.queryOne(DB, 'SELECT id, name FROM dbo.commerza_professional_categories WHERE id = @id', { id: catId });
    if (!cat) return res.status(404).json({ status: 'false', message: 'Professional category not found' });
    catName = cat.name;
  }

  await db.exec(
    DB,
    `INSERT INTO dbo.commerza_shop_details (pmid, professional_category_id, shop_category, updated_at)
     VALUES (@pmid, @catId, @catName, NOW())
     ON CONFLICT (pmid) DO UPDATE
     SET professional_category_id = EXCLUDED.professional_category_id,
         shop_category = CASE WHEN EXCLUDED.shop_category <> '' THEN EXCLUDED.shop_category ELSE dbo.commerza_shop_details.shop_category END,
         updated_at = NOW()`,
    { pmid, catId, catName }
  );

  res.json({
    status: 'true',
    message: catId ? `Assigned category "${catName}"` : 'Professional category cleared',
    professionalCategoryId: catId,
    professionalCategoryName: catName,
  });
}));

// ---------------------------------------------------------------------------
// 4. Customer Service Bookings (List + Separate Single View + Status & Assignment)
// ---------------------------------------------------------------------------
router.get('/api/admin/bookings', ...guard, asyncHandler(async (req, res) => {
  await ensureServiceProfessionalSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const status = String(req.query.status || 'all').trim().toLowerCase();
  const category = String(req.query.category || '').trim();
  const search = String(req.query.search || '').trim();
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();

  const conds = ['1=1'];
  const params = { limit, offset };
  if (status && status !== 'all' && BOOKING_STATUSES.includes(status)) {
    conds.push('lower(b.status) = @status');
    params.status = status;
  }
  if (category && category !== 'all') {
    conds.push('(lower(COALESCE(b.category, \'\')) = lower(@category) OR lower(COALESCE(sc.name, \'\')) = lower(@category))');
    params.category = category;
  }
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    conds.push('b.created_at::date >= @from::date');
    params.from = from;
  }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    conds.push('b.created_at::date <= @to::date');
    params.to = to;
  }
  if (search) {
    conds.push(`(
      b.booking_number ILIKE @q
      OR b.customer_name ILIKE @q
      OR b.customer_phone ILIKE @q
      OR b.customer_email ILIKE @q
      OR b.provider_name ILIKE @q
      OR b.provider_phone ILIKE @q
      OR b.category ILIKE @q
      OR b.sub_service ILIKE @q
      OR b.service_address ILIKE @q
    )`);
    params.q = `%${search}%`;
  }

  const fromSql = `
    FROM dbo.commerza_service_bookings b
    LEFT JOIN dbo.commerza_service_categories sc
      ON sc.id = b.service_category_id
         OR (b.service_category_id IS NULL AND lower(COALESCE(b.category, '')) = lower(sc.name))
    LEFT JOIN dbo.tbl_customerlogin cl ON cl.clid = b.customer_clid
    LEFT JOIN dbo.portal_master apm ON apm.pmid = b.assigned_pmid
    WHERE ${conds.join(' AND ')}
  `;

  const [total, bookings, countRows, catRows, allPersons] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int ${fromSql}`, params),
    db.query(
      DB,
      `SELECT b.*,
              sc.id AS resolved_category_id, sc.name AS resolved_category_name,
              sc.icon_url AS service_category_icon, sc.image_url AS service_category_image,
              cl.loginid AS customer_loginid, cl.username AS customer_username,
              apm.companyname AS assigned_provider_name, apm.mobileno AS assigned_provider_phone
       ${fromSql}
       ORDER BY b.id DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
    db.query(DB, 'SELECT lower(status) AS status, COUNT(*)::int AS cnt FROM dbo.commerza_service_bookings GROUP BY lower(status)'),
    db.query(
      DB,
      `SELECT DISTINCT name FROM (
         SELECT name FROM dbo.commerza_service_categories WHERE status = 1
         UNION
         SELECT DISTINCT TRIM(category) AS name FROM dbo.commerza_service_bookings WHERE COALESCE(TRIM(category), '') <> ''
       ) t ORDER BY name ASC`
    ),
    loadAllProfessionalPersons(),
  ]);

  const enrichedBookings = bookings.map((b) => {
    const provPhone = String(b.provider_phone || '').replace(/\D/g, '').slice(-10);
    const matchedPro = allPersons.find((p) => (
      (b.assigned_pmid && p.pmid === Number(b.assigned_pmid))
      || (provPhone && String(p.phone || '').replace(/\D/g, '').slice(-10) === provPhone)
    ));
    return {
      ...b,
      assigned_person_key: matchedPro ? matchedPro.personKey : null,
      assigned_package_name: matchedPro ? matchedPro.packageName : '',
      assigned_package_code: matchedPro ? matchedPro.packageCode : '',
      assigned_category_name: matchedPro ? matchedPro.professionalCategoryName : '',
    };
  });

  const counts = { all: 0, requested: 0, confirmed: 0, in_progress: 0, completed: 0, cancelled: 0 };
  for (const r of countRows) {
    const k = String(r.status || '').toLowerCase();
    const n = Number(r.cnt || 0);
    counts.all += n;
    if (k in counts) counts[k] = n;
  }

  res.json({
    status: 'true',
    bookings: enrichedBookings,
    counts,
    categories: catRows.map((c) => c.name),
    pagination: buildPagination(page, limit, Number(total || 0)),
  });
}));

router.get('/api/admin/bookings/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureServiceProfessionalSchema();
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ status: 'false', message: 'Invalid booking id' });
  }

  const booking = await db.queryOne(
    DB,
    `SELECT b.*,
            sc.id AS resolved_category_id, sc.name AS resolved_category_name,
            sc.icon_url AS service_category_icon, sc.image_url AS service_category_image,
            apm.companyname AS assigned_provider_name, apm.mobileno AS assigned_provider_phone,
            apm.comemailid AS assigned_provider_email, apm.city AS assigned_provider_city,
            apm.pincode AS assigned_provider_pincode
     FROM dbo.commerza_service_bookings b
     LEFT JOIN dbo.commerza_service_categories sc
       ON sc.id = b.service_category_id
          OR (b.service_category_id IS NULL AND lower(COALESCE(b.category, '')) = lower(sc.name))
     LEFT JOIN dbo.portal_master apm ON apm.pmid = b.assigned_pmid
     WHERE b.id = @id`,
    { id }
  );
  if (!booking) return res.status(404).json({ status: 'false', message: 'Booking not found' });

  const cleanPhone = String(booking.customer_phone || '').replace(/\D/g, '').slice(-10);
  const [customer, customerBookings, allPersons] = await Promise.all([
    booking.customer_clid || cleanPhone
      ? db.queryOne(
        DB,
        `SELECT clid, loginid, username, fname, lname, phone, emailid, cityname, active, iskycapproved, doc
         FROM dbo.tbl_customerlogin
         WHERE (@clid > 0 AND clid = @clid)
            OR (@phone <> '' AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = @phone)
         ORDER BY CASE WHEN clid = @clid THEN 0 ELSE 1 END, clid DESC
         LIMIT 1`,
        { clid: Number(booking.customer_clid || 0), phone: cleanPhone }
      )
      : null,
    db.query(
      DB,
      `SELECT id, booking_number, category, sub_service, preferred_date, time_slot, starting_price, status, created_at
       FROM dbo.commerza_service_bookings
       WHERE ((@clid > 0 AND customer_clid = @clid)
              OR (@phone <> '' AND right(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = @phone))
         AND id <> @id
       ORDER BY id DESC
       LIMIT 10`,
      { clid: Number(booking.customer_clid || 0), phone: cleanPhone, id }
    ),
    loadAllProfessionalPersons(),
  ]);

  const activePros = allPersons
    .filter((p) => p.pmid > 0 && p.effectiveStatus === 'active')
    .map((p) => ({
      pmid: p.pmid,
      personKey: p.personKey,
      name: p.name,
      phone: p.phone,
      email: p.email,
      city: p.city,
      pincode: p.pincode,
      categoryName: p.professionalCategoryName,
      packageName: p.packageName,
      packageCode: p.packageCode,
    }));

  const provPhone = String(booking.provider_phone || '').replace(/\D/g, '').slice(-10);
  const matchedPro = allPersons.find((p) => (
    (booking.assigned_pmid && p.pmid === Number(booking.assigned_pmid))
    || (provPhone && String(p.phone || '').replace(/\D/g, '').slice(-10) === provPhone)
  ));

  res.json({
    status: 'true',
    booking,
    customer,
    customerBookingCount: customerBookings.length + 1,
    recentCustomerBookings: customerBookings,
    assignedProfessional: matchedPro ? publicPersonSummary(matchedPro) : null,
    availableProfessionals: activePros,
  });
}));

router.patch('/api/admin/bookings/:id/status', ...guard, asyncHandler(async (req, res) => {
  await ensureServiceProfessionalSchema();
  const id = parseInt(req.params.id, 10);
  const status = String(req.body?.status || '').trim().toLowerCase();
  const hasNotes = req.body?.adminNotes !== undefined || req.body?.admin_notes !== undefined;
  const adminNotes = String(req.body?.adminNotes ?? req.body?.admin_notes ?? '').trim().slice(0, 1000);

  if (!Number.isInteger(id) || !BOOKING_STATUSES.includes(status)) {
    return res.status(400).json({ status: 'false', message: `Invalid booking id or status. Allowed: ${BOOKING_STATUSES.join(', ')}` });
  }

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_service_bookings
     SET status = @status,
         admin_notes = CASE WHEN @hasNotes THEN @adminNotes ELSE admin_notes END,
         updated_at = NOW()
     WHERE id = @id
     RETURNING *`,
    { id, status, hasNotes, adminNotes }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Booking not found' });
  require('../lib/orderEmails').notifyBookingStatus(id, status);
  res.json({ status: 'true', message: 'Booking status updated', booking: updated });
}));

router.patch('/api/admin/bookings/:id/assign', ...guard, asyncHandler(async (req, res) => {
  await ensureServiceProfessionalSchema();
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ status: 'false', message: 'Invalid booking id' });
  }

  const b = req.body || {};
  const assignedPmid = b.assignedPmid ? parseInt(b.assignedPmid, 10) : null;
  let providerName = String(b.providerName || '').trim().slice(0, 150);
  let providerPhone = String(b.providerPhone || '').trim().slice(0, 40);
  const adminNotes = b.adminNotes !== undefined ? String(b.adminNotes || '').trim().slice(0, 1000) : null;

  if (assignedPmid) {
    const pm = await db.queryOne(
      DB,
      `SELECT pm.pmid, pm.companyname, COALESCE(NULLIF(pm.mobileno, ''), pl.phone, '') AS phone
       FROM dbo.portal_master pm
       LEFT JOIN LATERAL (SELECT phone FROM dbo.portal_login WHERE pmid = pm.pmid ORDER BY plid LIMIT 1) pl ON TRUE
       WHERE pm.pmid = @pmid`,
      { pmid: assignedPmid }
    );
    if (!pm) return res.status(404).json({ status: 'false', message: 'Selected professional partner not found' });
    if (!providerName) providerName = pm.companyname || `Partner #${pm.pmid}`;
    if (!providerPhone) providerPhone = pm.phone || '';
  }

  const updated = await db.queryOne(
    DB,
    `UPDATE dbo.commerza_service_bookings
     SET assigned_pmid = @assignedPmid,
         provider_name = COALESCE(NULLIF(@providerName, ''), provider_name),
         provider_phone = COALESCE(NULLIF(@providerPhone, ''), provider_phone),
         admin_notes = COALESCE(@adminNotes, admin_notes),
         updated_at = NOW()
     WHERE id = @id
     RETURNING *`,
    { id, assignedPmid, providerName, providerPhone, adminNotes }
  );
  if (!updated) return res.status(404).json({ status: 'false', message: 'Booking not found' });

  res.json({ status: 'true', message: 'Booking provider updated', booking: updated });
}));

router.loadAllProfessionalPersons = loadAllProfessionalPersons;
router.loadAllServicePersons = async function loadAllServicePersons() {
  await ensureServiceProfessionalSchema();
  await ensureBusinessPackageSchema();

  const [partnerRows, requestOnlyRows] = await Promise.all([
    db.query(
      DB,
      `SELECT pm.pmid, pm.companyname, pm.mobileno, pm.comemailid, pm.address, pm.pincode,
              pm.areaname, pm.city AS pm_city, pm.state AS pm_state, pm.active AS pm_active,
              pm.isverified, pm.doc AS pm_created_at, pm.gstno,
              pl.plid, pl.loginid, pl.phone AS pl_phone, pl.emailid AS pl_email,
              pl.fname, pl.lname, pl.lastlogin, pl.referalcode,
              b.member_regno, COALESCE(pt.name, b.business_type) AS business_type,
              sd.shop_category, sd.professional_category_id, sd.city AS sd_city, sd.state AS sd_state,
              sd.landmark, sd.map_address, sd.latitude, sd.longitude,
              sd.opening_time, sd.closing_time, sd.working_days,
              sd.shop_logo_url, sd.shop_banner_url,
              sd.service_details_json, sd.profile_approval_status, sd.profile_approval_remark,
              sd.profile_reviewed_at, sd.profile_reviewed_by, pm.companydesc,
              sc.id AS cat_id, sc.name AS cat_name, sc.icon_url AS cat_icon, sc.image_url AS cat_image,
              sub.id AS sub_id, sub.package_id AS sub_package_id, sub.package_name AS sub_package_name,
              sub.amount_expected AS sub_amount_expected, sub.amount_paid AS sub_amount_paid,
              sub.offer_price AS sub_offer_price, sub.status AS sub_status, sub.starts_at AS sub_starts_at, sub.expires_at AS sub_expires_at,
              COALESCE(pkg.price, rpkg.price) AS resolved_pkg_price,
              COALESCE(pkg.offer_price, rpkg.offer_price) AS resolved_pkg_offer_price,
              req.id AS req_id, req.status AS req_status, req.starts_at AS req_starts_at, req.expires_at AS req_expires_at,
              (SELECT COUNT(*)::int FROM dbo.commerza_service_bookings bk
               WHERE bk.assigned_pmid = pm.pmid) AS booking_count
       FROM dbo.portal_master pm
       LEFT JOIN LATERAL (
         SELECT plid, loginid, phone, emailid, fname, lname, lastlogin, referalcode
         FROM dbo.portal_login WHERE pmid = pm.pmid ORDER BY plid ASC LIMIT 1
       ) pl ON TRUE
       LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pm.pmid
       LEFT JOIN dbo.commerza_package_types pt
         ON pt.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(pt.name) = lower(b.business_type))
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       LEFT JOIN dbo.commerza_service_categories sc
         ON lower(COALESCE(sd.shop_category, '')) = lower(sc.name)
       LEFT JOIN LATERAL (
         SELECT s.* FROM dbo.commerza_partner_subscriptions s WHERE s.pmid = pm.pmid ORDER BY s.id DESC LIMIT 1
       ) sub ON TRUE
       LEFT JOIN dbo.commerza_packages pkg ON pkg.id = sub.package_id
       LEFT JOIN LATERAL (
         SELECT r.* FROM dbo.commerza_member_package_requests r WHERE r.pmid = pm.pmid ORDER BY r.id DESC LIMIT 1
       ) req ON TRUE
       LEFT JOIN dbo.commerza_packages rpkg ON rpkg.id = req.package_id
       WHERE lower(COALESCE(pt.name, b.business_type, '')) IN ('service', 'services')
       ORDER BY pm.pmid DESC`
    ),
    db.query(
      DB,
      `SELECT r.*, pkg.code AS pkg_code, pkg.name AS pkg_name, pkg.price AS pkg_price, pkg.offer_price AS pkg_offer_price
       FROM dbo.commerza_member_package_requests r
       LEFT JOIN dbo.commerza_packages pkg ON pkg.id = r.package_id
       WHERE lower(r.business_type) IN ('service', 'services')
         AND r.status <> 'paying'
         AND (r.pmid IS NULL OR r.pmid = 0 OR NOT EXISTS (SELECT 1 FROM dbo.portal_master pm WHERE pm.pmid = r.pmid))
       ORDER BY r.id DESC`
    ),
  ]);

  const list = [];
  for (const r of partnerRows) {
    const expiresAt = r.sub_expires_at || r.req_expires_at || null;
    const startsAt = r.sub_starts_at || r.req_starts_at || null;
    const effectiveStatus = computeEffectiveStatus({
      requestStatus: r.req_status || '',
      shopActive: r.pm_active !== false,
      subStatus: r.sub_status || '',
      expiresAt,
    });
    list.push({
      personKey: `pm-${r.pmid}`,
      pmid: Number(r.pmid),
      requestId: r.req_id ? Number(r.req_id) : null,
      companyName: r.companyname || '',
      fullName: [r.fname, r.lname].filter(Boolean).join(' ').trim() || r.loginid || '',
      phone: r.mobileno || r.pl_phone || '',
      email: r.comemailid || r.pl_email || '',
      city: r.sd_city || r.pm_city || '',
      state: r.sd_state || r.pm_state || '',
      pincode: r.pincode || '',
      landmark: r.landmark || '',
      mapAddress: r.map_address || '',
      openingTime: r.opening_time || '',
      closingTime: r.closing_time || '',
      workingDays: r.working_days || '',
      shopLogoUrl: r.shop_logo_url || '',
      isVerified: Boolean(r.isverified),
      businessType: r.business_type || 'service',
      categoryId: r.cat_id ? Number(r.cat_id) : null,
      categoryName: r.cat_name || r.shop_category || '',
      categoryIcon: r.cat_icon || '',
      categoryImage: r.cat_image || '',
      packageId: r.sub_package_id ? Number(r.sub_package_id) : null,
      packageName: r.sub_package_name || '',
      packagePrice: r.resolved_pkg_price != null ? Number(r.resolved_pkg_price) : null,
      packageOfferPrice: r.resolved_pkg_offer_price != null ? Number(r.resolved_pkg_offer_price) : null,
      startsAt,
      expiresAt,
      effectiveStatus,
      bio: r.companydesc || '',
      serviceDetails: r.service_details_json && typeof r.service_details_json === 'object' ? r.service_details_json : {},
      profileApprovalStatus: r.profile_approval_status || 'pending',
      profileApprovalRemark: r.profile_approval_remark || '',
      profileReviewedAt: r.profile_reviewed_at || null,
      profileReviewedBy: r.profile_reviewed_by || '',
      bookingCount: Number(r.booking_count || 0),
      createdAt: r.pm_created_at || null,
    });
  }
  for (const r of requestOnlyRows) {
    const effectiveStatus = computeEffectiveStatus({
      requestStatus: r.status || '',
      shopActive: true,
      subStatus: '',
      expiresAt: r.expires_at,
    });
    list.push({
      personKey: `req-${r.id}`,
      pmid: null,
      requestId: Number(r.id),
      companyName: r.member_name || '',
      fullName: r.member_name || r.member_login || '',
      phone: r.member_mobile || '',
      email: r.member_email || '',
      city: '',
      state: '',
      pincode: '',
      landmark: '',
      mapAddress: '',
      openingTime: '',
      closingTime: '',
      workingDays: '',
      shopLogoUrl: '',
      isVerified: false,
      businessType: r.business_type || 'service',
      categoryId: null,
      categoryName: '',
      categoryIcon: '',
      categoryImage: '',
      packageId: r.package_id ? Number(r.package_id) : null,
      packageName: r.pkg_name || r.package_name || '',
      packagePrice: r.pkg_price != null ? Number(r.pkg_price) : (r.list_price != null ? Number(r.list_price) : null),
      packageOfferPrice: r.pkg_offer_price != null ? Number(r.pkg_offer_price) : null,
      startsAt: r.starts_at || null,
      expiresAt: r.expires_at || null,
      effectiveStatus,
      bookingCount: 0,
      createdAt: r.created_at || null,
    });
  }
  return list;
};

router.get('/api/admin/service-persons', ...guard, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const status = String(req.query.status || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim().toLowerCase();

  const [allPersons, categories] = await Promise.all([
    router.loadAllServicePersons(),
    db.query(
      DB,
      `SELECT id, name, icon_url, image_url, status::int AS status
       FROM dbo.commerza_service_categories
       ORDER BY status DESC, sort_order ASC, id ASC`
    ),
  ]);

  const counts = { all: allPersons.length, active: 0, pending: 0, expired: 0, suspended: 0, rejected: 0 };
  for (const p of allPersons) {
    if (p.effectiveStatus in counts) counts[p.effectiveStatus] += 1;
  }

  let filtered = allPersons;
  if (status !== 'all') filtered = filtered.filter((p) => p.effectiveStatus === status);
  if (search) {
    filtered = filtered.filter((p) =>
      String(p.companyName || '').toLowerCase().includes(search) ||
      String(p.fullName || '').toLowerCase().includes(search) ||
      String(p.phone || '').toLowerCase().includes(search) ||
      String(p.categoryName || '').toLowerCase().includes(search)
    );
  }

  const total = filtered.length;
  const pageRows = filtered.slice(offset, offset + limit);
  res.json({
    status: 'true',
    persons: pageRows,
    counts,
    categories,
    pagination: buildPagination(page, limit, total),
  });
}));

router.get('/api/admin/service-persons/:key', ...guard, asyncHandler(async (req, res) => {
  const key = String(req.params.key || '').trim();
  const allPersons = await router.loadAllServicePersons();
  let match = allPersons.find((p) => p.personKey.toLowerCase() === key.toLowerCase());
  if (!match && /^\d+$/.test(key)) {
    const num = Number(key);
    match = allPersons.find((p) => p.pmid === num) || allPersons.find((p) => p.requestId === num);
  }
  if (!match) {
    return res.status(404).json({ status: 'false', message: 'Service package person not found' });
  }
  res.json({ status: 'true', person: match });
}));

async function handleProfileReview(req, res, loader) {
  await ensureServiceProfessionalSchema();
  const key = String(req.params.key || '').trim();
  const decision = String(req.body?.decision || '').trim().toLowerCase();
  const remark = String(req.body?.remark || '').trim();
  if (!['approved', 'rejected', 'pending'].includes(decision)) {
    return res.status(400).json({ status: 'false', message: 'Decision must be approved, rejected, or pending.' });
  }

  const allPersons = await loader();
  let match = allPersons.find((p) => p.personKey.toLowerCase() === key.toLowerCase());
  if (!match && /^\d+$/.test(key)) {
    const num = Number(key);
    match = allPersons.find((p) => p.pmid === num) || allPersons.find((p) => p.requestId === num);
  }
  if (!match || !match.pmid) {
    return res.status(404).json({ status: 'false', message: 'Partner record not found or not yet activated.' });
  }

  const reviewer = req.user?.email || req.user?.loginId || 'Admin';
  await ensureOfferNotificationSchema(); // before the change: it marks providers approved until now as not new
  await db.query(
    DB,
    `INSERT INTO dbo.commerza_shop_details (
       pmid, profile_approval_status, profile_approval_remark, profile_reviewed_at, profile_reviewed_by, updated_at
     ) VALUES (
       @pmid, @decision, @remark, NOW(), @reviewer, NOW()
     )
     ON CONFLICT (pmid) DO UPDATE SET
       profile_approval_status = EXCLUDED.profile_approval_status,
       profile_approval_remark = EXCLUDED.profile_approval_remark,
       profile_reviewed_at = NOW(),
       profile_reviewed_by = EXCLUDED.profile_reviewed_by,
       updated_at = NOW()`,
    { pmid: match.pmid, decision, remark, reviewer }
  );

  if (decision === 'approved') announceProvider(match.pmid); // customers: a new professional or service, when both the profile and the package are active

  res.json({
    status: 'true',
    message: `Profile ${decision}.`,
    profileApprovalStatus: decision,
    profileApprovalRemark: remark,
  });
}

router.post('/api/admin/professional-persons/:key/review', ...guard, asyncHandler((req, res) =>
  handleProfileReview(req, res, loadAllProfessionalPersons)
));

router.post('/api/admin/service-persons/:key/review', ...guard, asyncHandler((req, res) =>
  handleProfileReview(req, res, router.loadAllServicePersons)
));

module.exports = router;
