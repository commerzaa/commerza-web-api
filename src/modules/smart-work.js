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
    const [mmRows, bizPkgRows, cpRows, qrRows] = await Promise.all([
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
    ]);
    const pkgSet = new Set([
      ...mmRows.filter((r) => Number(r.kid || 0) > 0 || Number(r.kitprice || 0) > 0).map((r) => Number(r.regno)),
      ...bizPkgRows.map((r) => Number(r.regno)),
    ]);
    const cbSet = new Set([
      ...cpRows.map((r) => Number(r.regno)),
      ...qrRows.map((r) => Number(r.regno)),
    ]);
    for (const node of mapped) {
      const id = Number(node.regNo || 0);
      const hasPackage = pkgSet.has(id);
      const hasCashback = cbSet.has(id);
      node.hasPackage = hasPackage;
      node.hasCashback = hasCashback;
      node.activationType = hasPackage ? 'package' : hasCashback ? 'cashback' : 'free';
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
              COALESCE(pm.companyname, 'Commerzaa Shop') AS merchantname,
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
      MERCHANTNAME: m.mid ? `Shop #${m.mid}` : 'Commerzaa Shop',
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
