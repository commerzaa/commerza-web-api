'use strict';
/**
 * Bulk Commission: settling Bulk Product List orders with the product's shop, and what each merchant earned by level.
 * The rules are in src/lib/bulkCommission.js.
 *
 * Partner (partner token, menu bulk.commission)
 *   GET /api/partner/bulk-commissions   this shop's own entries, ?level=&status=earned|reversed&search=&page=&limit=
 *                                       -> commissions, summary { total, orders, walletBalance (of the member's
 *                                          income wallet), levels: [{ level, amount, orders }] }, pagination
 * Member (member token)
 *   GET /api/member/sales-income        Sales Income: what admin paid the member's own shops for their bulk products,
 *                                       ?status=paid|pending&page=&limit=
 *                                       -> summary { paid, paidOrders, pending, pendingOrders }, orders [...], pagination
 *                                       View only: the money was sent outside this system, so it is not a balance to withdraw.
 * Admin (backoffice token)
 *   GET /api/admin/bulk-commissions     all entries, same filters and &to=merchant|commerzaa
 *                                       -> commissions, summary { total, merchants, commerzaa, orders,
 *                                          levels: [{ level, merchants, commerzaa }] }, pagination
 *   GET  /api/admin/bulk-settlements    Bulk Product List orders with their next step,
 *                                       ?step=&shop=<pmid>&listing=<id>&search=&page=&limit=
 *                                       -> orders, counts { step: n }, summary { withMarketers, toPayShops, toSetCommission, paidShops },
 *                                          shops [{ pmid, name, orders }], pagination
 *   POST /api/admin/bulk-settlements/:id { action: receive | pay_shop | set_commission | undo, mode?, reference?, key? }
 *                                       set_commission credits the member wallets, notifies and emails; key = from the preview below
 *   GET  /api/admin/bulk-settlements/attention       { count } orders waiting for admin (menu badge)
 *   GET  /api/admin/bulk-settlements/:id/commission  who gets what: { set, total, area, pincode, key, entries }
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { text, posId } = require('../lib/bulkListings');
const { LEVELS, STEPS, STEP_SQL, TOTAL_COMMISSION_SQL, EARNING_PACKAGE_SQL, lockSettlement, viewCommission, setCommission, reverseCommission, memberBalance } = require('../lib/bulkCommission');
const { findMemberByRegno, memberShops } = require('../lib/memberAccount');
const { effectiveAreaSql, areaLabel } = require('../lib/packageArea');
const { zonesOf, districtName, sameName } = require('../lib/locationDirectory');
const { taluksOfPincodes } = require('../lib/bulkDeliveryArea');
const { lookupPincode } = require('../lib/deliveryPricing');
const { ensureNotificationSchema } = require('../lib/partnerNotifications');
const { __ensure: ensureOrderSchema, PAY_MODES } = require('./bulk-orders');

const router = express.Router();
const DB = 'shopping';
const withSchema = asyncHandler(async (req, res, next) => { await ensureOrderSchema(); next(); });
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

const FROM = `FROM dbo.commerza_bulk_commissions c
  JOIN dbo.commerza_bulk_orders o ON o.id = c.order_id
  LEFT JOIN portal_master pm ON pm.pmid = c.pmid
  LEFT JOIN portal_master tpm ON tpm.pmid = o.pmid`;
const TO_COMMERZAA = '(c.pmid IS NULL)';

/** Conditions of the list filters; adds their values to params. */
function listWhere(base, q, params) {
  const where = [base];
  if (LEVELS.includes(q.level)) { where.push('c.level = @level'); params.level = q.level; }
  if (['earned', 'reversed'].includes(q.status)) { where.push('c.status = @status'); params.status = q.status; }
  const search = text(q.search, 100);
  if (search) {
    where.push(`(o.order_no ILIKE @like OR o.product_name ILIKE @like OR c.receiver_name ILIKE @like OR pm.companyname ILIKE @like
                 OR c.buyer_pincode ILIKE @like OR c.buyer_area ILIKE @like OR tpm.companyname ILIKE @like)`);
    params.like = `%${search}%`;
  }
  return where;
}

