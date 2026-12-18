'use strict';
/** Port of Controllers/MemberPanelCntrl/MyCommunityController.cs (11 routes) */
const express = require('express');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { query, proc, scalar } = require('../db');
const { mapRows, netDate } = require('../utils/shape');
const DataUtility = require('../lib/DataUtility');

const router = express.Router();

// ---- helpers (ASP.NET binding / Convert semantics) ----
const S = (v) => (v === undefined || v === null || v === '' ? null : String(v));
const I = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  return /^[+-]?\d+$/.test(s) ? parseInt(s, 10) : null;
};
const toInt = (v) => { // Convert.ToInt32 / ToInt64 (null string => 0, bad format => throws)
  if (v === undefined || v === null) return 0;
  const s = String(v).trim();
  if (!/^[+-]?\d+$/.test(s)) throw new Error('Input string was not in a correct format.');
  return parseInt(s, 10);
};
const mapD = (rows, props, dates) => mapRows(rows, props).map((r) => {
  for (const d of dates) if (d in r) r[d] = netDate(r[d]);
  return r;
});

const MyDownlineProps = ['rownumber', 'EmpLevel', 'LoginId', 'Name', 'Emailid', 'mobile', 'Regdate', 'DOC', 'Active', 'Status', 'paystatus', 'UserName', 'ImageName', 'SpLoginId', 'SpEmailid', 'SpMobile', 'SpRegdate', 'SpUserName', 'Help_Amount', 'Confirm_Amount', 'ISDcode', 'COUNTRYNAME', 'TITLE', 'KITPRICE', 'JoiningType', 'SIDE', 'STATENAME', 'CITYNAME'];
const UnilevelProps = ['RegNo', 'LoginId', 'Name', 'ImageName', 'USERNAME', 'Regdate', 'PPV', 'PDAP', 'INTRO_REFID', 'PLID', 'TotalDirectCount', 'TotalReferralCount', 'FNAME', 'Activationdate', 'MOBILE', 'EMAILID', 'ACTIVE', 'STATUS', 'PARENTUSERNAME'];
const AllDownlineProps = ['rownumber', 'LoginId', 'sponserID', 'rootID', 'EmpLevel', 'Name', 'Mobile', 'CityName', 'RegDate', 'status', 'EmailID', 'DOC', 'TLBV', 'CLBV', 'TRBV', 'CRBV', 'PaidBV', 'userName', 'kitprice', 'kitname', 'regno', 'side', 'spounser_userName', 'root_userName', 'LCount', 'RCount', 'SideName', 'TITLE', 'PackageAmt', 'STATENAME'];
const RePurchaseProps = ['RowNumber', 'ORDERDATE', 'ORDERNO', 'ORDERAMOUNT', 'BV', 'PV', 'CashBack', 'Mobile', 'MERCHANTNAME', 'ADDRESS', 'MERCHANTMOBILE'];
const MerchantProps = ['ROWNUMBER', 'TOTALAMOUNT', 'PER', 'CPOINT', 'AMOUNT', 'ORDERNO', 'DATE', 'REMARKS', 'MID', 'MERCHANTNAME', 'ADDRESS', 'MERCHANTMOBILE', 'USERNAME', 'NAME', 'MOBILE', 'EMAILID'];

async function logError(req, e, procName) {
  const ut = new DataUtility();
  await ut.ErrorInsert(0, e.message, procName, 0, req.path);
}

// LeftRight filter: the member page sends 'Left' / 'Right' ('' = both); legacy callers sent 0 / 1 / 2.
const sideCode = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'left' || s === '1') return 1;
  if (s === 'right' || s === '2') return 2;
  return 0;
};

