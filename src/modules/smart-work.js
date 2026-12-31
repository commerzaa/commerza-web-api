'use strict';
const express = require('express');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { proc, query, queryOne } = require('../db');
const { mapRows, netDate } = require('../utils/shape');
const UtilityClass = require('../lib/UtilityClass');

const router = express.Router();

const TREE_PROPS = ['PARENTREGNO', 'CHILDREGNO', 'side', 'loginID', 'NAME', 'regNo', 'spID', 'SPNAME', 'RegDate', 'DOC', 'Title',
  'leftMembers', 'rightMembers', 'directMembers', 'totalMember', 'leftIncome', 'rightIncome', 'parentID', 'childID', 'Active', 'ImageName',
  'PBV', 'DLBV', 'DRBV', 'TOTAL_LBV', 'TOTAL_RBV', 'CURRENT_LBV', 'CURRENT_RBV', 'PAIDBV', 'FLUSHBV', 'PPV', 'TOTAL_LPV', 'TOTAL_RPV',
  'CURRENT_LPV', 'CURRENT_RPV', 'PAIDPV', 'USERNAME', 'FLUSHPV', 'LCOUNT', 'LROUNT', 'ActivationDate', 'SPUSERNAME', 'FLUSHINCOME', 'GENDER',
  'TOTALLEFTCOUNT', 'TOTALRIGHTCOUNT', 'TOTALLEFTDEACTIVECOUNT', 'TOTALRIGHTACTIVECOUNT', 'memStatus', 'TOTALLEFTMEMBER', 'TOTALRIGHTMEMBER', 'KID'];
const INCOME_PROPS = ['ROWNUMBER', 'USERNAME', 'Name', 'MOBILE', 'DATE', 'ADMINCHARGE', 'TDS', 'NetIncome', 'MatchCount', 'TotalIncome'];

function toInt64(v) {
  if (v === undefined || v === null) return 0;
  const s = String(v).trim();
  if (!/^[+-]?\d+$/.test(s)) throw new Error('Input string was not in a correct format.');
  return Number(s);
}

