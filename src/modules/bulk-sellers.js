'use strict';
/**
 * Admin → Bulk Sellers (backoffice BulkSellersPage).
 *
 * Registrations: a member becomes a Bulk Seller by buying a "Bulk Sellers" business package (Member Portal), which is
 * a row in dbo.commerza_member_package_requests (see src/lib/businessPackages.js). This lists those rows with the
 * member's town; approve / reject run the normal package approval (src/modules/business-packages.js).
 *
 * Bulk Products: the Bulk Product List approved Bulk Sellers see in their panel = seller products whose bulk details
 * admin approved in Bulk Seller Requests (read-only here; approve / reject there).
 *
 * Admin (backoffice token)
 *   GET    /api/admin/bulk-sellers?status=&search=&page=&limit=
 *   POST   /api/admin/bulk-sellers/:id/approve   (business-packages.js) { packageId?, paymentMode, amount, referenceNo, paidOn, notes }
 *   POST   /api/admin/bulk-sellers/:id/reject    (business-packages.js) { reason }
 *   GET    /api/admin/bulk-products?search=
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { ensureBusinessPackageSchema } = require('../lib/businessPackages');
const { bulkItems, bulkItemOut } = require('../lib/bulkListings');
const { shopLogoSql } = require('../lib/shopLogo');

const router = express.Router();
const DB = 'shopping';
const adminGuard = [auth, requireType('admin'), adminAccess];
const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const BULK_TYPE = "lower(r.business_type) LIKE 'bulk%'";

// ----------------------------------------------------------------------------- Registrations

router.get('/api/admin/bulk-sellers', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureBusinessPackageSchema();
  const { page, limit, offset } = parsePagination(req.query, 50, 200);
  const status = String(req.query.status || '').toLowerCase();
  const search = text(req.query.search, 100);
  const where = [BULK_TYPE, "r.status <> 'paying'"];
  const params = { limit, offset };
  if (STATUSES.includes(status)) { where.push('r.status = @status'); params.status = status; }
  if (search) {
    where.push('(r.member_login ILIKE @like OR r.member_name ILIKE @like OR r.member_mobile ILIKE @like OR r.member_email ILIKE @like)');
    params.like = `%${search}%`;
  }
  const whereSql = where.join(' AND ');
  const [rows, total, counts] = await Promise.all([
    db.query(DB, `SELECT r.*, ${shopLogoSql('r.pmid')} AS shop_logo FROM dbo.commerza_member_package_requests r WHERE ${whereSql} ORDER BY r.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_member_package_requests r WHERE ${whereSql}`, params),
    db.query(DB, `SELECT r.status, COUNT(*)::int AS n FROM dbo.commerza_member_package_requests r WHERE ${BULK_TYPE} AND r.status <> 'paying' GROUP BY r.status`),
  ]);

  // Town comes from the member's profile (affiliate database).
  const regnos = [...new Set(rows.map((r) => Number(r.member_regno)).filter(Boolean))];
  const towns = new Map();
  if (regnos.length) {
    const members = await db.query(
      'affiliate',
      'SELECT regno, cityname, statename FROM dbo.member_master WHERE regno = ANY(@regnos::bigint[])',
      { regnos }
    );
    members.forEach((m) => towns.set(Number(m.regno), m));
  }

  res.json({
    status: 'true',
    sellers: rows.map((r) => {
      const town = towns.get(Number(r.member_regno)) || {};
      const paid = r.payment_status === 'paid';
      return {
        id: Number(r.id),
        pmid: r.pmid == null ? 0 : Number(r.pmid),
        memberRegno: Number(r.member_regno),
        companyName: r.member_name || '',
        shopLogo: r.shop_logo || '',
        loginId: r.member_login || '',
        email: r.member_email || '',
        phone: r.member_mobile || '',
        stateName: town.statename || '',
        cityName: town.cityname || '',
        status: r.status,
        rejectReason: r.reject_reason || '',
        createdAt: r.created_at,
        expiresAt: r.expires_at || null,
        paymentMode: r.payment_mode,
        paidAmount: paid ? Number(r.amount || 0) : null,
        requestedPackageId: Number(r.package_id) || null,
        requestedPackageName: r.package_name || '',
        amount: Number(r.amount || 0),
      };
    }),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
    pagination: buildPagination(page, limit, Number(total || 0)),
  });
}));

// ----------------------------------------------------------------------------- Bulk Products

router.get('/api/admin/bulk-products', ...adminGuard, asyncHandler(async (req, res) => {
  const { rows, total } = await bulkItems({ search: text(req.query.search, 100) });
  res.json({ status: 'true', products: rows.map(bulkItemOut), total });
}));

module.exports = router;