// Shared body of DirectRefferalList / AutoPurchaseNode (USP_DIRECT_TREE_LIST)
// PORT-NOTE: the procedure looks the member up by user name. DirectRefferalList read it from an optional `username` field and
// AutoPurchaseNode passed the plid, so both returned nothing for the member page; when the value is not a known user name the
// member is resolved from the (token-pinned) plid instead.
async function directTreeList(loginId, p, b) {
  let username = loginId === null || loginId === undefined ? '' : String(loginId);
  let me = username !== ''
    ? await query('affiliate', 'SELECT regno, loginid, username FROM dbo.member_master WHERE lower(username) = lower(@u) OR lower(loginid) = lower(@u) LIMIT 1', { u: username })
    : [];
  if (!me.length) {
    const plid = Number(p.plid);
    if (Number.isFinite(plid)) {
      me = await query('affiliate', 'SELECT regno, loginid, username FROM dbo.member_master WHERE regno = @r LIMIT 1', { r: plid });
    }
  }
  if (!me.length) return [];
  const sponsorRegno = Number(me[0].regno);
  const side = sideCode(b.LeftRight);
  const page = Math.max(1, Number(b.page) || 1);
  const maxRows = Math.max(1, Number(b.maxRows) || 100);
  const offset = (page - 1) * maxRows;

  const where = ['(m.introregno = @sponsorRegno OR lower(COALESCE(m.sponserid, \'\')) = lower(@sponsorLogin))'];
  const params = {
    sponsorRegno,
    sponsorLogin: String(me[0].loginid || me[0].username || ''),
    limit: maxRows,
    offset,
  };

  if (side === 1 || side === 2) {
    where.push('COALESCE(m.side, 1) = @side');
    params.side = side;
  }
  if (b.name && b.name.trim()) {
    where.push('(m.username ILIKE @qName OR m.loginid ILIKE @qName OR TRIM(CONCAT(COALESCE(m.fname,\'\'), \' \', COALESCE(m.lname,\'\'))) ILIKE @qName)');
    params.qName = `%${b.name.trim()}%`;
  }
  if (b.SearchValue && b.SearchValue.trim()) {
    const sv = `%${b.SearchValue.trim()}%`;
    params.sv = sv;
    if (b.SearchField === 'UserName') where.push('(m.username ILIKE @sv OR m.loginid ILIKE @sv)');
    else if (b.SearchField === 'Name') where.push('TRIM(CONCAT(COALESCE(m.fname,\'\'), \' \', COALESCE(m.lname,\'\'))) ILIKE @sv');
    else if (b.SearchField === 'Mobile') where.push('m.mobile ILIKE @sv');
    else where.push('(m.username ILIKE @sv OR m.loginid ILIKE @sv OR m.mobile ILIKE @sv OR TRIM(CONCAT(COALESCE(m.fname,\'\'), \' \', COALESCE(m.lname,\'\'))) ILIKE @sv)');
  }
  if (b.fromdate && /^\d{4}-\d{2}-\d{2}/.test(b.fromdate.trim())) {
    where.push('m.regdate::date >= @fromdate::date');
    params.fromdate = b.fromdate.trim().slice(0, 10);
  }
  if (b.todate && /^\d{4}-\d{2}-\d{2}/.test(b.todate.trim())) {
    where.push('m.regdate::date <= @todate::date');
    params.todate = b.todate.trim().slice(0, 10);
  }
  if (b.Status === 1) where.push('NOT COALESCE(m.active, false)');
  else if (b.Status === 2) where.push('COALESCE(m.active, false)');

  const rows = await query(
    'affiliate',
    `SELECT
       ROW_NUMBER() OVER (ORDER BY m.regno DESC)::bigint AS rownumber,
       1::int AS emplevel,
       m.loginid::text AS loginid,
       TRIM(CONCAT(COALESCE(m.fname,''), ' ', COALESCE(m.lname,'')))::text AS name,
       COALESCE(m.emailid,'')::text AS emailid,
       COALESCE(m.mobile,'')::text AS mobile,
       COALESCE(m.regdate, NOW()) AS regdate,
       COALESCE(m.doc, NOW()) AS doc,
       COALESCE(m.active, true) AS active,
       COALESCE(m.status, true) AS status,
       CASE WHEN EXISTS (SELECT 1 FROM dbo.tbl_allsubscriptionmaster s WHERE s.regno = m.regno AND COALESCE(s.isactive::int,1)=1) THEN 'Paid' ELSE 'Free' END::text AS paystatus,
       COALESCE(m.username, m.loginid)::text AS username,
       COALESCE(m.imagename,'')::text AS imagename,
       COALESCE(sp.loginid,'')::text AS sploginid,
       COALESCE(sp.emailid,'')::text AS spemailid,
       COALESCE(sp.mobile,'')::text AS spmobile,
       COALESCE(sp.regdate, NOW()) AS spregdate,
       COALESCE(sp.username,'')::text AS spusername,
       0::numeric AS help_amount,
       0::numeric AS confirm_amount,
       '+91'::text AS isdcode,
       'India'::text AS countryname,
       COALESCE(km.title, COALESCE(m.title,''))::text AS title,
       COALESCE(m.kitprice, 0)::numeric AS kitprice,
       'Direct'::text AS joiningtype,
       CASE WHEN COALESCE(m.side,1) = 2 THEN 'Right' ELSE 'Left' END::text AS side,
       COALESCE(m.statename,'')::text AS statename,
       COALESCE(m.cityname,'')::text AS cityname
     FROM dbo.member_master m
     LEFT JOIN dbo.member_master sp ON sp.regno = m.introregno
     LEFT JOIN dbo.kit_master km ON km.kid = m.kid
     WHERE ${where.join(' AND ')}
     ORDER BY m.regno DESC
     LIMIT @limit OFFSET @offset`,
    params
  );

  return mapD(rows, MyDownlineProps, ['DOC']);
}

