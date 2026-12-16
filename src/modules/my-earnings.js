'use strict';
/** Port of Controllers/MemberPanelCntrl/MyEarningsController.cs (6 routes) */
const express = require('express');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { query, proc } = require('../db');
const { mapRows, netDate } = require('../utils/shape');

const router = express.Router();

const S = (v) => (v === undefined || v === null || v === '' ? null : String(v));
const I = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  return /^[+-]?\d+$/.test(s) ? parseInt(s, 10) : null;
};
const toInt = (v) => {
  if (v === undefined || v === null) return 0;
  const s = String(v).trim();
  if (!/^[+-]?\d+$/.test(s)) throw new Error('Input string was not in a correct format.');
  return parseInt(s, 10);
};
const mapD = (rows, props, dates) => mapRows(rows, props).map((r) => {
  for (const d of dates) if (d in r) r[d] = netDate(r[d]);
  return r;
});

const WalletHistoryProps = ['ROWNUMBER', 'EarnedDate', 'EarnedMatchingPoints', 'EarnedDirectPoints', 'EarnedLevelPoints', 'EarnedTaskLevelPoints', 'EarnedGrowthLevelPoints', 'TotalEarnedPoints', 'Royality', 'CashReward', 'Status', 'PayId', 'id', 'EarnedBinaryLevelPoints', 'DAILYEARNEDROI', 'ISSKIP'];
const ReferralProps = ['ROWNUMBER', 'RDID', 'OPID', 'TOUSERNAME', 'TONAME', 'TOMOBILE', 'FROMUSERNAME', 'FROMNAME', 'FROMMOBILE', 'ORDERDATE', 'ORDERNO', 'ORDERAMOUNT', 'DATE', 'AMOUNT', 'ADMIN_AMT', 'TDS_AMT', 'INCOME', 'MERCHANTNAME', 'MERCHANTMOBILE', 'MERCHANTADDRESS', 'COMM_PER'];
const LevelHistoryProps = ['ROWNUMBER', 'FROMUSERNAME', 'PACKAGEAMT', 'COMMISSIONPERCENTAGE', 'COMMISSIONAMOUNT', 'ADMINCH', 'TDS', 'NETCOMMISSION', 'PARTICULAR', 'ishold', 'LEVEL', 'DATE', 'FROMNAME', 'TOUserName', 'TONAME', 'CITYNAME'];
const LevelIncomeProps = ['ROWNUMBER', 'FROMUSERNAME', 'PACKAGEAMT', 'COMMISSIONPERCENTAGE', 'COMMISSIONAMOUNT', 'ADMINCH', 'TDS', 'NETCOMMISSION', 'PARTICULAR', 'LEVEL', 'DATE'];
const AutoPurchaseProps = ['ROWNUMBER', 'USERNAME', 'Name', 'MOBILE', 'DATE', 'ADMINCHARGE', 'TDS', 'NetIncome', 'MatchCount', 'TotalIncome'];

/** Common prologue: returns normalized params or sends the "invalid" reply (returns null). */
function prep(req, res, invalidMsg) {
  const p = req.p;
  const plid = S(p.plid ?? req.user?.plid);
  if (plid == null) { res.json({ status: 'false', message: invalidMsg }); return null; }
  return {
    plid,
    SearchField: S(p.SearchField) ?? '',
    SearchValue: S(p.SearchValue) ?? '',
    fromdate: S(p.fromdate) ?? '',
    todate: S(p.todate) ?? '',
    page: I(p.page) ?? 1,
    MaxRows: 1000,
  };
}
// _Member_Master.Where(REGNO == Plid).FirstOrDefault() -> LOGINID ("" if none)
async function memberLoginId(Plid) {
  const rows = await query('affiliate', 'select loginid from member_master where regno = @plid limit 1', { plid: Plid });
  return rows.length > 0 ? rows[0].loginid : '';
}
const ok = (res, data) => res.json([{ status: 'true', message: 'success', data }]);

