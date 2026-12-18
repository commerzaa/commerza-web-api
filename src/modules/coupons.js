'use strict';
/**
 * Package coupons (see src/lib/packageCoupons.js).
 *
 * Admin (backoffice token)
 *   GET   /api/admin/package-coupons?status=valid|scheduled|expired|used_up|disabled|ended|all&search=&page=&limit=
 *   POST  /api/admin/package-coupons            { code, description, discountType: percent|amount, discountValue, maxDiscount?,
 *                                         minAmount?, usageType: single|multiple, maxUses, oncePerMember, validFrom,
 *                                         validUntil, isActive }
 *   PUT   /api/admin/package-coupons/:id        same fields (code can change only while the coupon is unused)
 *   GET   /api/admin/package-coupon-usages?couponId=&status=&search=&page=&limit=
 *
 * Member (member token)
 *   GET   /api/member/coupons/check?code=&amount=   preview the discount; the purchase applies it again on the server
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { checkText, checkNumber, firstError } = require('../lib/validators');
const C = require('../lib/packageCoupons');

const router = express.Router();
const DB = 'shopping';
const adminGuard = [auth, requireType('admin'), adminAccess];
const memberGuard = [auth, requireType('member')];

const bad = (res, message) => res.status(400).json({ status: 'false', message });
const STATUSES = ['valid', 'scheduled', 'expired', 'used_up', 'disabled'];

function parseDate(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Validates the admin form. `current` is the saved coupon when editing. Returns { values } or { error }. */
function readCoupon(b, current = null) {
  const code = C.normCode(b.code ?? current?.code);
  const discountType = String(b.discountType ?? current?.discount_type ?? '').toLowerCase();
  const usageType = String(b.usageType ?? current?.usage_type ?? '').toLowerCase();
  const discountValue = Number(b.discountValue ?? current?.discount_value);
  const rawMax = b.maxDiscount !== undefined ? b.maxDiscount : current?.max_discount;
  const maxDiscount = rawMax === null || rawMax === undefined || String(rawMax).trim() === '' ? null : Number(rawMax);
  const minAmount = Number(b.minAmount ?? current?.min_amount ?? 0);
  const maxUses = usageType === 'single' ? 1 : Number(b.maxUses ?? current?.max_uses);
  const validFrom = b.validFrom !== undefined ? parseDate(b.validFrom) : (current ? new Date(current.valid_from) : new Date());
  const validUntil = b.validUntil !== undefined ? parseDate(b.validUntil) : (current ? new Date(current.valid_until) : null);
  const description = String(b.description ?? current?.description ?? '').trim();

  const error = firstError([
    C.CODE_RE.test(code) ? null : 'Coupon code must be 3 to 30 characters: letters, numbers, - or _',
    ['percent', 'amount'].includes(discountType) ? null : 'Choose a discount type: percentage or amount',
    discountType === 'percent'
      ? checkNumber(discountValue, 'Discount percentage', { required: true, min: 0.01, max: 100 })
      : checkNumber(discountValue, 'Discount amount', { required: true, min: 1, max: 10000000 }),
    maxDiscount !== null && discountType === 'percent'
      ? checkNumber(maxDiscount, 'Maximum discount', { required: true, min: 1, max: 10000000 }) : null,
    checkNumber(minAmount, 'Minimum amount', { required: false, min: 0, max: 10000000 }),
    ['single', 'multiple'].includes(usageType) ? null : 'Choose single use or multiple use',
    usageType === 'multiple' && !(Number.isInteger(maxUses) && maxUses >= 2 && maxUses <= 1000000)
      ? 'Number of uses must be a whole number from 2 to 1000000' : null,
    current && maxUses < Number(current.used_count)
      ? `This coupon has already been used ${current.used_count} times, so the number of uses cannot be less than that` : null,
    validFrom === undefined || validFrom === null ? 'Enter a valid start date and time' : null,
    validUntil === undefined || validUntil === null ? 'Enter a valid end date and time' : null,
    validFrom && validUntil && validUntil <= validFrom ? 'The end date must be after the start date' : null,
    checkText(description, 'Description', { required: false, max: 300 }),
  ]);
  if (error) return { error };
  return {
    values: {
      code,
      description,
      discountType,
      discountValue: C.round2(discountValue),
      maxDiscount: discountType === 'percent' && maxDiscount !== null ? C.round2(maxDiscount) : null,
      minAmount: C.round2(minAmount),
      usageType,
      maxUses,
      oncePerMember: b.oncePerMember !== undefined ? Boolean(b.oncePerMember) : (current ? Boolean(current.once_per_member) : true),
      validFrom,
      validUntil,
      isActive: b.isActive !== undefined ? Boolean(b.isActive) : (current ? Boolean(current.is_active) : true),
    },
  };
}