// auth
router.post('/api/DirectRefferalList', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) return res.json({ status: 'false', message: 'Invalid user' });
  const b = {
    ddlcustpage: I(p.ddlcustpage) ?? 100,
    Status: I(p.Status) ?? 0,
    SearchField: S(p.SearchField) ?? '',
    SearchValue: S(p.SearchValue) ?? '',
    fromdate: S(p.fromdate) ?? '',
    todate: S(p.todate) ?? '',
    name: S(p.name) ?? '',
    Emailid: S(p.Emailid) ?? '',
    SponserID: S(p.SponserID) ?? '',
    ReferralType: I(p.ReferralType) ?? 0,
    LeftRight: S(p.LeftRight) ?? '0',
    page: I(p.page) ?? 1,
    levelnumber: '0',
  };
  b.maxRows = b.ddlcustpage;
  let loginid = S(p.username);
  if (!loginid) {
    const row = await query('affiliate', 'select username, loginid from member_master where regno = @plid limit 1', { plid: toInt(plid) });
    if (row.length > 0) loginid = row[0].username || row[0].loginid;
  }
  const list = await directTreeList(loginid || '', p, b);
  res.json([{ Status: 'true', status: 'true', data: list }]);
}));

// auth
router.post('/api/MyDownlineList', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) return res.json({ status: 'false', message: 'Invalid user' });
  const fromdate = S(p.fromdate) ?? '';
  const todate = S(p.todate) ?? '';
  const SearchField = S(p.SearchField) ?? '';
  const SearchValue = S(p.SearchValue) ?? '';
  const Side = I(p.Side) ?? 0;
  const Level = S(p.Level) ?? '';
  const ActivationStatus = S(p.ActivationStatus) ?? '0';
  const page = I(p.page) ?? 1;

  const Plid = toInt(plid);
  let loginid = '';
  const row = await query('affiliate', 'select username from member_master where regno = @plid limit 1', { plid: Plid });
  if (row.length > 0) loginid = row[0].username;
  const MaxRows = 100;

  // PORT-NOTE: OUT params (@TotalCount, @TotalLRBV, @TOTALLRINCOME, @totalInvesment) are not requested;
  // they were only parsed and never returned.
  const LRMember = mapD(await proc('affiliate', 'usp_new_member_get_member_downlinelist_side_wise', {
    loginid,
    startrowindex: page,
    maxrows: MaxRows,
    searchfield: SearchField,
    searchvalue: SearchValue,
    fromdate: fromdate.trim(),
    todate: todate.trim(),
    levenumber: toInt(Level === '' ? '0' : Level),
    side: Side,
    name: '',
    username: '',
    emailid: '',
    sponserid: '',
    checkadminside: 0,
    activationstatus: toInt(ActivationStatus),
    userdownlinemember: '',
    orderbydate: '',
    fromlevel: 0,
    tolevel: 0,
    orderbylevel: 0,
    mainsearch: '',
  }), AllDownlineProps, ['DOC']);

  let treestatus = false;
  const ts = await scalar('affiliate', 'select status from tbl_submenurole_memberpanel where sid in (12,98) limit 1');
  const TreeStatus = ts == null ? 0 : (ts === true ? 1 : (ts === false ? 0 : Number(ts)));
  treestatus = TreeStatus === 1;
  res.json([{ status: 'true', treeviewstatus: treestatus, data: LRMember }]);
}));