// auth
router.post('/api/TreeView', auth, asyncHandler(async (req, res) => {
  let RegNo = Number(req.p.RegNo);
  const username = String(req.p.Username || req.p.username || '').trim();
  if (username) {
    const found = await queryOne(
      'affiliate',
      'SELECT regno FROM dbo.member_master WHERE lower(username) = lower(@u) OR lower(loginid) = lower(@u) LIMIT 1',
      { u: username }
    );
    if (!found) return res.json([]);
    RegNo = Number(found.regno);
  }
  if (!RegNo || Number.isNaN(RegNo)) {
    RegNo = Number(req.user?.plid || 0);
  }
  if (!RegNo || Number.isNaN(RegNo)) {
    return res.status(400).json({ Message: 'The request is invalid.' });
  }
  // legacy CommandTimeout = 10000s
  const rows = await proc('affiliate', 'Usp_CreateTreeView', { regno: RegNo, maxlevel: 3 });
  const mapped = mapRows(rows, TREE_PROPS);
  const regnos = [...new Set(mapped.map((r) => Number(r.regNo || 0)).filter((n) => n > 0))];
  if (regnos.length > 0) {
    const [mmRows, bizPkgRows, cpRows, qrRows, subRows, btnRows, perfRows] = await Promise.all([
      query(
        'affiliate',
        'SELECT regno, COALESCE(kid, 0) AS kid, COALESCE(kitprice, 0) AS kitprice FROM dbo.member_master WHERE regno = ANY(@ids::bigint[])',
        { ids: regnos }
      ).catch(() => []),
      query(
        'shopping',
        "SELECT DISTINCT member_regno AS regno FROM dbo.commerza_member_package_requests WHERE member_regno = ANY(@ids::bigint[]) AND lower(COALESCE(status, '')) = 'approved'",
        { ids: regnos }
      ).catch(() => []),
      query(
        'affiliate',
        'SELECT regno, COALESCE(amount, 0) AS amount FROM dbo.cppoint WHERE regno = ANY(@ids::bigint[]) AND COALESCE(amount, 0) > 0',
        { ids: regnos }
      ).catch(() => []),
      query(
        'shopping',
        "SELECT DISTINCT customer_regno AS regno FROM dbo.commerza_qr_cashback_requests WHERE customer_regno = ANY(@ids::bigint[]) AND status = 'Approved'",
        { ids: regnos }
      ).catch(() => []),
      query(
        'affiliate',
        `WITH RECURSIVE sub AS (
           SELECT regno AS root_regno, regno AS member_regno,
                  NULL::text AS root_leg,
                  COALESCE(kid, 0) AS kid,
                  COALESCE(kitprice, 0) AS kitprice,
                  0 AS depth
           FROM dbo.member_master
           WHERE regno = ANY(@ids::bigint[])
           UNION ALL
           SELECT s.root_regno, m.regno AS member_regno,
                  COALESCE(s.root_leg,
                    CASE WHEN UPPER(TRIM(COALESCE(m.side::text, ''))) IN ('L', '1', 'LEFT') THEN 'L'
                         WHEN UPPER(TRIM(COALESCE(m.side::text, ''))) IN ('R', '2', 'RIGHT') THEN 'R'
                         ELSE NULL END
                  ) AS root_leg,
                  COALESCE(m.kid, 0) AS kid,
                  COALESCE(m.kitprice, 0) AS kitprice,
                  s.depth + 1
           FROM dbo.member_master m
           JOIN sub s ON m.parentregno = s.member_regno
           WHERE s.depth < 40
         )
         SELECT root_regno, root_leg, member_regno, kid, kitprice
         FROM sub
         WHERE depth > 0 AND root_leg IN ('L', 'R')`,
        { ids: regnos }
      ).catch(() => []),
      query(
        'shopping',
        `SELECT regno, COALESCE(total_pairs_matched, 0) AS total_pairs_matched,
                COALESCE(pending_left, 0) AS pending_left,
                COALESCE(pending_right, 0) AS pending_right,
                COALESCE(total_pair_income, 0) AS total_pair_income
         FROM dbo.commerza_binary_tree_nodes
         WHERE regno = ANY(@ids::bigint[])`,
        { ids: regnos }
      ).catch(() => []),
      query(
        'affiliate',
        `SELECT regno, COALESCE(paidpair, 0) AS paidpair, COALESCE(pairincome, 0) AS pairincome,
                COALESCE(cfl, 0) AS cfl, COALESCE(cfr, 0) AS cfr
         FROM dbo.member_performance
         WHERE regno = ANY(@ids::bigint[])`,
        { ids: regnos }
      ).catch(() => []),
    ]);

    const subMemberIds = [...new Set(subRows.map((r) => Number(r.member_regno || 0)).filter((n) => n > 0))];
    const subBizPkgRows = subMemberIds.length > 0
      ? await query(
          'shopping',
          "SELECT DISTINCT member_regno AS regno FROM dbo.commerza_member_package_requests WHERE member_regno = ANY(@ids::bigint[]) AND lower(COALESCE(status, '')) = 'approved'",
          { ids: subMemberIds }
        ).catch(() => [])
      : [];

    const pkgSet = new Set([
      ...mmRows.filter((r) => Number(r.kid || 0) > 0 || Number(r.kitprice || 0) > 0).map((r) => Number(r.regno)),
      ...bizPkgRows.map((r) => Number(r.regno)),
      ...subRows.filter((r) => Number(r.kid || 0) > 0 || Number(r.kitprice || 0) > 0).map((r) => Number(r.member_regno)),
      ...subBizPkgRows.map((r) => Number(r.regno)),
    ]);
    const cbSet = new Set([
      ...cpRows.map((r) => Number(r.regno)),
      ...qrRows.map((r) => Number(r.regno)),
    ]);

    const countsByRoot = new Map();
    for (const r of subRows) {
      const root = Number(r.root_regno || 0);
      const mem = Number(r.member_regno || 0);
      const leg = String(r.root_leg || '');
      if (!root || !mem || (leg !== 'L' && leg !== 'R')) continue;
      if (!countsByRoot.has(root)) {
        countsByRoot.set(root, { leftActive: 0, leftFree: 0, rightActive: 0, rightFree: 0 });
      }
      const c = countsByRoot.get(root);
      const isActive = pkgSet.has(mem);
      if (leg === 'L') {
        if (isActive) c.leftActive += 1;
        else c.leftFree += 1;
      } else {
        if (isActive) c.rightActive += 1;
        else c.rightFree += 1;
      }
    }
    const btnByRegno = new Map(btnRows.map((r) => [Number(r.regno), r]));
    const perfByRegno = new Map(perfRows.map((r) => [Number(r.regno), r]));
    const MAX_PAIRS_CAP = 25;

    for (const node of mapped) {
      const id = Number(node.regNo || 0);
      const hasPackage = pkgSet.has(id);
      const hasCashback = cbSet.has(id);
      node.hasPackage = hasPackage;
      node.hasCashback = hasCashback;
      node.activationType = hasPackage ? 'package' : hasCashback ? 'cashback' : 'free';

      const c = countsByRoot.get(id) || { leftActive: 0, leftFree: 0, rightActive: 0, rightFree: 0 };
      const btn = btnByRegno.get(id);
      const perf = perfByRegno.get(id);
      const matchedPairs = Math.max(Number(btn?.total_pairs_matched || 0), Number(perf?.paidpair || 0));
      const remainingCap = Math.max(0, MAX_PAIRS_CAP - matchedPairs);
      const possibleSubtreePairs = Math.min(c.leftActive, c.rightActive);
      const maxMatchablePairs = Math.min(MAX_PAIRS_CAP, possibleSubtreePairs);
      const pendingLeft = Number(btn?.pending_left ?? perf?.cfl ?? 0);
      const pendingRight = Number(btn?.pending_right ?? perf?.cfr ?? 0);
      const pendingMatchablePairs = Math.max(0, Math.min(remainingCap, Math.min(pendingLeft, pendingRight)));
      const pairIncome = Math.max(Number(btn?.total_pair_income || 0), Number(perf?.pairincome || 0));

      node.stats = {
        ...c,
        totalActive: c.leftActive + c.rightActive,
        totalFree: c.leftFree + c.rightFree,
        matchedPairs,
        maxPairsCap: MAX_PAIRS_CAP,
        remainingCap,
        possibleSubtreePairs,
        maxMatchablePairs,
        pendingLeft,
        pendingRight,
        pendingMatchablePairs,
        pairRate: 200,
        pairIncome,
      };
    }
  }
  res.json(mapped);
}));