// auth
router.post('/api/DirectIncome', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid user'); if (!a) return;
  const Plid = toInt(a.plid);
  const loginid = await memberLoginId(Plid);
  let rows = null;
  if (!rows || (rows.length > 0 && rows[0].earneddate == null && rows[0].earneddirectpoints == null)) {
    rows = await query(
      'affiliate',
      `SELECT ROW_NUMBER() OVER (ORDER BY d.diid DESC) AS rownumber,
              d.date AS earneddate,
              0 AS earnedmatchingpoints,
              COALESCE(d.income, 0) AS earneddirectpoints,
              0 AS earnedlevelpoints,
              0 AS earnedtasklevelpoints,
              0 AS earnedgrowthlevelpoints,
              COALESCE(d.income, 0) AS totalearnedpoints,
              0 AS royality,
              0 AS cashreward,
              CASE WHEN d.status THEN 'Credited In Wallet' ELSE 'Pending' END AS status,
              COALESCE(d.payid, 0) AS payid,
              d.diid AS id
         FROM dbo.directincomes d
        WHERE lower(COALESCE(d.toid, '')) = lower(@lid)
          AND COALESCE(d.isskip, false) = false
        ORDER BY d.diid DESC
        LIMIT 500`,
      { lid: loginid || '' }
    );
  }
  const list = mapD(rows, WalletHistoryProps, ['EarnedDate']);
  ok(res, list);
}));

// auth
router.post('/api/ReferralIncome', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid User'); if (!a) return;
  const Plid = toInt(a.plid);
  const loginid = await memberLoginId(Plid);
  let rows = null;
  if (!rows || (rows.length > 0 && rows[0].income === undefined)) {
    rows = await query(
      'affiliate',
      `SELECT ROW_NUMBER() OVER (ORDER BY d.diid DESC) AS rownumber,
              d.diid AS rdid,
              d.opid,
              d.toid AS tousername,
              COALESCE(TRIM(CONCAT(COALESCE(mt.fname, ''), ' ', COALESCE(mt.lname, ''))), d.toid, '') AS toname,
              COALESCE(mt.mobile, '') AS tomobile,
              d.fromid AS fromusername,
              COALESCE(TRIM(CONCAT(COALESCE(mf.fname, ''), ' ', COALESCE(mf.lname, ''))), d.fromid, '') AS fromname,
              COALESCE(mf.mobile, '') AS frommobile,
              d.date AS orderdate,
              COALESCE(d.opid, '') AS orderno,
              COALESCE(d.kit_price, d.amount, 0) AS orderamount,
              d.date,
              COALESCE(d.amount, 0) AS amount,
              COALESCE(d.admin_amt, 0) AS admin_amt,
              COALESCE(d.tds_amt, 0) AS tds_amt,
              COALESCE(d.income, 0) AS income,
              COALESCE(NULLIF(split_part(d.remark, '|', 1), ''), 'Commerzaa') AS merchantname,
              ''::text AS merchantmobile,
              COALESCE(NULLIF(NULLIF(mf.cityname, ''), '0'), NULLIF(mf.statename, ''), 'Commerzaa') AS merchantaddress,
              COALESCE(d.comm_per, 20) AS comm_per
         FROM dbo.directincomes d
         LEFT JOIN dbo.member_master mt ON lower(mt.loginid) = lower(d.toid)
         LEFT JOIN dbo.member_master mf ON lower(mf.loginid) = lower(d.fromid)
        WHERE lower(COALESCE(d.toid, '')) = lower(@lid)
          AND COALESCE(d.isskip, false) = false
        ORDER BY d.diid DESC
        LIMIT 500`,
      { lid: loginid || '' }
    );
  }
  const list = mapD(rows, ReferralProps, ['ORDERDATE', 'DATE']);
  ok(res, list);
}));