const entryOut = (r) => ({
  id: Number(r.id),
  orderNo: r.order_no,
  productName: r.product_name,
  qty: Number(r.qty),
  unitCode: r.unit_code,
  level: r.level,
  sharePercent: Number(r.share_percent),
  sharedBy: Number(r.shared_by),
  amount: Number(r.amount),
  orderTotal: Number(r.total_amount),
  takenBy: r.taken_by || '',
  buyerPincode: r.buyer_pincode,
  buyerArea: r.buyer_area,
  status: r.status,
  createdAt: r.created_at,
  reversedAt: r.reversed_at || null,
});

async function listEntries(where, params, { limit, offset }) {
  const sql = where.join(' AND ');
  const [rows, total] = await Promise.all([
    db.query(
      DB,
      `SELECT c.*, o.order_no, o.product_name, o.qty, o.unit_code, o.total_amount, COALESCE(NULLIF(pm.companyname, ''), c.receiver_name) AS receiver_now,
              pm.mobileno AS receiver_mobile, tpm.companyname AS taken_by
       ${FROM} WHERE ${sql} ORDER BY c.order_id DESC, c.id LIMIT @limit OFFSET @offset`,
      { ...params, limit, offset }
    ),
    db.scalar(DB, `SELECT COUNT(*)::int ${FROM} WHERE ${sql}`, params),
  ]);
  return { rows, total: Number(total || 0) };
}

router.get('/api/partner/bulk-commissions', auth, requireType('merchant'), partnerMenuAccess, withSchema, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const pmid = Number(req.user.pmid);
  const params = { pmid };
  const where = listWhere('c.pmid = @pmid', req.query, params);
  const [{ rows, total }, balance, levels, orders] = await Promise.all([
    listEntries(where, params, { limit, offset }),
    memberBalance(pmid),
    db.query(
      DB,
      `SELECT level, SUM(amount) AS amount, COUNT(*)::int AS n FROM dbo.commerza_bulk_commissions
       WHERE pmid = @pmid AND status = 'earned' GROUP BY level`,
      { pmid }
    ),
    db.scalar(DB, "SELECT COUNT(DISTINCT order_id)::int FROM dbo.commerza_bulk_commissions WHERE pmid = @pmid AND status = 'earned'", { pmid }),
  ]);
  res.json({
    status: 'true',
    commissions: rows.map(entryOut),
    summary: {
      total: round2(levels.reduce((sum, l) => sum + Number(l.amount), 0)),
      orders: Number(orders || 0),
      walletBalance: round2(Math.max(0, balance)),
      levels: LEVELS.flatMap((level) => levels.filter((l) => l.level === level).map((l) => ({ level, amount: round2(l.amount), orders: Number(l.n) }))),
    },
    pagination: buildPagination(page, limit, total),
  });
}));

// ----------------------------------------------------------------------------- Area network

const pinsOf = (a) => String(a.area_pincodes || '').split(',').map((x) => x.trim()).filter(Boolean);

/**
 * The marketers inside this marketer's own area(s) (its package's level: State > Zone > District > Taluk > Pincode), itself
 * included. Returns { mine: [rows], members: [rows] }; members carry name and the area_* columns.
 */