function duplicateCode(res, e, code) {
  if (e && e.code === '23505') return res.status(409).json({ status: 'false', message: `Coupon code ${code} already exists` });
  throw e;
}

// ---- Admin ----------------------------------------------------------------------------------------------------

router.get('/api/admin/package-coupons', ...adminGuard, asyncHandler(async (req, res) => {
  await C.ensureCouponSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const status = String(req.query.status || 'all').toLowerCase();
  const search = String(req.query.search || '').trim();
  const statusSql = C.couponStatusSql('c');
  const where = [];
  const params = { limit, offset };
  if (STATUSES.includes(status)) { where.push(`(${statusSql}) = @status`); params.status = status; }
  // "ended": every coupon that can no longer be used (expired, used up or switched off).
  if (status === 'ended') where.push(`(${statusSql}) IN ('expired', 'used_up', 'disabled')`);
  if (search) { where.push('(c.code ILIKE @q OR c.description ILIKE @q)'); params.q = `%${search}%`; }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [total, rows, counts] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_package_coupons c ${whereSql}`, params),
    db.query(
      DB,
      `SELECT c.*, ${statusSql} AS status FROM dbo.commerza_package_coupons c ${whereSql}
       ORDER BY c.id DESC LIMIT @limit OFFSET @offset`,
      params
    ),
    db.query(DB, `SELECT ${statusSql} AS status, COUNT(*)::int AS n FROM dbo.commerza_package_coupons c GROUP BY 1`),
  ]);
  const summary = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of counts) summary[r.status] = Number(r.n);
  res.json({
    status: 'true',
    coupons: rows.map(C.couponOut),
    summary: { ...summary, ended: summary.expired + summary.used_up + summary.disabled },
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/admin/package-coupons', ...adminGuard, asyncHandler(async (req, res) => {
  await C.ensureCouponSchema();
  const { values: v, error } = readCoupon(req.body || {});
  if (error) return bad(res, error);
  try {
    const row = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_package_coupons (
         code, description, discount_type, discount_value, max_discount, min_amount,
         usage_type, max_uses, once_per_member, valid_from, valid_until, is_active, created_by
       ) VALUES (
         @code, @description, @dtype, @dvalue, @maxDisc, @minAmt,
         @utype, @maxUses, @once, @from, @until, @active, @by
       ) RETURNING *`,
      {
        code: v.code, description: v.description, dtype: v.discountType, dvalue: v.discountValue,
        maxDisc: v.maxDiscount, minAmt: v.minAmount, utype: v.usageType, maxUses: v.maxUses,
        once: v.oncePerMember, from: v.validFrom, until: v.validUntil, active: v.isActive,
        by: String(req.user.userName || 'admin').slice(0, 120),
      }
    );
    res.status(201).json({ status: 'true', message: `Coupon ${row.code} created`, coupon: C.couponOut(row) });
  } catch (e) {
    return duplicateCode(res, e, v.code);
  }
}));

