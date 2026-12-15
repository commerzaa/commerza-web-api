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

// auth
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
  let loginid = '';
  const row = await queryOne('affiliate', 'select loginid from member_master where regno = @regno limit 1', { regno: Plid });
  if (row != null) loginid = row.loginid;
  const MaxRows = 1000; // UtilityClass.GridPageSize();
  if (page == null) page = 1;

  const rows = await proc('affiliate', 'USP_SMARTWORKINCOME', {
    startrowindex: page,
    maxrows: MaxRows,
    regno: Plid, // Convert.ToInt32(Plid)
    searchfield: String(SearchField).trim(),
    searchvalue: String(SearchValue).trim(),
    fromdate: String(fromdate).trim(),
    todate: String(todate).trim(),
  });
  // PORT-NOTE: @TOTALCOUNT OUT was only parsed into an unused local (TotalRecord); not re-parsed here.
  const AllFreeList = mapRows(rows, INCOME_PROPS).map((r) => ({ ...r, DATE: netDate(r.DATE) }));
  await UtilityClass.GridNumbersPerPage();
  res.json([{ status: 'true', message: 'success', data: AllFreeList }]);
}));

module.exports = router;