async function areaNetwork(pmid) {
  const rows = await db.query(
    DB,
    `SELECT r.pmid, COALESCE(NULLIF(pm.companyname, ''), r.member_name) AS name, ${effectiveAreaSql()}
     FROM dbo.commerza_member_package_requests r
     JOIN dbo.commerza_packages p ON p.id = r.package_id
     JOIN portal_master pm ON pm.pmid = r.pmid AND pm.active = true
     WHERE ${EARNING_PACKAGE_SQL} AND COALESCE(r.area_level, p.area_level) IS NOT NULL ORDER BY r.id`
  );
  const mine = rows.filter((r) => Number(r.pmid) === pmid);
  if (!mine.length) return { mine, members: [] };
  const zoneCache = new Map();
  const districtsOfZone = async (v) => {
    const key = `${v.area_state}|${v.area_zone}`;
    if (!zoneCache.has(key)) zoneCache.set(key, (await zonesOf(v.area_state)).find((z) => sameName(z.name, v.area_zone))?.districts || []);
    return zoneCache.get(key);
  };
  const districtOf = async (c) => {
    if (c.area_district) return c.area_district;
    const pin = pinsOf(c)[0];
    if (!pin) return '';
    const place = await lookupPincode(pin);
    return place?.valid ? districtName(place.state, place.district) : '';
  };
  const covers = async (v, c) => {
    if (!sameName(c.area_state, v.area_state)) return false;
    switch (v.area_level) {
      case 'state': return true;
      case 'zone': {
        if (c.area_level === 'state') return false;
        if (c.area_level === 'zone') return sameName(c.area_zone, v.area_zone);
        const d = await districtOf(c);
        return Boolean(d) && (await districtsOfZone(v)).some((x) => sameName(x, d));
      }
      case 'district': {
        if (c.area_level === 'state' || c.area_level === 'zone') return false;
        const d = await districtOf(c);
        return Boolean(d) && sameName(d, v.area_district);
      }
      case 'taluk':
        if (c.area_level === 'taluk') return sameName(c.area_taluk, v.area_taluk) && sameName(c.area_district, v.area_district);
        if (c.area_level === 'pincode') {
          const found = await taluksOfPincodes(pinsOf(c));
          return [...found.values()].some((list) => list.some((t) => sameName(t, v.area_taluk)));
        }
        return false;
      case 'pincode': return c.area_level === 'pincode' && pinsOf(c).some((p) => pinsOf(v).includes(p));
      default: return false;
    }
  };
  const members = [];
  for (const c of rows) {
    for (const v of mine) {
      if (Number(c.pmid) === pmid || await covers(v, c)) { members.push(c); break; }
    }
  }
  return { mine, members };
}

/**
 * Orders (Bulk Product List) taken by the marketers inside this marketer's area, and the commission of them.
 *   GET /api/partner/bulk-area  ?marketer=<pmid>&step=&search=&page=&limit=
 *   -> areas [label], marketers [{ pmid, name, area, level, orders, value, commission, mine }],
 *      summary { marketers, orders, value, commission, commissionSet, myShare },
 *      orders [...], pagination
 * The buyer's mobile number stays with the marketer who took the order.
 */
