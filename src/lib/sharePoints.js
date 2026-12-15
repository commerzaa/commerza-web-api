'use strict';
/**
 * Share cashback points (CP).
 *
 * A seller sets `cashback_points` on each variant (commerza_product_meta, default 0). The share icon in the partner
 * Product List copies the product's storefront link with the seller's code (?sref=CMZ-SP-<pmid>-<signature>). When
 * someone orders that product through the link, the seller who added it earns cashback_points x quantity: recorded as
 * pending when the order is placed, credited once the order is delivered and paid (same rule as the member referral
 * cashback). A seller's code counts only on that seller's own products.
 */
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');

const DB = 'shopping';
const MAX_POINTS = 1000000;

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Reads the optional "cashback points" a seller enters on a variant. Empty means 0 (or `emptyAs` when updating, so
 * the stored value is kept). Anything given must be a number from 0 up to 1,000,000 with at most 2 decimals.
 */
function parseCashbackPoints(raw, { emptyAs = 0, label = 'Cashback points' } = {}) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return emptyAs;
  if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') throw httpError(`${label} must be a number`);
  const text = String(raw).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw httpError(`${label} must be a number of 0 or more (up to 2 decimals)`);
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n > MAX_POINTS) throw httpError(`${label} cannot be more than ${MAX_POINTS}`);
  return n;
}

const sign = (pmid) => crypto.createHmac('sha256', config.jwt.secret)
  .update(`partner-share:${pmid}`).digest('base64url').slice(0, 22);

/** The share code a seller's product links carry (their own products only). */
function makePartnerShareCode(pmid) {
  const n = Number(pmid);
  if (!Number.isInteger(n) || n <= 0) return '';
  return `CMZ-SP-${n}-${sign(n)}`;
}

/** The seller's pmid for a valid share code, or null for anything forged or malformed. */
function parseShareCode(code) {
  const match = /^CMZ-SP-(\d+)-([A-Za-z0-9_-]{22})$/.exec(String(code || '').trim());
  if (!match) return null;
  const pmid = Number(match[1]);
  const expected = Buffer.from(sign(pmid));
  const given = Buffer.from(match[2]);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return pmid;
}

/** Storefront address used in share links (SHOPPING_SITE_URL / STOREFRONT_URL, else https://commerzaa.com). */
function storefrontBaseUrl() {
  const configured = String(process.env.STOREFRONT_URL || config.app?.ShoppingSite || '').trim().replace(/\/+$/, '');
  return configured || 'https://commerzaa.com';
}

function productShareUrl(sprid, code) {
  const url = `${storefrontBaseUrl()}/product/${encodeURIComponent(String(sprid))}`;
  return code ? `${url}?sref=${encodeURIComponent(code)}` : url;
}

/**
 * Valid seller codes from the cart, keyed by sprid ({ sprid|id, shareRef }) → pmid. A code counts only on that
 * seller's own products.
 */
async function shareRefsFromItems(items) {
  const bySprid = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const sprid = parseInt(it?.sprid || it?.id || 0, 10) || 0;
    const pmid = parseShareCode(it?.shareRef);
    if (sprid && pmid && !bySprid.has(sprid)) bySprid.set(sprid, pmid);
  }
  if (bySprid.size === 0) return bySprid;
  const owners = await db.query(DB,
    `SELECT sp.sprid, mp.companyid FROM dbo.ims_subproduct sp JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
      WHERE sp.sprid = ANY(@sprids::bigint[])`, { sprids: [...bySprid.keys()] });
  const ownerBySprid = new Map(owners.map((r) => [Number(r.sprid), Number(r.companyid)]));
  for (const [sprid, pmid] of bySprid) {
    if (ownerBySprid.get(sprid) !== pmid) bySprid.delete(sprid);
  }
  return bySprid;
}

/**
 * Records pending share points for one placed order. `items` are the order's stored items ({ sprid, quantity, name }).
 * Returns the total points recorded.
 */