// auth
router.post('/api/AutoPurchaseNode', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) return res.json({ status: 'false', message: 'Invalid user' });
  const b = {
    ddlcustpage: I(p.ddlcustpage) ?? 100,
    Status: I(p.Status) ?? 0,
    SearchField: S(p.SearchField) ?? '',
    SearchValue: S(p.SearchValue) ?? '',
    fromdate: S(p.fromdate) ?? '',
    todate: S(p.todate) ?? '',
    name: S(p.Username) ?? '',
    Emailid: S(p.Emailid) ?? '',
    SponserID: S(p.SponserID) ?? '',
    ReferralType: 1, // forced to 1 in legacy code
    LeftRight: S(p.LeftRight) ?? '0',
    page: I(p.page) ?? 1,
    levelnumber: '0',
  };
  b.maxRows = b.ddlcustpage;
  const Plid = toInt(plid);
  const row = await query('affiliate', 'select username, loginid from member_master where regno = @plid limit 1', { plid: Plid });
  const loginid = row.length > 0 ? (row[0].username || row[0].loginid || String(Plid)) : String(Plid);
  const list = await directTreeList(loginid, p, b);
  res.json([{ status: 'true', data: list }]);
}));

// auth
router.post('/api/OnlineShoppingCP_points', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) return res.json({ status: 'false', message: 'Invalid user' });
  const SearchField = S(p.SearchField) ?? '';
  const SearchValue = S(p.SearchValue) ?? '';
  const RoleMaster = S(p.RoleMaster) ?? '';
  const fromDate = S(p.fromDate) ?? '';
  const toDate = S(p.toDate) ?? '';
  const MaxRows = 100;
  const page = I(p.page) ?? 1;
  const responseData = [];
  try {
    const Plid = toInt(plid);
    const list = mapD(await proc('affiliate', 'sp_userrepurchase_details', {
      startrowindex: page,
      maxrows: MaxRows,
      searchfield: SearchField.trim(),
      searchvalue: SearchValue.trim(),
      rolename: RoleMaster.trim(),
      fromdate: fromDate.trim(),
      todate: toDate.trim(),
      regno: Plid,
    }), RePurchaseProps, ['ORDERDATE']);
    responseData.push({ status: 'true', message: 'success', data: list });
  } catch (e) {
    console.error(e);
    await logError(req, e, 'insert_email_newsletter');
    responseData.push({ status: 'false', message: 'error', _error: e.message });
  }
  res.json(responseData);
}));