async function areaReport(me, query) {
  const { page, limit, offset } = parsePagination(query, 25, 100);
  const { mine, members } = await areaNetwork(me);
  const byPmid = new Map();
  for (const m of members) if (!byPmid.has(Number(m.pmid))) byPmid.set(Number(m.pmid), m);
  const ids = [...byPmid.keys()];
  const empty = { status: 'true', areas: mine.map((a) => areaLabel(a)), marketers: [], summary: { marketers: 0, orders: 0, value: 0, commission: 0, commissionSet: 0, myShare: 0 }, orders: [], pagination: buildPagination(page, limit, 0) };
  if (!ids.length) return empty;

  const FROM_SQL = `FROM dbo.commerza_bulk_orders o
    LEFT JOIN LATERAL (SELECT COALESCE(SUM(amount), 0) AS paid FROM dbo.commerza_bulk_order_payments WHERE order_id = o.id) p ON true
    LEFT JOIN LATERAL (SELECT COALESCE(SUM(amount) FILTER (WHERE pmid = @me), 0) AS mine, COALESCE(SUM(amount), 0) AS given
                       FROM dbo.commerza_bulk_commissions WHERE order_id = o.id AND status = 'earned') c ON true
    LEFT JOIN portal_master tpm ON tpm.pmid = o.pmid`;
  const BASE = `o.source = 'listing' AND o.status <> 'cancelled' AND o.pmid = ANY(@ids::bigint[])`;
  const params = { ids, me };
  const where = [BASE];
  const marketer = Number(query.marketer);
  if (marketer && byPmid.has(marketer)) { where.push('o.pmid = @marketer'); params.marketer = marketer; }
  if (STEPS.includes(query.step)) { where.push(`${STEP_SQL} = @step`); params.step = query.step; }
  const search = text(query.search, 100);
  if (search) {
    where.push('(o.order_no ILIKE @like OR o.product_name ILIKE @like OR tpm.companyname ILIKE @like OR o.customer_name ILIKE @like)');
    params.like = `%${search}%`;
  }
  const sql = where.join(' AND ');
  const [rows, total, perMarketer, sum] = await Promise.all([
    db.query(
      DB,
      `SELECT o.id, o.order_no, o.pmid, o.product_name, o.qty, o.unit_code, o.total_amount, o.status, o.created_at, o.customer_name,
              tpm.companyname AS taken_by, ${TOTAL_COMMISSION_SQL} AS commission_total, ${STEP_SQL} AS step,
              p.paid, c.mine AS my_share, c.given AS commission_set
       ${FROM_SQL} WHERE ${sql} ORDER BY o.id DESC LIMIT @limit OFFSET @offset`,
      { ...params, limit, offset }
    ),
    db.scalar(DB, `SELECT COUNT(*)::int ${FROM_SQL} WHERE ${sql}`, params),
    db.query(
      DB,
      `SELECT o.pmid, COUNT(*)::int AS orders, COALESCE(SUM(o.total_amount), 0) AS value, COALESCE(SUM(${TOTAL_COMMISSION_SQL}), 0) AS commission
       ${FROM_SQL} WHERE ${BASE} GROUP BY o.pmid`,
      { ids, me }
    ),
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS orders, COALESCE(SUM(o.total_amount), 0) AS value, COALESCE(SUM(${TOTAL_COMMISSION_SQL}), 0) AS commission,
              COALESCE(SUM(c.given), 0) AS commission_set, COALESCE(SUM(c.mine), 0) AS my_share
       ${FROM_SQL} WHERE ${BASE}`,
      { ids, me }
    ),
  ]);
  const stat = new Map(perMarketer.map((r) => [Number(r.pmid), r]));
  const marketers = ids.map((id) => {
    const m = byPmid.get(id);
    const s = stat.get(id);
    return {
      pmid: id, name: m.name || `Shop #${id}`, area: areaLabel(m), level: m.area_level, mine: id === me,
      orders: Number(s?.orders || 0), value: round2(s?.value), commission: round2(s?.commission),
    };
  }).sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));
  return {
    status: 'true',
    areas: mine.map((a) => areaLabel(a)),
    marketers,
    summary: {
      marketers: ids.length, orders: Number(sum?.orders || 0), value: round2(sum?.value), commission: round2(sum?.commission),
      commissionSet: round2(sum?.commission_set), myShare: round2(sum?.my_share),
    },
    orders: rows.map((r) => ({
      id: Number(r.id), orderNo: r.order_no, marketerPmid: Number(r.pmid), takenBy: r.taken_by || '', productName: r.product_name,
      qty: Number(r.qty), unitCode: r.unit_code, total: Number(r.total_amount), paid: round2(Math.min(Number(r.paid), Number(r.total_amount))),
      status: r.status, step: r.step, customerName: r.customer_name || '', createdAt: r.created_at,
      commission: Number(r.commission_total), commissionSet: Number(r.commission_set) > 0, myShare: round2(r.my_share),
    })),
    pagination: buildPagination(page, limit, Number(total || 0)),
  };
}

router.get('/api/partner/bulk-area', auth, requireType('merchant'), partnerMenuAccess, withSchema, asyncHandler(async (req, res) => {
  res.json(await areaReport(Number(req.user.pmid), req.query));
}));

