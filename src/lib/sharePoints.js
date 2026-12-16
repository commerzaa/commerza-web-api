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
/** 1 cashback point is worth Rs 1 when converted. */
const CP_TO_RUPEE = 1;
const CONVERT_DESTINATIONS = ['ewallet', 'commission'];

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

/** Cashback points per unit cannot be more than the variant's MRP. */
function assertCashbackWithinMrp(points, mrp, label = 'Cashback points') {
  const m = Number(mrp);
  if (Number.isFinite(m) && Number(points) > m) throw httpError(`${label} cannot be more than the MRP (${m})`);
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
  const used = await db.queryOne(DB,
    `SELECT COALESCE(SUM(points) FILTER (WHERE status <> 'failed'), 0)::numeric(14,2) AS used
       FROM dbo.commerza_share_point_conversions WHERE sharer_pmid = @id`, { id });
  const conversions = await db.query(DB,
    `SELECT id, points, amount, destination, status, created_at, completed_at
       FROM dbo.commerza_share_point_conversions WHERE sharer_pmid = @id ORDER BY id DESC LIMIT 100`, { id });
  const credited = Number(totals?.credited || 0);
  const converted = Number(used?.used || 0);
  return {
    // credited = all CP ever credited; balance = what can still be converted
    credited,
    converted,
    balance: Number(Math.max(0, credited - converted).toFixed(2)),
    rupeePerPoint: CP_TO_RUPEE,
    pending: Number(totals?.pending || 0),
    conversions: conversions.map((c) => ({
      id: c.id,
      points: Number(c.points),
      amount: Number(c.amount),
      destination: c.destination,
      status: c.status,
      createdAt: c.created_at,
      completedAt: c.completed_at,
    })),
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

/**
 * Converts a seller's available share CP into money (1 CP = Rs 1) in the wallet of the member linked to the shop:
 *   ewallet    -> member E-Wallet (member_performance.available_fund), usable for packages and transfers
 *   commission -> member Commission Wallet, which the member can withdraw to a verified bank account
 * The CP is reserved first (shopping DB, locked per seller), then the wallet is credited (affiliate DB); if the credit
 * fails the reservation is marked failed so the CP becomes available again.
 */
async function convertSharePoints({ pmid, regno, points, destination }) {
  const sellerId = Number(pmid);
  const memberRegno = Number(regno);
  if (!(memberRegno > 0)) throw httpError('No member account is linked to this shop, so CP cannot be converted.');
  if (!CONVERT_DESTINATIONS.includes(destination)) throw httpError('Choose where to convert: E-Wallet or Commission Wallet.');
  const text = String(points ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text) || !(Number(text) > 0)) throw httpError('Enter the CP to convert: a number more than 0 (up to 2 decimals).');
  const pts = Number(text);
  const amount = Number((pts * CP_TO_RUPEE).toFixed(2));

  const conversion = await db.tx(DB, async (t) => {
    await t.query("SELECT pg_advisory_xact_lock(hashtext('share_points_convert'), @id::int)", { id: sellerId });
    const row = await t.queryOne(
      `SELECT (SELECT COALESCE(SUM(points), 0) FROM dbo.commerza_share_points WHERE sharer_pmid = @id AND status = 'credited')
            - (SELECT COALESCE(SUM(points), 0) FROM dbo.commerza_share_point_conversions WHERE sharer_pmid = @id AND status <> 'failed')
            AS available`, { id: sellerId });
    const available = Number(Number(row?.available || 0).toFixed(2));
    if (pts > available) throw httpError(`You have only ${available} CP available to convert.`);
    return t.queryOne(
      `INSERT INTO dbo.commerza_share_point_conversions (sharer_pmid, member_regno, points, amount, destination)
       VALUES (@id, @regno, @pts, @amount, @dest) RETURNING id`,
      { id: sellerId, regno: memberRegno, pts, amount, dest: destination });
  });

  try {
    // required here to keep module load order simple (cashbackSplit is not needed by the rest of this file)
    const { creditMemberIncomeWallet, insertMoneyStatement } = require('./cashbackSplit');
    await db.tx('affiliate', async (tAff) => {
      const member = await tAff.queryOne('SELECT regno, loginid FROM dbo.member_master WHERE regno = @r LIMIT 1', { r: memberRegno });
      if (!member) throw httpError('The linked member account was not found.');
      const remarks = `Share CP converted: ${pts} CP = Rs ${amount.toFixed(2)} (conversion #${conversion.id})`;
      if (destination === 'commission') {
        const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
          regno: memberRegno, loginid: member.loginid, gross: amount, adminCharge: 0, tds: 0, net: amount,
        });
        await insertMoneyStatement(tAff, { regno: memberRegno, crAmount: amount, oldBal, balance: newBal, remarks, refNo: `SCP-${conversion.id}` });
      } else {
        const n = await tAff.exec(
          `UPDATE dbo.member_performance
              SET available_fund = COALESCE(available_fund, 0) + @amt, credited_fund = COALESCE(credited_fund, 0) + @amt
            WHERE regno = @r`, { r: memberRegno, amt: amount });
        if (!n) {
          await tAff.exec(
            'INSERT INTO dbo.member_performance (regno, loginid, available_fund, credited_fund) VALUES (@r, @l, @amt, @amt)',
            { r: memberRegno, l: member.loginid || '', amt: amount });
        }
      }
    });
  } catch (e) {
    await db.exec(DB,
      "UPDATE dbo.commerza_share_point_conversions SET status = 'failed', error = @err WHERE id = @cid",
      { cid: conversion.id, err: String(e.message || e).slice(0, 500) }).catch(() => {});
    throw e.status ? e : httpError('Could not credit the wallet. Your CP was not used; please try again.', 500);
  }
  await db.exec(DB,
    "UPDATE dbo.commerza_share_point_conversions SET status = 'completed', completed_at = NOW() WHERE id = @cid",
    { cid: conversion.id });
  return { id: conversion.id, points: pts, amount, destination };
}

module.exports = {
  convertSharePoints,
  parseCashbackPoints,
  assertCashbackWithinMrp,
  makePartnerShareCode,
  parseShareCode,
  storefrontBaseUrl,
  productShareUrl,
  shareRefsFromItems,
  recordOrderSharePoints,
  settleOrderSharePoints,
  partnerSharePoints,
};