// auth - Smart Work Income (50% Self Purchase Cashback + Legacy Smart Work)
router.post('/api/SmartWorkIncome', auth, asyncHandler(async (req, res) => {
  let { plid, SearchField, SearchValue, fromdate, todate, page, ddlcustpage } = req.p;
  if (plid == null) plid = req.user?.plid;
  page = (page === undefined || page === null || page === '') ? null : Number(page);
  ddlcustpage = (ddlcustpage === undefined || ddlcustpage === null || ddlcustpage === '') ? null : Number(ddlcustpage);
  if (plid == null) {
    return res.json({ status: 'false', message: 'Invalid user' });
  }
  if (ddlcustpage == null) ddlcustpage = 100;
  if (SearchField == null) SearchField = '';
  if (SearchValue == null) SearchValue = '';
  if (fromdate == null) fromdate = '';
  if (todate == null) todate = '';

  const Plid = toInt64(plid);
  const member = await queryOne(
    'affiliate',
    'SELECT loginid, fname, lname, mobile FROM dbo.member_master WHERE regno = @regno LIMIT 1',
    { regno: Plid }
  );
  const loginid = member?.loginid || '';
  const memberName = member ? [member.fname, member.lname].filter(Boolean).join(' ').trim() : '';
  const memberMobile = member?.mobile || '';
  const MaxRows = 1000;
  if (page == null) page = 1;

  // 1) Self purchase 50% cashback from QR / Merchant Cashback requests
  let qrRows = [];
  try {
    qrRows = await query(
      'shopping',
      `SELECT q.id,
              COALESCE(q.order_no, CONCAT('QR-', q.id)) AS orderno,
              COALESCE(q.bill_amount, 0) AS billamount,
              COALESCE(q.cp_points, 0) AS cppoints,
              COALESCE(q.self_gross, 0) AS totalincome,
              COALESCE(q.admin_charge, 0) AS admincharge,
              COALESCE(q.tds_amount, 0) AS tds,
              COALESCE(q.self_net, 0) AS netincome,
              COALESCE(q.shop_code, '') AS shopcode,
              COALESCE(pm.companyname, 'ZzOON Shop') AS merchantname,
              COALESCE(pm.mobileno, '') AS merchantmobile,
              COALESCE(q.direct_member_loginid, '') AS directmemberid,
              COALESCE(q.customer_username, '') AS username,
              COALESCE(q.customer_name, '') AS name,
              COALESCE(q.customer_mobile, '') AS mobile,
              COALESCE(q.processed_at, q.created_at) AS date,
              COALESCE(q.status, 'Approved') AS status
         FROM dbo.commerza_qr_cashback_requests q
         LEFT JOIN dbo.portal_master pm ON pm.pmid = q.pmid
        WHERE q.customer_regno = @regno
          AND lower(COALESCE(q.status, '')) = 'approved'
        ORDER BY q.id DESC
        LIMIT 500`,
      { regno: Plid }
    );
  } catch {
    qrRows = [];
  }

  // 2) Legacy merchant transfer income wallet (50% self cashback)
  let mtiwRows = [];
  try {
    mtiwRows = await query(
      'affiliate',
      `SELECT r.mtiwid AS id,
              COALESCE(r.orderno, '') AS orderno,
              COALESCE(r.totalamount, 0) AS billamount,
              COALESCE(r.cpoint, 0) AS cppoints,
              ROUND(COALESCE(r.amount, 0) + COALESCE(r.incomeadmin, 0) + COALESCE(r.incometds, 0), 2) AS totalincome,
              COALESCE(r.incomeadmin, 0) AS admincharge,
              COALESCE(r.incometds, 0) AS tds,
              COALESCE(r.amount, 0) AS netincome,
              COALESCE(r.per, 50) AS selfper,
              r.date,
              r.mid
         FROM dbo.tbl_merchanttranferincomewallet r
        WHERE r.regno = @regno
        ORDER BY r.mtiwid DESC
        LIMIT 500`,
      { regno: Plid }
    );
  } catch {
    mtiwRows = [];
  }

  // 3) Legacy proc rows if any
  let procRows = [];
  try {
    const rawProc = await proc('affiliate', 'USP_SMARTWORKINCOME', {
      startrowindex: page,
      maxrows: MaxRows,
      regno: Plid,
      searchfield: String(SearchField).trim(),
      searchvalue: String(SearchValue).trim(),
      fromdate: String(fromdate).trim(),
      todate: String(todate).trim(),
    });
    procRows = mapRows(rawProc, INCOME_PROPS).map((r) => ({ ...r, DATE: netDate(r.DATE) }));
  } catch {
    procRows = [];
  }

  const seenOrders = new Set();
  const combined = [];

  for (const q of qrRows) {
    if (q.orderno) seenOrders.add(String(q.orderno).toLowerCase());
    combined.push({
      ROWNUMBER: combined.length + 1,
      USERNAME: q.username || loginid,
      Name: q.name || memberName,
      MOBILE: q.mobile || memberMobile,
      DATE: netDate(q.date),
      ORDERNO: q.orderno,
      BILLAMOUNT: Number(q.billamount || 0),
      CP_POINTS: Number(q.cppoints || 0),
      SELF_PER: 50,
      TotalIncome: Number(q.totalincome || 0),
      ADMINCHARGE: Number(q.admincharge || 0),
      TDS: Number(q.tds || 0),
      NetIncome: Number(q.netincome || 0),
      MatchCount: 1,
      MERCHANTNAME: q.merchantname,
      MERCHANTMOBILE: q.merchantmobile,
      DIRECTMEMBERID: q.directmemberid,
      SOURCE: 'Self Cashback (50%)',
      STATUS: q.status || 'Approved',
    });
  }

  for (const m of mtiwRows) {
    if (m.orderno && seenOrders.has(String(m.orderno).toLowerCase())) continue;
    combined.push({
      ROWNUMBER: combined.length + 1,
      USERNAME: loginid,
      Name: memberName,
      MOBILE: memberMobile,
      DATE: netDate(m.date),
      ORDERNO: m.orderno || `CB-${m.id}`,
      BILLAMOUNT: Number(m.billamount || 0),
      CP_POINTS: Number(m.cppoints || 0),
      SELF_PER: Number(m.selfper || 50),
      TotalIncome: Number(m.totalincome || 0),
      ADMINCHARGE: Number(m.admincharge || 0),
      TDS: Number(m.tds || 0),
      NetIncome: Number(m.netincome || 0),
      MatchCount: 1,
      MERCHANTNAME: m.mid ? `Shop #${m.mid}` : 'ZzOON Shop',
      MERCHANTMOBILE: '',
      DIRECTMEMBERID: '',
      SOURCE: 'Self Cashback (50%)',
      STATUS: 'Credited In Wallet',
    });
  }

  for (const p of procRows) {
    combined.push({
      ...p,
      ROWNUMBER: combined.length + 1,
      SOURCE: 'Smart Work',
      STATUS: 'Credited In Wallet',
    });
  }

  await UtilityClass.GridNumbersPerPage();
  res.json([{ status: 'true', message: 'success', data: combined }]);
}));

module.exports = router;