/** Admin: the same report for any Bulk Marketer (?pmid=), and the marketers to pick from (?search=). */
router.get('/api/admin/bulk-area/marketers', auth, requireType('admin'), adminAccess, withSchema, asyncHandler(async (req, res) => {
  const params = {};
  let like = '';
  const search = text(req.query.search, 100);
  if (search) { like = 'AND (pm.companyname ILIKE @like OR r.member_name ILIKE @like OR pm.mobileno ILIKE @like)'; params.like = `%${search}%`; }
  const rows = await db.query(
    DB,
    `SELECT DISTINCT ON (r.pmid) r.pmid, COALESCE(NULLIF(pm.companyname, ''), r.member_name) AS name, pm.mobileno AS mobile, ${effectiveAreaSql()}
     FROM dbo.commerza_member_package_requests r
     JOIN dbo.commerza_packages p ON p.id = r.package_id
     JOIN portal_master pm ON pm.pmid = r.pmid AND pm.active = true
     WHERE ${EARNING_PACKAGE_SQL} AND COALESCE(r.area_level, p.area_level) IS NOT NULL ${like}
     ORDER BY r.pmid, r.id LIMIT 200`,
    params
  );
  res.json({
    status: 'true',
    marketers: rows.map((r) => ({ pmid: Number(r.pmid), name: r.name || `Shop #${r.pmid}`, mobile: r.mobile || '', level: r.area_level, area: areaLabel(r) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
}));

router.get('/api/admin/bulk-area', auth, requireType('admin'), adminAccess, withSchema, asyncHandler(async (req, res) => {
  const pmid = posId(req.query.pmid);
  if (!pmid) return res.status(400).json({ status: 'false', message: 'Choose a marketer' });
  res.json(await areaReport(pmid, req.query));
}));

router.get('/api/admin/bulk-commissions', auth, requireType('admin'), adminAccess, withSchema, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const params = {};
  const where = listWhere('true', req.query, params);
  if (req.query.to === 'merchant') where.push(`NOT ${TO_COMMERZAA}`);
  if (req.query.to === 'commerzaa') where.push(TO_COMMERZAA);
  const [{ rows, total }, levels, orders] = await Promise.all([
    listEntries(where, params, { limit, offset }),
    db.query(
      DB,
      `SELECT c.level, COALESCE(SUM(c.amount) FILTER (WHERE NOT ${TO_COMMERZAA}), 0) AS merchants,
              COALESCE(SUM(c.amount) FILTER (WHERE ${TO_COMMERZAA}), 0) AS commerzaa
       FROM dbo.commerza_bulk_commissions c WHERE c.status = 'earned' GROUP BY c.level`
    ),
    db.scalar(DB, "SELECT COUNT(DISTINCT order_id)::int FROM dbo.commerza_bulk_commissions WHERE status = 'earned'"),
  ]);
  const byLevel = LEVELS.map((level) => {
    const l = levels.find((x) => x.level === level);
    return { level, merchants: round2(l?.merchants), commerzaa: round2(l?.commerzaa) };
  });
  const sum = (key) => round2(byLevel.reduce((a, l) => a + l[key], 0));
  res.json({
    status: 'true',
    commissions: rows.map((r) => ({
      ...entryOut(r),
      /** null = ZzOON (its own share, or a level with nobody). */
      receiver: r.pmid == null ? null : {
        pmid: Number(r.pmid),
        name: r.receiver_now,
        mobile: r.receiver_mobile || '',
      },
      orderTotal: Number(r.total_amount),
      commissionTotal: Number(r.commission_total),
      takenBy: r.taken_by || '',
    })),
    summary: { total: round2(sum('merchants') + sum('commerzaa')), merchants: sum('merchants'), commerzaa: sum('commerzaa'), orders: Number(orders || 0), levels: byLevel },
    pagination: buildPagination(page, limit, total),
  });
}));

// ----------------------------------------------------------------------------- Admin: settlement

const adminGuard = [auth, requireType('admin'), adminAccess];

/** How admin told the shop about its payment (seller_paid_mode). Payments recorded before this have a PAY_MODES value. */
const SHOP_CONTACT_MODES = ['call', 'whatsapp', 'meet', 'not_contacted'];

const SETTLEMENTS = `(
  SELECT o.*, ${TOTAL_COMMISSION_SQL} AS commission_total, ${STEP_SQL} AS step,
         COALESCE(NULLIF(spm.companyname, ''), o.supplier_name) AS shop_name, COALESCE(spm.mobileno, o.supplier_mobile) AS shop_mobile,
         tpm.companyname AS marketer_name, tpm.mobileno AS marketer_mobile, COALESCE(NULLIF(cpm.companyname, ''), o.customer_name) AS buyer_name
  FROM dbo.commerza_bulk_orders o
  LEFT JOIN portal_master spm ON spm.pmid = o.supplier_pmid
  LEFT JOIN portal_master tpm ON tpm.pmid = o.pmid
  LEFT JOIN portal_master cpm ON cpm.pmid = o.customer_pmid
  WHERE o.source = 'listing' AND o.status <> 'cancelled') s`;

router.get('/api/member/sales-income', auth, requireType('member'), withSchema, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 20, 100);
  const member = await findMemberByRegno(req.user.plid);
  if (!member) return res.status(404).json({ status: 'false', message: 'Member account not found.' });
  const ids = [...new Set((await memberShops(member)).map((s) => Number(s.pmid)).filter((n) => n > 0))];
  const base = 's.supplier_pmid = ANY(@ids::bigint[])';
  const only = { paid: ' AND s.seller_paid_at IS NOT NULL', pending: ' AND s.seller_paid_at IS NULL' }[req.query.status] || '';
  const [rows, sum] = await Promise.all([
    db.query(
      DB,
      `SELECT * FROM ${SETTLEMENTS} WHERE ${base}${only} ORDER BY COALESCE(s.seller_paid_at, s.created_at) DESC, s.id DESC LIMIT @limit OFFSET @offset`,
      { ids, limit, offset }
    ),
    db.queryOne(
      DB,
      `SELECT COUNT(*) FILTER (WHERE s.seller_paid_at IS NOT NULL)::int AS paid_orders,
              COUNT(*) FILTER (WHERE s.seller_paid_at IS NULL)::int AS pending_orders,
              COALESCE(SUM(s.seller_paid_amount) FILTER (WHERE s.seller_paid_at IS NOT NULL), 0) AS paid,
              COALESCE(SUM(s.total_amount - s.commission_total) FILTER (WHERE s.seller_paid_at IS NULL), 0) AS pending
       FROM ${SETTLEMENTS} WHERE ${base}`,
      { ids }
    ),
  ]);
  const paidOrders = Number(sum?.paid_orders || 0);
  const pendingOrders = Number(sum?.pending_orders || 0);
  const total = { paid: paidOrders, pending: pendingOrders }[req.query.status] ?? paidOrders + pendingOrders;
  res.json({
    status: 'true',
    summary: { paid: round2(sum?.paid), paidOrders, pending: round2(sum?.pending), pendingOrders },
    orders: rows.map((r) => ({
      id: Number(r.id),
      orderNo: r.order_no,
      createdAt: r.created_at,
      status: r.status,
      shopName: r.shop_name || '',
      buyer: r.buyer_name || '',
      productName: r.product_name,
      qty: Number(r.qty),
      unitCode: r.unit_code,
      totalAmount: Number(r.total_amount),
      commission: Number(r.commission_total),
      amount: r.seller_paid_at ? Number(r.seller_paid_amount) : round2(Number(r.total_amount) - Number(r.commission_total)),
      paid: r.seller_paid_at ? { at: r.seller_paid_at, mode: r.seller_paid_mode, reference: r.seller_paid_reference } : null,
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

router.get('/api/admin/bulk-settlements', ...adminGuard, withSchema, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const params = {};
  const where = ['true'];
  const shop = posId(req.query.shop);
  if (shop) { where.push('s.supplier_pmid = @shop'); params.shop = shop; }
  const listing = posId(req.query.listing);
  if (listing) { where.push('s.listing_id = @listing'); params.listing = listing; }
  const search = text(req.query.search, 100);
  if (search) {
    where.push('(s.order_no ILIKE @like OR s.product_name ILIKE @like OR s.shop_name ILIKE @like OR s.marketer_name ILIKE @like OR s.buyer_name ILIKE @like)');
    params.like = `%${search}%`;
  }
  // Counts and totals follow the shop / product / search filters, not the chosen step.
  const base = where.join(' AND ');
  const step = STEPS.includes(req.query.step) ? req.query.step : '';
  const [rows, steps, shops] = await Promise.all([
    db.query(
      DB,
      `SELECT * FROM ${SETTLEMENTS} WHERE ${base}${step ? ' AND s.step = @step' : ''} ORDER BY s.id DESC LIMIT @limit OFFSET @offset`,
      { ...params, ...(step ? { step } : {}), limit, offset }
    ),
    db.query(
      DB,
      `SELECT s.step, COUNT(*)::int AS n, SUM(s.total_amount) AS total, SUM(s.commission_total) AS commission, SUM(s.seller_paid_amount) AS paid
       FROM ${SETTLEMENTS} WHERE ${base} GROUP BY s.step`,
      params
    ),
    db.query(DB, `SELECT s.supplier_pmid AS pmid, MAX(s.shop_name) AS name, COUNT(*)::int AS n FROM ${SETTLEMENTS} WHERE s.supplier_pmid IS NOT NULL GROUP BY 1 ORDER BY 2`),
  ]);
  const of = (names, f) => round2(steps.filter((s) => names.includes(s.step)).reduce((a, s) => a + f(s), 0));
  const counts = Object.fromEntries(STEPS.map((s) => [s, Number(steps.find((x) => x.step === s)?.n || 0)]));
  const total = step ? counts[step] : Object.values(counts).reduce((a, n) => a + n, 0);
  res.json({
    status: 'true',
    orders: rows.map((r) => ({
      id: Number(r.id),
      orderNo: r.order_no,
      createdAt: r.created_at,
      status: r.status,
      step: r.step,
      listingId: r.listing_id == null ? null : Number(r.listing_id),
      productName: r.product_name,
      qty: Number(r.qty),
      unitCode: r.unit_code,
      pricePerUnit: Number(r.price_per_unit),
      totalAmount: Number(r.total_amount),
      commissionPerUnit: Number(r.listing_commission || 0),
      commission: Number(r.commission_total),
      split: r.listing_split || {},
      shopAmount: round2(Number(r.total_amount) - Number(r.commission_total)),
      shop: { pmid: r.supplier_pmid == null ? null : Number(r.supplier_pmid), name: r.shop_name || '', mobile: r.shop_mobile || '' },
      marketer: { pmid: Number(r.pmid), name: r.marketer_name || '', mobile: r.marketer_mobile || '' },
      buyer: r.buyer_name,
      cash: { sentAt: r.cash_sent_at, receivedAt: r.cash_received_at, receivedBy: r.cash_received_by, mode: r.cash_mode, reference: r.cash_reference },
      shopPaid: r.seller_paid_at ? { at: r.seller_paid_at, amount: Number(r.seller_paid_amount), mode: r.seller_paid_mode, reference: r.seller_paid_reference, by: r.seller_paid_by } : null,
    })),
    counts,
    summary: {
      withMarketers: of(['send', 'receive'], (s) => Number(s.total)),
      toPayShops: of(['delivery', 'pay_shop'], (s) => Number(s.total) - Number(s.commission)),
      toSetCommission: of(['delivery', 'pay_shop', 'commission'], (s) => Number(s.commission)),
      paidShops: of(STEPS, (s) => Number(s.paid || 0)),
    },
    shops: shops.map((s) => ({ pmid: Number(s.pmid), name: s.name || `Shop #${s.pmid}`, orders: Number(s.n) })),
    pagination: buildPagination(page, limit, total),
  });
}));

/** Orders whose next step is admin's: confirm the cash, pay the shop or set the commission. */
router.get('/api/admin/bulk-settlements/attention', ...adminGuard, withSchema, asyncHandler(async (req, res) => {
  const count = await db.scalar(DB, `SELECT COUNT(*)::int FROM ${SETTLEMENTS} WHERE s.step IN ('send', 'receive', 'pay_shop', 'commission')`);
  res.json({ status: 'true', count: Number(count || 0) });
}));

router.get('/api/admin/bulk-settlements/:id/commission', ...adminGuard, withSchema, asyncHandler(async (req, res) => {
  const r = await viewCommission(posId(req.params.id));
  if (r.error) return res.status(400).json({ status: 'false', message: r.error });
  res.json({ status: 'true', ...r });
}));

router.post('/api/admin/bulk-settlements/:id', ...adminGuard, withSchema, asyncHandler(async (req, res) => {
  const id = posId(req.params.id);
  const action = text(req.body?.action, 20);
  const bad = (message) => res.status(400).json({ status: 'false', message });
  if (action === 'set_commission') {
    const r = await setCommission(id, text(req.body?.key, 40));
    if (r.error) return bad(r.error);
    return res.json({ status: 'true', message: `Commission of ₹${r.total.toLocaleString('en-IN')} set: ${r.receivers} Bulk Marketer${r.receivers === 1 ? '' : 's'} credited in the member wallet and notified` });
  }
  if (!['receive', 'pay_shop', 'undo'].includes(action)) return bad('Unknown action');
  const mode = text(req.body?.mode, 20).toLowerCase();
  const p = { id, mode, reference: text(req.body?.reference, 100), by: String(req.user.userName || 'admin').slice(0, 120) };
  const needsMode = () => (PAY_MODES.includes(mode) ? '' : 'Choose how it was paid');
  await ensureNotificationSchema();
  const result = await db.tx(DB, async (t) => {
    const o = await lockSettlement(t, id);
    if (!o) return { error: 'Bulk order not found, or it is cancelled' };
    if (action === 'receive') {
      if (o.step === 'collect') return { error: 'The customer has not paid the full amount yet' };
      if (!['send', 'receive'].includes(o.step)) return { error: 'The cash of this order is already confirmed' };
      if (needsMode()) return { error: needsMode() };
      await t.exec('UPDATE dbo.commerza_bulk_orders SET cash_received_at = NOW(), cash_received_by = @by, cash_mode = @mode, cash_reference = @reference WHERE id = @id', p);
      return { message: `₹${Number(o.total_amount).toLocaleString('en-IN')} received` };
    }
    if (action === 'pay_shop') {
      if (o.step === 'delivery') return { error: 'The order is not delivered yet' };
      if (o.step !== 'pay_shop') return { error: o.seller_paid_at ? 'The shop is already paid for this order' : 'Confirm the cash from the Bulk Marketer first' };
      if (!SHOP_CONTACT_MODES.includes(mode)) return { error: 'Choose how you contacted the shop' };
      const amount = round2(Number(o.total_amount) - Number(o.commission_total));
      await t.exec(
        `UPDATE dbo.commerza_bulk_orders SET seller_paid_at = NOW(), seller_paid_amount = @amount, seller_paid_mode = @mode,
                seller_paid_reference = @reference, seller_paid_by = @by WHERE id = @id`,
        { ...p, amount }
      );
      return { message: `₹${amount.toLocaleString('en-IN')} recorded as paid to the shop` };
    }
    // Undo the last step.
    const back = await reverseCommission(t, id);
    if (back.error) return back;
    if (back.reversed) return { message: 'Commission taken back from the member wallets' };
    if (o.seller_paid_at) {
      await t.exec("UPDATE dbo.commerza_bulk_orders SET seller_paid_at = NULL, seller_paid_amount = NULL, seller_paid_mode = '', seller_paid_reference = '', seller_paid_by = '' WHERE id = @id", { id });
      return { message: 'Shop payment removed' };
    }
    if (o.cash_received_at) {
      await t.exec("UPDATE dbo.commerza_bulk_orders SET cash_received_at = NULL, cash_received_by = '' WHERE id = @id", { id });
      return { message: 'Cash marked as not received' };
    }
    if (o.cash_sent_at) {
      await t.exec("UPDATE dbo.commerza_bulk_orders SET cash_sent_at = NULL, cash_mode = '', cash_reference = '' WHERE id = @id", { id });
      return { message: 'Sent back to the Bulk Marketer: the cash did not arrive' };
    }
    return { error: 'Nothing to undo' };
  });
  if (result.error) return bad(result.error);
  res.json({ status: 'true', message: result.message });
}));

module.exports = router;