router.put('/api/admin/package-coupons/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await C.ensureCouponSchema();
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  try {
    const result = await db.tx(DB, async (t) => {
      const current = await t.queryOne('SELECT * FROM dbo.commerza_package_coupons WHERE id = @id FOR UPDATE', { id });
      if (!current) return { notFound: true };
      const { values: v, error } = readCoupon(b, current);
      if (error) return { error };
      if (v.code !== C.normCode(current.code) && Number(current.used_count) > 0) {
        return { error: 'The code of a coupon that has been used cannot be changed' };
      }
      const row = await t.queryOne(
        `UPDATE dbo.commerza_package_coupons SET
           code = @code, description = @description, discount_type = @dtype, discount_value = @dvalue,
           max_discount = @maxDisc, min_amount = @minAmt, usage_type = @utype, max_uses = @maxUses,
           once_per_member = @once, valid_from = @from, valid_until = @until, is_active = @active, updated_at = NOW()
         WHERE id = @id RETURNING *`,
        {
          id, code: v.code, description: v.description, dtype: v.discountType, dvalue: v.discountValue,
          maxDisc: v.maxDiscount, minAmt: v.minAmount, utype: v.usageType, maxUses: v.maxUses,
          once: v.oncePerMember, from: v.validFrom, until: v.validUntil, active: v.isActive,
        }
      );
      return { row, code: v.code };
    });
    if (result.notFound) return res.status(404).json({ status: 'false', message: 'Coupon not found' });
    if (result.error) return bad(res, result.error);
    res.json({ status: 'true', message: `Coupon ${result.row.code} saved`, coupon: C.couponOut(result.row) });
  } catch (e) {
    return duplicateCode(res, e, C.normCode(b.code));
  }
}));

router.get('/api/admin/package-coupon-usages', ...adminGuard, asyncHandler(async (req, res) => {
  await C.ensureCouponSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const where = [];
  const params = { limit, offset };
  const couponId = parseInt(req.query.couponId, 10);
  if (couponId > 0) { where.push('u.coupon_id = @cid'); params.cid = couponId; }
  const status = String(req.query.status || '').toLowerCase();
  if (['used', 'released'].includes(status)) { where.push('u.status = @status'); params.status = status; }
  const search = String(req.query.search || '').trim();
  if (search) {
    where.push('(u.coupon_code ILIKE @q OR u.member_login ILIKE @q OR u.member_name ILIKE @q OR u.package_name ILIKE @q)');
    params.q = `%${search}%`;
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [total, rows, totals] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int FROM dbo.commerza_coupon_usages u ${whereSql}`, params),
    db.query(
      DB,
      `SELECT u.*, r.status AS request_status
       FROM dbo.commerza_coupon_usages u
       LEFT JOIN dbo.commerza_member_package_requests r ON r.id = u.request_id
       ${whereSql}
       ORDER BY u.id DESC LIMIT @limit OFFSET @offset`,
      params
    ),
    db.queryOne(
      DB,
      `SELECT COUNT(*) FILTER (WHERE u.status = 'used')::int AS used,
              COALESCE(SUM(u.discount_amount) FILTER (WHERE u.status = 'used'), 0)::numeric(14,2) AS discount
       FROM dbo.commerza_coupon_usages u ${whereSql}`,
      params
    ),
  ]);
  res.json({
    status: 'true',
    usages: rows.map((u) => ({
      id: Number(u.id),
      couponId: Number(u.coupon_id),
      couponCode: u.coupon_code,
      requestId: Number(u.request_id),
      requestStatus: u.request_status || '',
      memberLogin: u.member_login || '',
      memberName: u.member_name || '',
      businessType: u.business_type || '',
      packageName: u.package_name || '',
      amountBefore: Number(u.amount_before || 0),
      discountAmount: Number(u.discount_amount || 0),
      amountAfter: Number(u.amount_after || 0),
      status: u.status,
      releaseReason: u.release_reason || '',
      usedAt: u.used_at,
      releasedAt: u.released_at,
    })),
    totals: { used: Number(totals?.used || 0), discount: Number(totals?.discount || 0) },
    pagination: buildPagination(page, limit, total),
  });
}));

// ---- Member ---------------------------------------------------------------------------------------------------

router.get('/api/member/coupons/check', ...memberGuard, asyncHandler(async (req, res) => {
  const amount = Number(req.query.amount);
  if (!(amount >= 0)) return bad(res, 'Choose a package first');
  const out = await C.previewCoupon(req.query.code, amount, Number(req.user.plid));
  if (out.error) return bad(res, out.error);
  res.json({
    status: 'true',
    code: out.coupon.code,
    discountType: out.coupon.discountType,
    discountValue: out.coupon.discountValue,
    discount: out.discount,
    payable: out.payable,
    message: `Coupon ${out.coupon.code} applied: you save ₹${out.discount.toLocaleString('en-IN')}.`,
  });
}));

module.exports = router;
