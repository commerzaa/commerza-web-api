'use strict';
/**
 * Package coupons: admin creates a coupon code (Backoffice > Coupons) that takes a percentage or a fixed amount off
 * a business package purchase (src/modules/business-packages.js).
 *
 *   usage_type 'single'   -> max_uses = 1: the first purchase uses it up.
 *   usage_type 'multiple' -> max_uses = N: every purchase uses one; with 10 uses and 1 used, 9 are left.
 *
 * A coupon stops working by itself (no job needed) when any of these is true:
 *   - valid_until has passed            -> status 'expired'
 *   - used_count has reached max_uses   -> status 'used_up'
 *   - admin switched it off             -> status 'disabled'
 * Before valid_from it is 'scheduled'; otherwise it is 'valid'.
 *
 * A use is claimed in the same transaction that saves the package request, and given back (used_count - 1) when that
 * request is rejected, cancelled or its E-Wallet payment fails, so only purchases that go ahead count.
 */
const db = require('../db');

const DB = 'shopping';
const CODE_RE = /^[A-Z0-9_-]{3,30}$/;

let ready = null;
function ensureCouponSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_package_coupons (
        id SERIAL PRIMARY KEY,
        code VARCHAR(30) NOT NULL,
        description VARCHAR(300) NOT NULL DEFAULT '',
        discount_type VARCHAR(10) NOT NULL,            -- percent | amount
        discount_value NUMERIC(12,2) NOT NULL,
        max_discount NUMERIC(12,2),                    -- percent coupons: optional cap in rupees
        min_amount NUMERIC(12,2) NOT NULL DEFAULT 0,   -- payable amount needed before the coupon applies
        usage_type VARCHAR(10) NOT NULL,               -- single | multiple
        max_uses INTEGER NOT NULL,                     -- 1 for single
        used_count INTEGER NOT NULL DEFAULT 0,
        once_per_member BOOLEAN NOT NULL DEFAULT true,
        valid_from TIMESTAMPTZ NOT NULL,
        valid_until TIMESTAMPTZ NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_by VARCHAR(120) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT ck_coupon_uses CHECK (used_count >= 0 AND used_count <= max_uses)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_package_coupons_code ON dbo.commerza_package_coupons (upper(code));
      -- An earlier version put this index on the partner shop coupons table (dbo.commerza_coupons), whose codes are
      -- unique per shop only (pmid, code). Remove it so shops can again use the same code.
      DROP INDEX IF EXISTS dbo.uq_commerza_coupons_code;
      CREATE TABLE IF NOT EXISTS dbo.commerza_coupon_usages (
        id SERIAL PRIMARY KEY,
        coupon_id INTEGER NOT NULL,
        coupon_code VARCHAR(30) NOT NULL,
        request_id INTEGER NOT NULL,                   -- commerza_member_package_requests.id
        member_regno BIGINT NOT NULL,
        member_login VARCHAR(60) NOT NULL DEFAULT '',
        member_name VARCHAR(160) NOT NULL DEFAULT '',
        business_type VARCHAR(60) NOT NULL DEFAULT '',
        package_name VARCHAR(160) NOT NULL DEFAULT '',
        amount_before NUMERIC(12,2) NOT NULL DEFAULT 0,
        discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        amount_after NUMERIC(12,2) NOT NULL DEFAULT 0,
        status VARCHAR(12) NOT NULL DEFAULT 'used',    -- used | released (request rejected / cancelled / payment failed)
        release_reason VARCHAR(120) NOT NULL DEFAULT '',
        used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        released_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS ix_coupon_usages_coupon ON dbo.commerza_coupon_usages (coupon_id, id DESC);
      CREATE INDEX IF NOT EXISTS ix_coupon_usages_request ON dbo.commerza_coupon_usages (request_id);
    `).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      ready = null;
      throw e;
    });
  }
  return ready;
}

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const normCode = (v) => String(v || '').trim().toUpperCase();

/** SQL expression for a coupon's status (alias = table alias). */
function couponStatusSql(alias = 'c') {
  return `CASE
    WHEN NOT ${alias}.is_active THEN 'disabled'
    WHEN ${alias}.used_count >= ${alias}.max_uses THEN 'used_up'
    WHEN ${alias}.valid_until <= NOW() THEN 'expired'
    WHEN ${alias}.valid_from > NOW() THEN 'scheduled'
    ELSE 'valid' END`;
}

function couponStatus(c, now = new Date()) {
  if (!c.is_active) return 'disabled';
  if (Number(c.used_count) >= Number(c.max_uses)) return 'used_up';
  if (new Date(c.valid_until) <= now) return 'expired';
  if (new Date(c.valid_from) > now) return 'scheduled';
  return 'valid';
}

function couponOut(c) {
  const maxUses = Number(c.max_uses || 0);
  const used = Number(c.used_count || 0);
  return {
    id: Number(c.id),
    code: c.code,
    description: c.description || '',
    discountType: c.discount_type,
    discountValue: Number(c.discount_value || 0),
    maxDiscount: c.max_discount == null ? null : Number(c.max_discount),
    minAmount: Number(c.min_amount || 0),
    usageType: c.usage_type,
    maxUses,
    usedCount: used,
    remainingUses: Math.max(0, maxUses - used),
    oncePerMember: Boolean(c.once_per_member),
    validFrom: c.valid_from,
    validUntil: c.valid_until,
    isActive: Boolean(c.is_active),
    status: c.status || couponStatus(c),
    createdBy: c.created_by || '',
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

/** Discount the coupon gives on a payable amount (never more than the amount). */
function discountFor(c, amount) {
  const base = round2(amount);
  if (!(base > 0)) return 0;
  let d = c.discount_type === 'percent'
    ? round2(base * Number(c.discount_value) / 100)
    : round2(Number(c.discount_value));
  if (c.discount_type === 'percent' && c.max_discount != null && Number(c.max_discount) > 0) {
    d = Math.min(d, round2(c.max_discount));
  }
  return Math.min(d, base);
}

const STATUS_MESSAGES = {
  disabled: 'This coupon is not active.',
  used_up: 'This coupon has been fully used.',
  expired: 'This coupon has expired.',
  scheduled: 'This coupon is not valid yet.',
};

/**
 * Why the coupon cannot be used on this amount by this member, or '' when it can.
 * `runner` is a transaction (t) or null for the pool.
 */
async function couponProblem(c, amount, memberRegno, runner = null) {
  if (!c) return 'Coupon code not found.';
  const status = couponStatus(c);
  if (status !== 'valid') return STATUS_MESSAGES[status];
  if (!(round2(amount) > 0)) return 'Nothing to pay on this package, so a coupon cannot be applied.';
  if (Number(c.min_amount) > 0 && round2(amount) < Number(c.min_amount)) {
    return `This coupon needs a payable amount of at least ₹${Number(c.min_amount).toLocaleString('en-IN')}.`;
  }
  if (c.once_per_member && memberRegno) {
    const sql = `SELECT 1 FROM dbo.commerza_coupon_usages WHERE coupon_id = @id AND member_regno = @regno AND status = 'used' LIMIT 1`;
    const p = { id: Number(c.id), regno: Number(memberRegno) };
    const usedBefore = runner ? await runner.scalar(sql, p) : await db.scalar(DB, sql, p);
    if (usedBefore) return 'This coupon has already been used for this member.';
  }
  return '';
}

async function findCouponByCode(code, runner = null, lock = false) {
  const sql = `SELECT * FROM dbo.commerza_package_coupons WHERE upper(code) = @code LIMIT 1${lock ? ' FOR UPDATE' : ''}`;
  const p = { code: normCode(code) };
  return runner ? runner.queryOne(sql, p) : db.queryOne(DB, sql, p);
}

/** Preview for the member portal: { coupon, discount, payable } or { error }. Does not use the coupon. */
async function previewCoupon(code, amount, memberRegno) {
  await ensureCouponSchema();
  if (!normCode(code)) return { error: 'Enter a coupon code.' };
  const c = await findCouponByCode(code);
  const problem = await couponProblem(c, amount, memberRegno);
  if (problem) return { error: problem };
  const discount = discountFor(c, amount);
  return { coupon: couponOut(c), discount, payable: round2(amount - discount) };
}

/**
 * Inside a transaction: lock the coupon, check it, and use one of its uses.
 * Returns { coupon, discount } or { error }. Call recordCouponUsage after the request row exists.
 */
async function claimCoupon(t, code, amount, memberRegno) {
  const c = await findCouponByCode(code, t, true);
  const problem = await couponProblem(c, amount, memberRegno, t);
  if (problem) return { error: problem };
  const discount = discountFor(c, amount);
  await t.exec(
    'UPDATE dbo.commerza_package_coupons SET used_count = used_count + 1, updated_at = NOW() WHERE id = @id',
    { id: Number(c.id) }
  );
  return { coupon: c, discount };
}

async function recordCouponUsage(t, coupon, request, amountBefore, discount) {
  await t.exec(
    `INSERT INTO dbo.commerza_coupon_usages (
       coupon_id, coupon_code, request_id, member_regno, member_login, member_name,
       business_type, package_name, amount_before, discount_amount, amount_after
     ) VALUES (@cid, @code, @rid, @regno, @login, @name, @type, @pkg, @before, @disc, @after)`,
    {
      cid: Number(coupon.id), code: coupon.code, rid: Number(request.id),
      regno: Number(request.member_regno), login: request.member_login || '', name: request.member_name || '',
      type: request.business_type || '', pkg: request.package_name || '',
      before: round2(amountBefore), disc: round2(discount), after: round2(request.amount),
    }
  );
}

/** Gives the coupon use of a request back (rejected / cancelled / payment failed). Safe to call more than once. */
async function releaseCouponForRequest(requestId, reason) {
  await ensureCouponSchema();
  return db.tx(DB, async (t) => {
    const rows = await t.query(
      `UPDATE dbo.commerza_coupon_usages
       SET status = 'released', release_reason = @reason, released_at = NOW()
       WHERE request_id = @rid AND status = 'used'
       RETURNING coupon_id`,
      { rid: Number(requestId), reason: String(reason || '').slice(0, 120) }
    );
    for (const r of rows) {
      await t.exec(
        'UPDATE dbo.commerza_package_coupons SET used_count = GREATEST(used_count - 1, 0), updated_at = NOW() WHERE id = @id',
        { id: Number(r.coupon_id) }
      );
    }
    return rows.length;
  });
}

module.exports = {
  CODE_RE,
  ensureCouponSchema,
  couponStatusSql,
  couponStatus,
  couponOut,
  discountFor,
  normCode,
  round2,
  findCouponByCode,
  previewCoupon,
  claimCoupon,
  recordCouponUsage,
  releaseCouponForRequest,
};