// auth
router.post('/api/MerchantTransferCashback', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) return res.json({ status: 'false', message: 'Invalid User' });
  const SearchField = S(p.SearchField) ?? '';
  const SearchValue = S(p.SearchValue) ?? '';
  const fromDate = S(p.fromDate) ?? '';
  const toDate = S(p.toDate) ?? '';
  const MaxRows = 1000;
  const page = I(p.page) ?? 1;
  const responseData = [];
  try {
    const Plid = toInt(plid);
    let rows = null;
    try {
      rows = await proc('affiliate', 'sp_usermertant_details', {
        regno: Plid,
        startrowindex: page,
        maxrows: MaxRows,
        searchfield: SearchField.trim(),
        searchvalue: SearchValue.trim(),
        fromdate: fromDate.trim(),
        todate: toDate.trim(),
      });
    } catch {
      rows = null;
    }
    if (!rows) {
      const mtiw = await query(
        'affiliate',
        `SELECT ROW_NUMBER() OVER (ORDER BY r.mtiwid DESC) AS rownumber,
                COALESCE(r.totalamount, 0) AS totalamount,
                COALESCE(r.per, 50) AS per,
                COALESCE(r.cpoint, 0) AS cpoint,
                COALESCE(r.amount, 0) AS amount,
                COALESCE(r.orderno, '') AS orderno,
                r.date,
                COALESCE(r.mid, 0) AS mid,
                COALESCE(mm.username, '') AS username,
                COALESCE(mm.fname, '') AS name,
                COALESCE(mm.mobile, '') AS mobile,
                COALESCE(mm.emailid, '') AS emailid
           FROM dbo.tbl_merchanttranferincomewallet r
           JOIN dbo.member_master mm ON mm.regno = r.regno
          WHERE r.regno = @regno
          ORDER BY r.mtiwid DESC
          LIMIT 500`,
        { regno: Plid }
      );
      const mids = [...new Set(mtiw.map((x) => Number(x.mid || 0)).filter((x) => x > 0))];
      let shopMap = {};
      if (mids.length) {
        const shops = await query('shopping', 'SELECT pmid, companyname, address, mobileno FROM dbo.portal_master WHERE pmid = ANY(@mids::bigint[])', { mids });
        shopMap = Object.fromEntries(shops.map((s) => [Number(s.pmid), s]));
      }
      rows = mtiw.map((r) => {
        const s = shopMap[Number(r.mid || 0)] || {};
        return {
          ...r,
          merchantname: s.companyname || (r.mid ? `Shop #${r.mid}` : 'Commerzaa'),
          address: s.address || '',
          merchantmobile: s.mobileno || '',
        };
      });
    }
    const list = mapD(rows, MerchantProps, ['DATE']);
    responseData.push({ status: 'true', message: 'success', data: list });
  } catch (e) {
    console.error(e);
    await logError(req, e, 'insert_email_newsletter');
    responseData.push({ status: 'false', message: 'error', _error: e.message });
  }
  res.json(responseData);
}));

// Tree helpers
async function tree(procName, plid, username, mode) {
  return mapRows(await proc('affiliate', procName, { plid, username, mode }), UnilevelProps);
}
async function treeWithLookup(lookupProc, treeProc, req, res) {
  const username = S(req.p.username) ?? '';
  let Plid = I(req.p.Plid ?? req.p.plid ?? req.user?.plid);
  if (Plid === null) {
    // non-nullable Int64 action parameter missing / invalid => Web API model binding failure
    return res.status(400).json({ Message: 'The request is invalid.' });
  }
  if (username !== '') {
    const r = await proc('affiliate', lookupProc, { plid: 0, username, mode: 1 });
    const first = r[0];
    Plid = first ? Number(first[Object.keys(first)[0]]) : 0; // FirstOrDefault<Int64>
  }
  const data = await tree(treeProc, Plid, username, 2);
  return res.json([{ status: 'true', message: 'success', data }]);
}

// auth
router.post('/api/GenerationSystem', auth, asyncHandler(async (req, res) => {
  await treeWithLookup('usp_createleveltree', 'usp_creategernationtree_level', req, res);
}));

// auth
router.post('/api/GenSystemGettreeview', auth, asyncHandler(async (req, res) => {
  const regNo = I(req.p.RegNo) ?? Number(req.user?.plid || 0);
  const data = await require('../lib/generationTree').getGenerationTreeView(regNo, 2);
  res.json([{ status: 'true', message: 'success', data }]);
}));