// auth
router.post('/api/cashBackGenerationDistribution', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid User'); if (!a) return;
  const Plid = toInt(a.plid);
  const loginid = await memberLoginId(Plid);
  const mode = I(req.p.mode) ?? 1;
  let rows = null;
  try {
    rows = await proc('affiliate', 'usp_distibute_level_incomehistory', {
      loginid, startrowindex: a.page, maxrows: a.MaxRows,
      searchfield: a.SearchField.trim(), searchvalue: a.SearchValue.trim(),
      fromdate: a.fromdate.trim(), todate: a.todate.trim(),
      mode, levelincometype: 1,
    });
  } catch {
    rows = null;
  }
  if (!rows) {
    rows = await query(
      'affiliate',
      `SELECT ROW_NUMBER() OVER (ORDER BY li.liid DESC) AS rownumber,
              COALESCE(mm.username, li.toid, '') AS fromusername,
              COALESCE(li.amount, 0) AS packageamt,
              COALESCE(li.comm_per, 0) AS commissionpercentage,
              COALESCE(li.admin_amt, 0) + COALESCE(li.tds_amt, 0) + COALESCE(li.income, 0) AS commissionamount,
              COALESCE(li.admin_amt, 0) AS adminch,
              COALESCE(li.tds_amt, 0) AS tds,
              COALESCE(li.income, 0) AS netcommission,
              COALESCE(li.remark, '') AS particular,
              COALESCE(li.ishold, 0) AS ishold,
              COALESCE(li.level, 1) AS level,
              li.date,
              COALESCE(TRIM(CONCAT(COALESCE(mm.fname, ''), ' ', COALESCE(mm.lname, ''))), li.toid, '') AS fromname,
              COALESCE(li.fromid, '') AS tousername,
              COALESCE(TRIM(CONCAT(COALESCE(mm1.fname, ''), ' ', COALESCE(mm1.lname, ''))), li.fromid, '') AS toname,
              COALESCE(NULLIF(mm.cityname, '0'), 'N/A') AS cityname
         FROM dbo.level_income li
         LEFT JOIN dbo.member_master mm ON lower(mm.loginid) = lower(li.toid)
         LEFT JOIN dbo.member_master mm1 ON lower(mm1.loginid) = lower(li.fromid)
        WHERE COALESCE(li.ishold, 0) = 0
          AND COALESCE(li.levelincometype, 0) = 1
          AND lower(COALESCE(li.toid, '')) = lower(@lid)
        ORDER BY li.liid DESC
        LIMIT 500`,
      { lid: loginid || '' }
    );
  }
  const list = mapD(rows, LevelHistoryProps, ['DATE']);
  ok(res, list);
}));

// auth
router.post('/api/AutoGlobalIncome', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid User'); if (!a) return;
  const Plid = toInt(a.plid);
  await memberLoginId(Plid);
  const list = mapD(await proc('affiliate', 'usp_level_incomes', {
    plid: Plid, startrowindex: a.page, maxrows: a.MaxRows,
    searchfield: a.SearchField.trim(), searchvalue: a.SearchValue.trim(),
    fromdate: a.fromdate.trim(), todate: a.todate.trim(),
    mode: '1',
  }), LevelIncomeProps, ['DATE']);
  ok(res, list);
}));

// auth
router.post('/api/AutoPurchaseIncome', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid'); if (!a) return;
  const Plid = toInt(a.plid);
  await memberLoginId(Plid);
  // PORT-NOTE: OUT params @TOTALCOUNT/@TOTALINCOME/@TOTALNETINCOME are not requested (never returned).
  const list = mapD(await proc('affiliate', 'usp_auto_purchaseincome', {
    startrowindex: a.page, maxrows: a.MaxRows, regno: Plid,
    searchfield: a.SearchField.trim(), searchvalue: a.SearchValue.trim(),
    fromdate: a.fromdate.trim(), todate: a.todate.trim(),
  }), AutoPurchaseProps, ['DATE']);
  ok(res, list);
}));

// auth
router.post('/api/GenerationIncome', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid user'); if (!a) return;
  const Plid = toInt(a.plid);
  const loginid = await memberLoginId(Plid);
  const list = mapD(await proc('affiliate', 'usp_level_incomehistory', {
    loginid, startrowindex: a.page, maxrows: a.MaxRows,
    searchfield: a.SearchField.trim(), searchvalue: a.SearchValue.trim(),
    fromdate: a.fromdate.trim(), todate: a.todate.trim(),
    mode: '1', levelincometype: 1,
  }), LevelHistoryProps, ['DATE']);
  ok(res, list);
}));

// auth
router.post('/api/MemberBinaryPairHistory', auth, asyncHandler(async (req, res) => {
  const a = prep(req, res, 'Invalid user'); if (!a) return;
  const Plid = toInt(a.plid);
  const [node, history] = await Promise.all([
    query(
      'shopping',
      `SELECT regno, loginid, member_name, parent_regno, side, package_name, activated_amount, is_pair_eligible,
              left_total, right_total, left_carry, right_carry, total_pairs_matched, total_pair_income
       FROM dbo.commerza_binary_tree_nodes WHERE regno = @r LIMIT 1`,
      { r: Plid }
    ),
    query(
      'shopping',
      `SELECT id, pair_date, trigger_member_loginid, trigger_side, opening_left, opening_right,
              added_left, added_right, total_left, total_right, pairs_matched, flushed_pairs, pair_rate, pair_income,
              closing_left_carry, closing_right_carry, paired_members_json, status, note, created_at
       FROM dbo.commerza_binary_pair_history
       WHERE regno = @r
       ORDER BY id DESC LIMIT 200`,
      { r: Plid }
    ),
  ]);
  res.json([{
    status: 'true',
    message: 'success',
    node: node[0] || null,
    data: history,
  }]);
}));

module.exports = router;