async function recordOrderSharePoints({ orderId, buyerClid, items, sharersBySprid }) {
  if (!orderId || !sharersBySprid || sharersBySprid.size === 0) return 0;
  const lines = (items || []).filter((it) => sharersBySprid.has(Number(it.sprid)));
  if (lines.length === 0) return 0;
  const metaRows = await db.query(DB,
    'SELECT sprid, cashback_points FROM dbo.commerza_product_meta WHERE sprid = ANY(@sprids::bigint[])',
    { sprids: lines.map((it) => Number(it.sprid)) });
  const cpBySprid = new Map(metaRows.map((r) => [Number(r.sprid), Number(r.cashback_points || 0)]));
  let total = 0;
  for (const it of lines) {
    const sprid = Number(it.sprid);
    const perUnit = cpBySprid.get(sprid) || 0;
    const qty = Math.max(1, parseInt(it.quantity || it.qty || 1, 10) || 1);
    const points = Number((perUnit * qty).toFixed(2));
    if (points <= 0) continue;
    await db.exec(DB,
      `INSERT INTO dbo.commerza_share_points
         (sharer_pmid, buyer_clid, order_id, sprid, product_title, quantity, points_per_unit, points, status)
       VALUES (@pmid, @buyer, @orderId, @sprid, @title, @qty, @perUnit, @points, 'pending')
       ON CONFLICT (order_id, sprid) DO NOTHING`,
      {
        pmid: sharersBySprid.get(sprid),
        buyer: buyerClid || null, orderId, sprid,
        title: String(it.name || it.title || '').slice(0, 300), qty, perUnit, points,
      });
    total += points;
  }
  return Number(total.toFixed(2));
}

/**
 * Credits an order's pending share points once it is delivered and paid; reverses them if it was cancelled.
 * Safe to call more than once.
 */
async function settleOrderSharePoints(orderId) {
  const order = await db.queryOne(DB,
    'SELECT id, payment_status, fulfillment_status FROM dbo.commerza_orders WHERE id = @id', { id: orderId });
  if (!order) return;
  const fulfilment = String(order.fulfillment_status || '').toLowerCase();
  const payment = String(order.payment_status || '').toLowerCase();
  if (fulfilment === 'cancelled') {
    await db.exec(DB,
      "UPDATE dbo.commerza_share_points SET status = 'reversed' WHERE order_id = @id AND status = 'pending'", { id: order.id });
    return;
  }
  if (fulfilment !== 'delivered' || !['paid', 'cod_paid'].includes(payment)) return;
  await db.exec(DB,
    `UPDATE dbo.commerza_share_points SET status = 'credited', credited_at = NOW()
      WHERE order_id = @id AND status = 'pending'`, { id: order.id });
}

/** A seller's share points (sales of their products through their own links): credited, pending, recent history. */
async function partnerSharePoints(pmid, { limit = 50 } = {}) {
  const id = Number(pmid);
  const where = 'sp.sharer_pmid = @id';
  const totals = await db.queryOne(DB,
    `SELECT COALESCE(SUM(sp.points) FILTER (WHERE sp.status = 'credited'), 0)::numeric(14,2) AS credited,
            COALESCE(SUM(sp.points) FILTER (WHERE sp.status = 'pending' AND o.fulfillment_status <> 'cancelled'), 0)::numeric(14,2) AS pending
       FROM dbo.commerza_share_points sp
       JOIN dbo.commerza_orders o ON o.id = sp.order_id
      WHERE ${where}`, { id });
  const rows = await db.query(DB,
    `SELECT sp.id, sp.order_id, o.order_number, o.customer_name, o.customer_phone, sp.sprid, sp.product_title, sp.quantity, sp.points_per_unit,
            sp.points,
            CASE WHEN sp.status = 'pending' AND o.fulfillment_status = 'cancelled' THEN 'reversed' ELSE sp.status END AS status,
            sp.created_at, sp.credited_at, o.updated_at AS order_updated_at
       FROM dbo.commerza_share_points sp
       JOIN dbo.commerza_orders o ON o.id = sp.order_id
      WHERE ${where}
      ORDER BY sp.id DESC
      LIMIT @limit`, { id, limit: Math.min(500, Math.max(1, Number(limit) || 50)) });
  return {
    balance: Number(totals?.credited || 0),
    pending: Number(totals?.pending || 0),
    history: rows.map((r) => ({
      id: r.id,
      orderNumber: r.order_number,
      buyerName: r.customer_name || '',
      buyerPhone: r.customer_phone || '',
      sprid: Number(r.sprid),
      productTitle: r.product_title,
      quantity: Number(r.quantity),
      pointsPerUnit: Number(r.points_per_unit),
      points: Number(r.points),
      status: r.status,
      createdAt: r.created_at,
      creditedAt: r.credited_at,
      orderUpdatedAt: r.order_updated_at,
    })),
  };
}

module.exports = {
  parseCashbackPoints,
  makePartnerShareCode,
  parseShareCode,
  storefrontBaseUrl,
  productShareUrl,
  shareRefsFromItems,
  recordOrderSharePoints,
  settleOrderSharePoints,
  partnerSharePoints,
};