// auth
router.post('/api/GenSystemGetUserdetails', auth, asyncHandler(async (req, res) => {
  const data = await require('../lib/generationTree').searchGenerationTree(S(req.p.username) ?? '');
  res.json([{ status: 'true', message: 'success', data }]);
}));

// auth
router.post('/api/AutoGlobalSystem', auth, asyncHandler(async (req, res) => {
  await treeWithLookup('usp_createleveltreematrix_level', 'usp_createleveltreematrix_level', req, res);
}));

// auth
router.post('/api/AGlobalGettreeview', auth, asyncHandler(async (req, res) => {
  const data = await tree('usp_createleveltreematrix_level', I(req.p.RegNo) ?? 0, '', 5);
  res.json([{ status: 'true', message: 'success', data }]);
}));

// auth
router.post('/api/AGlobalGetUserdetails', auth, asyncHandler(async (req, res) => {
  const data = await tree('usp_createleveltreematrix_level', 0, S(req.p.username) ?? '', 4);
  res.json([{ status: 'true', message: 'success', data }]);
}));

// auth - Auto Purchase System
router.post('/api/AutoPurchaseSystem', auth, asyncHandler(async (req, res) => {
  await treeWithLookup('usp_createleveltree', 'usp_autopurchasetree_level', req, res);
}));

router.post('/api/APurchaseGettreeview', auth, asyncHandler(async (req, res) => {
  const data = await tree('usp_autopurchasetree_level', I(req.p.RegNo) ?? 0, '', 5);
  res.json([{ status: 'true', message: 'success', data }]);
}));

router.post('/api/APurchaseGetUserdetails', auth, asyncHandler(async (req, res) => {
  const data = await tree('usp_autopurchasetree_level', 0, S(req.p.username) ?? '', 4);
  res.json([{ status: 'true', message: 'success', data }]);
}));

// auth - QR Request Report
const QRRequestProps = ['RowNumber', 'DATE', 'CashBackPoint', 'MerchantName', 'MerchantMobile', 'PLACE', 'ProcessAction'];
router.post('/api/QRRequestReport', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) return res.json({ status: 'false', message: 'Invalid user' });
  const fromdate = S(p.fromDate ?? p.fromdate) ?? '';
  const todate = S(p.toDate ?? p.todate) ?? '';
  const page = I(p.page) ?? 1;
  const maxrows = I(p.ddlcustpage) ?? 100;
  const regno = toInt(plid);
  let rows = null;
  try {
    rows = await proc('affiliate', 'usp_qr_request_report', {
      regno,
      fromdate: fromdate.trim(),
      todate: todate.trim(),
      startrowindex: page,
      maxrows,
    });
  } catch {
    rows = null;
  }
  if (!rows) {
    await require('./partnerCashback').ensureCashbackSchema();
    rows = await query(
      'shopping',
      `SELECT ROW_NUMBER() OVER (ORDER BY r.id DESC) AS rownumber,
              r.created_at AS date,
              COALESCE(r.cp_points, 0) AS cashbackpoint,
              COALESCE(pm.companyname, 'Shop #' || r.pmid::text) AS merchantname,
              COALESCE(pm.mobileno, '') AS merchantmobile,
              COALESCE(NULLIF(pm.areaname, ''), NULLIF(pm.address, ''), '') AS place,
              r.status AS processaction
         FROM dbo.commerza_qr_cashback_requests r
         LEFT JOIN dbo.portal_master pm ON pm.pmid = r.pmid
        WHERE (r.customer_regno = @regno OR r.referral_member_regno = @regno)
          AND (@from = '' OR r.created_at::date >= @from::date)
          AND (@to = '' OR r.created_at::date <= @to::date)
        ORDER BY r.id DESC
        LIMIT @lim`,
      { regno, from: fromdate.trim(), to: todate.trim(), lim: maxrows }
    );
  }
  const list = mapRows(rows, QRRequestProps);
  res.json([{ status: 'true', message: 'success', data: list }]);
}));

module.exports = router;
