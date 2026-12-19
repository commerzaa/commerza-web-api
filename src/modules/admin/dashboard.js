'use strict';
// Ported from MLM_Adminpanel\Common\Controllers\AdminPanel\Dashboard.cs (class DashboardController => /admin/Dashboard/...)
// Database: affiliate (Db_Affiliate).
const express = require('express');
const db = require('../../db');
const asyncHandler = require('../../middleware/asyncHandler');
const { mapRows, mapRow } = require('../../utils/shape');
const { adminAuth } = require('./_shared/admin-session');
const { ensureCommerzaSchema } = require('../../lib/commerzaSchema');

const router = express.Router();
const DB = 'affiliate';
const C = 'Dashboard';
const SHOPPING_DB = 'shopping';
const REPORT_PAGE_SIZE = 25;
const REPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** C# model property lists (Dashboard.cs) */
const MEMBER_DETAILS_PROPS = ['ID', 'DATE', 'ACTIVEMEMBER', 'INACTIVEMEMBER', 'BLOCKMEMBER'];
const ADMINDASHBOARD_CONTENT_PROPS = ['ADCID', 'SECTIONNAME', 'STATUS'];
const WALLET_SUMMARY_PROPS = ['Ewallet', 'GrowthWallet', 'ShoppingWallet', 'CommissionWallet', 'PerEwallet', 'PerGrowthWallet', 'PerShoppingWallet',
  'PerCommissionWallet'];
const EWALLET_MEMBER_PROPS = ['USERNAME', 'Available_Fund'];
const GROWTHWA_MEMBER_PROPS = ['USERNAME', 'AvailableCoinWallet'];
const SHOPPINGWA_MEMBER_PROPS = ['USERNAME', 'TotalAvailableShoppingPoints'];
const COMMISSIONWA_MEMBER_PROPS = ['USERNAME', 'AvailableCommissionWallet'];
// (MemberLogHistory1, VISITORGRAPH, IncomeType, INCOMEREPORT, status, Dynamic_wallet: model classes declared in Dashboard.cs, unused here)

/** DBO.USPALLMEMBERDETAILS @MODE */
const mode = (m) => db.proc(DB, 'USPALLMEMBERDETAILS', { MODE: m });

/** SqlQuery<T>(...).FirstOrDefault() for a scalar T: first column of the first row; no row => default(T) */
async function first(m, kind) {
  const rows = await mode(m);
  if (!rows.length) return kind === 'string' ? null : 0;
  const v = rows[0][Object.keys(rows[0])[0]];
  if (kind === 'string') return v === null || v === undefined ? null : String(v);
  if (v === null || v === undefined) {
    throw new Error(`The cast to value type 'System.${kind === 'int' ? 'Int32' : 'Decimal'}' failed because the materialized value is null.`);
  }
  return Number(v);
}

function reportDate(value) {
  const date = String(value || '').trim();
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!REPORT_DATE_RE.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return false;
  }
  return date;
}

function reportPagination(req) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || REPORT_PAGE_SIZE));
  return { page, limit, offset: (page - 1) * limit };
}

async function memberWalletSnapshots(regnos) {
  const ids = [...new Set(regnos.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return new Map();
  const [members, performance, debits] = await Promise.all([
    db.query('affiliate',
      `SELECT regno, COALESCE(NULLIF(loginid, ''), 'CO' || regno::text) AS loginid,
              TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(lname, ''))) AS member_name
       FROM dbo.member_master WHERE regno = ANY(@ids::bigint[])`,
      { ids }),
    db.query('affiliate',
      `SELECT regno, COALESCE(pairincome, 0) AS pair_income,
              COALESCE(availablecommissionwallet, 0) AS wallet_balance
       FROM dbo.member_performance WHERE regno = ANY(@ids::bigint[])`,
      { ids }),
    db.query('affiliate',
      `SELECT regno, COALESCE(SUM(dr_amount), 0) AS wallet_debits
       FROM dbo.money_statements
       WHERE regno = ANY(@ids::bigint[]) AND lower(COALESCE(crdrtype, '')) = 'dr'
       GROUP BY regno`,
      { ids }),
  ]);
  const result = new Map();
  for (const row of members) {
    result.set(Number(row.regno), {
      loginId: row.loginid || '',
      memberName: row.member_name || row.loginid || '',
      recordedPairIncome: 0,
      walletBalance: 0,
      walletDebits: 0,
    });
  }
  for (const row of performance) {
    const snapshot = result.get(Number(row.regno)) || { loginId: '', memberName: '', recordedPairIncome: 0, walletBalance: 0, walletDebits: 0 };
    snapshot.recordedPairIncome = Number(row.pair_income || 0);
    snapshot.walletBalance = Number(row.wallet_balance || 0);
    result.set(Number(row.regno), snapshot);
  }
  for (const row of debits) {
    const snapshot = result.get(Number(row.regno)) || { loginId: '', memberName: '', recordedPairIncome: 0, walletBalance: 0, walletDebits: 0 };
    snapshot.walletDebits = Number(row.wallet_debits || 0);
    result.set(Number(row.regno), snapshot);
  }
  return result;
}

async function memberPairIncomeTotals(regnos) {
  if (!regnos.length) return new Map();
  const rows = await db.query(
    SHOPPING_DB,
    `SELECT regno, COALESCE(SUM(pair_income) FILTER (WHERE status = 'credited'), 0) AS expected_pair_income,
            MIN(pair_date) FILTER (WHERE status = 'credited' AND pair_income > 0) AS first_cashback_date
     FROM dbo.commerza_binary_pair_history
     WHERE regno = ANY(@ids::bigint[])
     GROUP BY regno`,
    { ids: regnos }
  );
  return new Map(rows.map((row) => [Number(row.regno), {
    expectedPairIncome: Number(row.expected_pair_income || 0),
    firstCashbackDate: row.first_cashback_date || null,
  }]));
}

async function memberPairIncomeAudit(regnos) {
  const ids = [...new Set(regnos.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const chunks = [];
  for (let i = 0; i < ids.length; i += 500) chunks.push(ids.slice(i, i + 500));
  const results = await Promise.all(chunks.map(async (chunk) => {
    const [expected, recorded] = await Promise.all([
      memberPairIncomeTotals(chunk),
      db.query(
        'affiliate',
        `SELECT regno, COALESCE(pairincome, 0) AS pair_income
         FROM dbo.member_performance WHERE regno = ANY(@ids::bigint[])`,
        { ids: chunk }
      ),
    ]);
    const recordedByMember = new Map(recorded.map((row) => [Number(row.regno), Number(row.pair_income || 0)]));
    return chunk.filter((regno) => Math.abs((recordedByMember.get(regno) || 0) - (expected.get(regno)?.expectedPairIncome || 0)) > 0.01).length;
  }));
  return results.reduce((sum, count) => sum + count, 0);
}

function reportDates(req, res) {
  const fromDate = reportDate(req.query.fromDate);
  const toDate = reportDate(req.query.toDate);
  if (fromDate === false || toDate === false || (fromDate && toDate && fromDate > toDate)) {
    res.status(400).json({ status: 'false', message: 'Enter a valid date range (YYYY-MM-DD).' });
    return null;
  }
  return { fromDate, toDate };
}

function moneyNumber(value) {
  return Number((Number(value || 0) + Number.EPSILON).toFixed(2));
}

async function dashboardSalesTotal() {
  const row = await db.queryOne(
    DB,
    `SELECT COALESCE(SUM(a.totalpaidinyourcurrency), 0) AS total_sales
     FROM dbo.tbl_allsubscriptionmaster a
     WHERE a.status = 1
       AND a.isapproved = 1
       AND COALESCE(a.isordercanceled, 0) = 0`,
    {}
  );
  return moneyNumber(row?.total_sales);
}

async function dashboardMemberSummary() {
  // Activation sets member_master.active and records the package ID in member_master.kid.
  const row = await db.queryOne(
    DB,
    `SELECT COUNT(*)::int AS total_members,
            COUNT(*) FILTER (
              WHERE m.status IS DISTINCT FROM FALSE
                AND m.active IS TRUE
                AND COALESCE(m.kid, 0) > 0
            )::int AS paid_members,
            COUNT(*) FILTER (
              WHERE m.status IS DISTINCT FROM FALSE
                AND NOT (m.active IS TRUE AND COALESCE(m.kid, 0) > 0)
            )::int AS free_members,
            COUNT(*) FILTER (WHERE m.status IS FALSE)::int AS blocked_members
     FROM dbo.member_master m`,
    {}
  );
  return {
    total: Number(row?.total_members || 0),
    paid: Number(row?.paid_members || 0),
    free: Number(row?.free_members || 0),
    blocked: Number(row?.blocked_members || 0),
  };
}

async function dashboardTopEarners(column, incomeField) {
  const rows = await db.query(
    DB,
    `WITH ranked AS (
       SELECT mm.username, COALESCE(mp.${column}, 0)::numeric AS amount
       FROM dbo.member_performance mp
       JOIN dbo.member_master mm ON mm.regno = mp.regno
       ORDER BY mp.${column} DESC NULLS LAST, mm.regno
       LIMIT 4
     ), total AS (
       SELECT COALESCE(SUM(amount), 0) AS amount FROM ranked
     )
     SELECT ranked.username, ranked.amount,
            CASE WHEN total.amount > 0 THEN ranked.amount * 100 / total.amount ELSE 0 END AS percentage
     FROM ranked CROSS JOIN total
     ORDER BY ranked.amount DESC`,
    {}
  );
  return rows.map((row) => ({
    USERNAME: row.username || '',
    [incomeField]: moneyNumber(row.amount),
    PERCENTAGE: moneyNumber(row.percentage),
  }));
}

// Partner Panel /cashback/transfer creates one gross IWT debit and separately
// records the recipient, direct-referral, and generation wallet credits.
router.get('/admin/AdminPanel/Income-Wallet-Transfer-Summary', adminAuth, asyncHandler(async (_req, res) => {
  const [summary, recentTransfers] = await Promise.all([
    db.queryOne(
      'affiliate',
      `WITH transfers AS (
         SELECT processid, regno, typeid, processdate, dr_amount, referencenumber, balance
         FROM dbo.money_statements
         WHERE lower(COALESCE(type, '')) = 'cashback distribution'
           AND lower(COALESCE(crdrtype, '')) = 'dr'
           AND upper(COALESCE(referencenumber, '')) LIKE 'IWT-%'
       ), splits AS (
         SELECT t.referencenumber,
                COALESCE(SUM(ms.cr_amount) FILTER (WHERE ms.referencenumber = t.referencenumber || '-SELF'), 0) AS recipient_amount,
                COALESCE(SUM(ms.cr_amount) FILTER (WHERE ms.referencenumber = t.referencenumber || '-DR'), 0) AS referral_amount,
                COALESCE(SUM(ms.cr_amount) FILTER (WHERE ms.referencenumber ~ ('^' || t.referencenumber || '-L[0-9]+$')), 0) AS generation_amount
         FROM transfers t
         LEFT JOIN dbo.money_statements ms
           ON ms.referencenumber LIKE t.referencenumber || '-%'
          AND lower(COALESCE(ms.crdrtype, '')) = 'cr'
         GROUP BY t.referencenumber
       )
       SELECT COUNT(*)::int AS transfer_count,
              COALESCE(SUM(t.dr_amount), 0) AS total_transferred,
              COALESCE(SUM(s.recipient_amount), 0) AS recipient_amount,
              COALESCE(SUM(s.referral_amount), 0) AS referral_amount,
              COALESCE(SUM(s.generation_amount), 0) AS generation_amount,
              COALESCE(SUM(GREATEST(0, t.dr_amount - s.recipient_amount - s.referral_amount - s.generation_amount)), 0) AS admin_retained,
              COUNT(*) FILTER (WHERE s.recipient_amount <= 0)::int AS missing_recipient_credit
       FROM transfers t
       JOIN splits s ON s.referencenumber = t.referencenumber`
    ),
    db.query(
      'affiliate',
      `SELECT t.processid, t.regno AS sender_regno, t.typeid AS recipient_regno,
              t.processdate, t.dr_amount AS gross_amount, t.referencenumber, t.balance AS sender_balance,
              COALESCE(NULLIF(sender.loginid, ''), NULLIF(sender.username, ''), 'CG' || t.regno::text) AS sender_loginid,
              TRIM(CONCAT_WS(' ', NULLIF(sender.fname, ''), NULLIF(sender.lname, ''))) AS sender_name,
              COALESCE(NULLIF(recipient.loginid, ''), NULLIF(recipient.username, ''), 'CG' || t.typeid::text) AS recipient_loginid,
              TRIM(CONCAT_WS(' ', NULLIF(recipient.fname, ''), NULLIF(recipient.lname, ''))) AS recipient_name,
              COALESCE(split.recipient_amount, 0) AS recipient_amount,
              COALESCE(split.referral_amount, 0) AS referral_amount,
              COALESCE(split.generation_amount, 0) AS generation_amount,
              GREATEST(0, t.dr_amount - COALESCE(split.recipient_amount, 0)
                - COALESCE(split.referral_amount, 0) - COALESCE(split.generation_amount, 0)) AS admin_retained,
              COALESCE(split.recipient_amount, 0) <= 0 AS missing_recipient_credit
       FROM dbo.money_statements t
       LEFT JOIN dbo.member_master sender ON sender.regno = t.regno
       LEFT JOIN dbo.member_master recipient ON recipient.regno = t.typeid
       LEFT JOIN LATERAL (
         SELECT
           COALESCE(SUM(ms.cr_amount) FILTER (WHERE ms.referencenumber = t.referencenumber || '-SELF'), 0) AS recipient_amount,
           COALESCE(SUM(ms.cr_amount) FILTER (WHERE ms.referencenumber = t.referencenumber || '-DR'), 0) AS referral_amount,
           COALESCE(SUM(ms.cr_amount) FILTER (WHERE ms.referencenumber ~ ('^' || t.referencenumber || '-L[0-9]+$')), 0) AS generation_amount
         FROM dbo.money_statements ms
         WHERE ms.referencenumber LIKE t.referencenumber || '-%'
           AND lower(COALESCE(ms.crdrtype, '')) = 'cr'
       ) split ON TRUE
       WHERE lower(COALESCE(t.type, '')) = 'cashback distribution'
         AND lower(COALESCE(t.crdrtype, '')) = 'dr'
         AND upper(COALESCE(t.referencenumber, '')) LIKE 'IWT-%'
       ORDER BY t.processdate DESC NULLS LAST, t.processid DESC
       LIMIT 10`
    ),
  ]);
  res.json({
    status: 'true',
    summary: {
      transferCount: Number(summary?.transfer_count || 0),
      amountSent: moneyNumber(summary?.total_transferred),
      recipientAmount: moneyNumber(summary?.recipient_amount),
      referralAmount: moneyNumber(summary?.referral_amount),
      generationAmount: moneyNumber(summary?.generation_amount),
      adminRetained: moneyNumber(summary?.admin_retained),
      missingRecipientCredit: Number(summary?.missing_recipient_credit || 0),
    },
    recentTransfers: recentTransfers.map((row) => ({
      id: Number(row.processid),
      reference: row.referencenumber || '',
      date: row.processdate,
      senderRegno: Number(row.sender_regno),
      senderLoginId: row.sender_loginid || '',
      senderName: row.sender_name || '',
      recipientRegno: Number(row.recipient_regno || 0),
      recipientLoginId: row.recipient_loginid || '',
      recipientName: row.recipient_name || '',
      amountSent: moneyNumber(row.gross_amount),
      recipientAmount: moneyNumber(row.recipient_amount),
      referralAmount: moneyNumber(row.referral_amount),
      generationAmount: moneyNumber(row.generation_amount),
      adminRetained: moneyNumber(row.admin_retained),
      senderBalanceAfter: moneyNumber(row.sender_balance),
      missingRecipientCredit: Boolean(row.missing_recipient_credit),
    })),
  });
}));

// Read-only audit of pair-history rows against the actual daily settlement ledger.
router.get('/admin/AdminPanel/Cashback-Transfer-Report', adminAuth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const dates = reportDates(req, res);
  if (!dates) return;
  const { page, limit, offset } = reportPagination(req);
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  const params = { ...dates, limit, offset };
  const searchSql = search
    ? `AND (s.member_loginid ILIKE @search OR s.member_name ILIKE @search OR s.parent_loginid ILIKE @search
            OR s.recipient_loginid ILIKE @search OR s.remark ILIKE @search)`
    : '';
  if (search) params.search = `%${search}%`;
  const statusSql = status === 'credited'
    ? `AND s.payout_target = 'member_wallet'`
    : status === 'redirected'
      ? `AND s.payout_target = 'admin_cg100001'`
      : status === 'flushed'
        ? `AND s.payout_target = 'cap_flushed'`
        : '';
  const listParams = { ...params };
  const [summary, totalRow, ledgerIssues, settlements, recipientRows] = await Promise.all([
    db.queryOne(
      SHOPPING_DB,
      `SELECT COUNT(*)::int AS total_records,
              COALESCE(SUM(pairs_matched), 0)::int AS total_pairs,
              COALESCE(SUM(pair_amount) FILTER (WHERE payout_target = 'member_wallet'), 0) AS member_paid,
              COALESCE(SUM(pair_amount) FILTER (WHERE payout_target = 'admin_cg100001'), 0) AS redirected,
              COALESCE(SUM(flushed_pairs), 0)::int AS flushed_pairs
       FROM dbo.commerza_binary_pair_settlements
       WHERE (@fromDate::date IS NULL OR settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR settlement_date <= @toDate::date)`,
      dates
    ),
    db.queryOne(
      SHOPPING_DB,
      `SELECT COUNT(*)::int AS total
       FROM dbo.commerza_binary_pair_settlements s
       WHERE (@fromDate::date IS NULL OR s.settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR s.settlement_date <= @toDate::date)
         ${searchSql} ${statusSql}`,
      params
    ),
    db.queryOne(
      SHOPPING_DB,
      `WITH daily_history AS (
         SELECT * FROM dbo.commerza_binary_pair_history WHERE trigger_source = 'daily_settlement'
       ), checked AS (
         SELECT h.id AS history_id, s.id AS settlement_id,
                h.pairs_matched AS history_pairs, s.pairs_matched AS settlement_pairs,
                h.pair_income AS history_amount, s.pair_amount AS settlement_amount,
                h.flushed_pairs AS history_flushed, s.flushed_pairs AS settlement_flushed,
                h.status AS history_status, s.payout_target,
                COALESCE(s.settlement_date, h.pair_date) AS audit_date
         FROM daily_history h
         FULL OUTER JOIN dbo.commerza_binary_pair_settlements s
           ON s.member_regno = h.regno AND s.settlement_date = h.pair_date
       )
       SELECT COUNT(*)::int AS issue_count
       FROM checked
       WHERE (@fromDate::date IS NULL OR audit_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR audit_date <= @toDate::date)
         AND (
           (settlement_id IS NULL AND (COALESCE(history_pairs, 0) > 0 OR COALESCE(history_flushed, 0) > 0))
           OR (history_id IS NULL)
           OR (history_id IS NOT NULL AND settlement_id IS NOT NULL AND (
             history_pairs <> settlement_pairs
             OR history_flushed <> settlement_flushed
             OR ABS(COALESCE(history_amount, 0) - COALESCE(settlement_amount, 0)) > 0.01
             OR (history_status = 'credited' AND payout_target <> 'member_wallet')
             OR (history_status = 'admin_redirected' AND payout_target <> 'admin_cg100001')
             OR ((history_status = 'no_pair' OR history_status = 'ineligible') AND payout_target <> 'cap_flushed')
           ))
         )`,
      dates
    ),
    db.query(
      SHOPPING_DB,
      `SELECT s.*, h.id AS history_id, h.pair_date AS history_pair_date,
              h.status AS history_status, h.pair_income AS history_pair_income,
              h.pairs_matched AS history_pairs_matched, h.flushed_pairs AS history_flushed_pairs,
              h.opening_left, h.opening_right, h.added_left, h.added_right,
              h.total_left, h.total_right, h.closing_left_carry, h.closing_right_carry,
              h.paired_members_json, h.note AS history_note
       FROM dbo.commerza_binary_pair_settlements s
       LEFT JOIN dbo.commerza_binary_pair_history h
         ON h.regno = s.member_regno AND h.pair_date = s.settlement_date AND h.trigger_source = 'daily_settlement'
       WHERE (@fromDate::date IS NULL OR s.settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR s.settlement_date <= @toDate::date)
         ${searchSql} ${statusSql}
       ORDER BY s.settlement_date DESC, s.id DESC
       LIMIT @limit OFFSET @offset`,
      listParams
    ),
    db.query(
      SHOPPING_DB,
      `SELECT DISTINCT member_regno
       FROM dbo.commerza_binary_pair_settlements
       WHERE payout_target = 'member_wallet' AND pair_amount > 0
         AND (@fromDate::date IS NULL OR settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR settlement_date <= @toDate::date)`,
      dates
    ),
  ]);
  const regnos = [...new Set(settlements.map((row) => Number(row.member_regno)).filter((id) => id > 0))];
  const recipientRegnos = recipientRows.map((row) => Number(row.member_regno));
  const [snapshots, incomeTotals, pairIncomeIssues] = await Promise.all([
    memberWalletSnapshots(regnos),
    memberPairIncomeTotals(regnos),
    memberPairIncomeAudit(recipientRegnos),
  ]);
  res.json({
    status: 'true',
    summary: {
      totalRecords: Number(summary?.total_records || 0),
      totalPairs: Number(summary?.total_pairs || 0),
      memberPaid: moneyNumber(summary?.member_paid),
      redirected: moneyNumber(summary?.redirected),
      flushedPairs: Number(summary?.flushed_pairs || 0),
      ledgerIssues: Number(ledgerIssues?.issue_count || 0),
      pairIncomeIssues,
    },
    settlements: settlements.map((row) => {
      const regno = Number(row.member_regno);
      const wallet = snapshots.get(regno) || {};
      const income = incomeTotals.get(regno) || { expectedPairIncome: 0, firstCashbackDate: null };
      const historyFound = row.history_id !== null && row.history_id !== undefined;
      const amountMismatch = historyFound && Math.abs(Number(row.pair_amount || 0) - Number(row.history_pair_income || 0)) > 0.01;
      const pairsMismatch = historyFound && Number(row.pairs_matched || 0) !== Number(row.history_pairs_matched || 0);
      const flushedMismatch = historyFound && Number(row.flushed_pairs || 0) !== Number(row.history_flushed_pairs || 0);
      const statusMismatch = !historyFound
        || (row.history_status === 'credited' && row.payout_target !== 'member_wallet')
        || (row.history_status === 'admin_redirected' && row.payout_target !== 'admin_cg100001')
        || ((row.history_status === 'no_pair' || row.history_status === 'ineligible') && row.payout_target !== 'cap_flushed');
      return {
        id: Number(row.id),
        settlementDate: row.settlement_date,
        pairDate: row.history_pair_date || null,
        memberRegno: regno,
        memberLoginId: row.member_loginid || wallet.loginId || '',
        memberName: row.member_name || wallet.memberName || '',
        parentLoginId: row.parent_loginid || '',
        parentName: row.parent_name || '',
        pairsMatched: Number(row.pairs_matched || 0),
        pairRate: Number(row.pair_rate || 0),
        pairAmount: Number(row.pair_amount || 0),
        payoutTarget: row.payout_target,
        recipientLoginId: row.recipient_loginid || '',
        recipientName: row.recipient_name || '',
        flushedPairs: Number(row.flushed_pairs || 0),
        totalPairsAfter: Number(row.total_pairs_after || 0),
        settledBy: row.settled_by || '',
        createdAt: row.created_at,
        historyFound,
        historyStatus: row.history_status || '',
        historyPairAmount: Number(row.history_pair_income || 0),
        amountMismatch,
        pairsMismatch,
        flushedMismatch,
        statusMismatch,
        walletBalance: Number(wallet.walletBalance || 0),
        recordedPairIncome: Number(wallet.recordedPairIncome || 0),
        expectedPairIncome: income.expectedPairIncome,
        pairIncomeMismatch: Math.abs(Number(wallet.recordedPairIncome || 0) - income.expectedPairIncome) > 0.01,
      };
    }),
    pagination: { page, limit, total: Number(totalRow?.total || 0), totalPages: Math.ceil(Number(totalRow?.total || 0) / limit) },
  });
}));

router.get('/admin/AdminPanel/Cashback-Transfer-Detail/:id', adminAuth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ status: 'false', message: 'Enter a valid transaction ID.' });
  const row = await db.queryOne(
    SHOPPING_DB,
    `SELECT s.*, h.id AS history_id, h.pair_date, h.status AS history_status,
            h.pair_income AS history_pair_income, h.pairs_matched AS history_pairs_matched,
            h.flushed_pairs AS history_flushed_pairs, h.opening_left, h.opening_right,
            h.added_left, h.added_right, h.total_left, h.total_right,
            h.closing_left_carry, h.closing_right_carry, h.paired_members_json, h.note AS history_note
     FROM dbo.commerza_binary_pair_settlements s
     LEFT JOIN dbo.commerza_binary_pair_history h
       ON h.regno = s.member_regno AND h.pair_date = s.settlement_date AND h.trigger_source = 'daily_settlement'
     WHERE s.id = @id LIMIT 1`,
    { id }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Cashback transaction was not found.' });
  const regno = Number(row.member_regno);
  const [snapshots, totals] = await Promise.all([
    memberWalletSnapshots([regno]),
    memberPairIncomeTotals([regno]),
  ]);
  const wallet = snapshots.get(regno) || {};
  const income = totals.get(regno) || { expectedPairIncome: 0, firstCashbackDate: null };
  res.json({
    status: 'true',
    detail: {
      id: Number(row.id),
      settlementDate: row.settlement_date,
      pairDate: row.pair_date || null,
      memberRegno: regno,
      memberLoginId: row.member_loginid || wallet.loginId || '',
      memberName: row.member_name || wallet.memberName || '',
      parentLoginId: row.parent_loginid || '',
      parentName: row.parent_name || '',
      pairsMatched: Number(row.pairs_matched || 0),
      pairRate: Number(row.pair_rate || 0),
      pairAmount: Number(row.pair_amount || 0),
      payoutTarget: row.payout_target,
      recipientLoginId: row.recipient_loginid || '',
      recipientName: row.recipient_name || '',
      flushedPairs: Number(row.flushed_pairs || 0),
      totalPairsAfter: Number(row.total_pairs_after || 0),
      settledBy: row.settled_by || '',
      createdAt: row.created_at,
      remark: row.remark || '',
      historyFound: row.history_id !== null && row.history_id !== undefined,
      historyStatus: row.history_status || '',
      historyPairAmount: Number(row.history_pair_income || 0),
      amountMismatch: Math.abs(Number(row.pair_amount || 0) - Number(row.history_pair_income || 0)) > 0.01,
      pairsMismatch: Number(row.pairs_matched || 0) !== Number(row.history_pairs_matched || 0),
      flushedMismatch: Number(row.flushed_pairs || 0) !== Number(row.history_flushed_pairs || 0),
      historyPairsMatched: Number(row.history_pairs_matched || 0),
      historyFlushedPairs: Number(row.history_flushed_pairs || 0),
      openingLeft: Number(row.opening_left || 0),
      openingRight: Number(row.opening_right || 0),
      addedLeft: Number(row.added_left || 0),
      addedRight: Number(row.added_right || 0),
      totalLeft: Number(row.total_left || 0),
      totalRight: Number(row.total_right || 0),
      closingLeftCarry: Number(row.closing_left_carry || 0),
      closingRightCarry: Number(row.closing_right_carry || 0),
      pairedMembers: Array.isArray(row.paired_members_json) ? row.paired_members_json : [],
      historyNote: row.history_note || '',
      walletBalance: Number(wallet.walletBalance || 0),
      walletDebits: Number(wallet.walletDebits || 0),
      recordedPairIncome: Number(wallet.recordedPairIncome || 0),
      expectedPairIncome: income.expectedPairIncome,
      pairIncomeMismatch: Math.abs(Number(wallet.recordedPairIncome || 0) - income.expectedPairIncome) > 0.01,
    },
  });
}));

router.get('/admin/AdminPanel/Cashback-Member-Report', adminAuth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const dates = reportDates(req, res);
  if (!dates) return;
  const { page, limit, offset } = reportPagination(req);
  const search = String(req.query.search || '').trim();
  const params = { ...dates, limit, offset };
  const searchSql = search
    ? `AND (s.member_loginid ILIKE @search OR s.member_name ILIKE @search OR s.member_regno::text = @exact)`
    : '';
  if (search) {
    params.search = `%${search}%`;
    params.exact = search;
  }
  const [totalRow, rows] = await Promise.all([
    db.queryOne(
      SHOPPING_DB,
      `SELECT COUNT(*)::int AS total FROM (
         SELECT s.member_regno
         FROM dbo.commerza_binary_pair_settlements s
         WHERE s.payout_target = 'member_wallet' AND s.pair_amount > 0
           AND (@fromDate::date IS NULL OR s.settlement_date >= @fromDate::date)
           AND (@toDate::date IS NULL OR s.settlement_date <= @toDate::date)
           ${searchSql}
         GROUP BY s.member_regno
       ) members`,
      params
    ),
    db.query(
      SHOPPING_DB,
      `SELECT s.member_regno, COALESCE(MAX(s.member_loginid), '') AS member_loginid,
              COALESCE(MAX(s.member_name), '') AS member_name,
              COUNT(*)::int AS payout_count, COALESCE(SUM(s.pairs_matched), 0)::int AS pairs_matched,
              COALESCE(SUM(s.pair_amount), 0) AS total_cashback,
              MIN(s.settlement_date) AS first_cashback_date, MAX(s.settlement_date) AS last_cashback_date
       FROM dbo.commerza_binary_pair_settlements s
       WHERE s.payout_target = 'member_wallet' AND s.pair_amount > 0
         AND (@fromDate::date IS NULL OR s.settlement_date >= @fromDate::date)
         AND (@toDate::date IS NULL OR s.settlement_date <= @toDate::date)
         ${searchSql}
       GROUP BY s.member_regno
       ORDER BY MIN(s.settlement_date) ASC, s.member_regno ASC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);
  const regnos = rows.map((row) => Number(row.member_regno));
  const [snapshots, incomeTotals] = await Promise.all([
    memberWalletSnapshots(regnos),
    memberPairIncomeTotals(regnos),
  ]);
  res.json({
    status: 'true',
    members: rows.map((row) => {
      const regno = Number(row.member_regno);
      const wallet = snapshots.get(regno) || {};
      const income = incomeTotals.get(regno) || { expectedPairIncome: 0, firstCashbackDate: null };
      return {
        regno,
        loginId: row.member_loginid || wallet.loginId || '',
        memberName: row.member_name || wallet.memberName || '',
        payoutCount: Number(row.payout_count || 0),
        pairsMatched: Number(row.pairs_matched || 0),
        totalCashback: Number(row.total_cashback || 0),
        firstCashbackDate: income.firstCashbackDate || row.first_cashback_date,
        lastCashbackDate: row.last_cashback_date || null,
        walletBalance: Number(wallet.walletBalance || 0),
        walletDebits: Number(wallet.walletDebits || 0),
        recordedPairIncome: Number(wallet.recordedPairIncome || 0),
        expectedPairIncome: income.expectedPairIncome,
        pairIncomeMismatch: Math.abs(Number(wallet.recordedPairIncome || 0) - income.expectedPairIncome) > 0.01,
      };
    }),
    pagination: { page, limit, total: Number(totalRow?.total || 0), totalPages: Math.ceil(Number(totalRow?.total || 0) / limit) },
  });
}));

router.get('/admin/AdminPanel/Cashback-Member-Detail/:regno', adminAuth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = Number(req.params.regno);
  if (!Number.isInteger(regno) || regno <= 0) return res.status(400).json({ status: 'false', message: 'Enter a valid member ID.' });
  const { page, limit, offset } = reportPagination(req);
  const [totals, history, countRow, transactions] = await Promise.all([
    db.queryOne(
      SHOPPING_DB,
      `SELECT COUNT(*)::int AS payout_count, COALESCE(SUM(pairs_matched), 0)::int AS pairs_matched,
              COALESCE(SUM(pair_amount), 0) AS total_cashback,
              MIN(settlement_date) AS first_cashback_date, MAX(settlement_date) AS last_cashback_date
       FROM dbo.commerza_binary_pair_settlements
       WHERE member_regno = @regno AND payout_target = 'member_wallet' AND pair_amount > 0`,
      { regno }
    ),
    memberPairIncomeTotals([regno]),
    db.queryOne(
      SHOPPING_DB,
      'SELECT COUNT(*)::int AS total FROM dbo.commerza_binary_pair_settlements WHERE member_regno = @regno',
      { regno }
    ),
    db.query(
      SHOPPING_DB,
      `SELECT s.*, h.id AS history_id, h.pair_date, h.status AS history_status,
              h.pair_income AS history_pair_income, h.pairs_matched AS history_pairs_matched,
              h.flushed_pairs AS history_flushed_pairs
       FROM dbo.commerza_binary_pair_settlements s
       LEFT JOIN dbo.commerza_binary_pair_history h
         ON h.regno = s.member_regno AND h.pair_date = s.settlement_date AND h.trigger_source = 'daily_settlement'
       WHERE s.member_regno = @regno
       ORDER BY s.settlement_date DESC, s.id DESC
       LIMIT @limit OFFSET @offset`,
      { regno, limit, offset }
    ),
  ]);
  const wallet = (await memberWalletSnapshots([regno])).get(regno) || {};
  const income = history.get(regno) || { expectedPairIncome: 0, firstCashbackDate: null };
  res.json({
    status: 'true',
    member: {
      regno,
      loginId: wallet.loginId || '',
      memberName: wallet.memberName || '',
      payoutCount: Number(totals?.payout_count || 0),
      pairsMatched: Number(totals?.pairs_matched || 0),
      totalCashback: Number(totals?.total_cashback || 0),
      firstCashbackDate: income.firstCashbackDate || totals?.first_cashback_date,
      lastCashbackDate: totals?.last_cashback_date || null,
      walletBalance: Number(wallet.walletBalance || 0),
      walletDebits: Number(wallet.walletDebits || 0),
      recordedPairIncome: Number(wallet.recordedPairIncome || 0),
      expectedPairIncome: income.expectedPairIncome,
      pairIncomeMismatch: Math.abs(Number(wallet.recordedPairIncome || 0) - income.expectedPairIncome) > 0.01,
    },
    transactions: transactions.map((row) => ({
      id: Number(row.id),
      settlementDate: row.settlement_date,
      pairDate: row.pair_date || null,
      pairsMatched: Number(row.pairs_matched || 0),
      pairAmount: Number(row.pair_amount || 0),
      payoutTarget: row.payout_target,
      recipientLoginId: row.recipient_loginid || '',
      flushedPairs: Number(row.flushed_pairs || 0),
      historyFound: row.history_id !== null && row.history_id !== undefined,
      historyStatus: row.history_status || '',
      historyPairAmount: Number(row.history_pair_income || 0),
      amountMismatch: Math.abs(Number(row.pair_amount || 0) - Number(row.history_pair_income || 0)) > 0.01,
      pairsMismatch: Number(row.pairs_matched || 0) !== Number(row.history_pairs_matched || 0),
      flushedMismatch: Number(row.flushed_pairs || 0) !== Number(row.history_flushed_pairs || 0),
      historyPairsMatched: Number(row.history_pairs_matched || 0),
      historyFlushedPairs: Number(row.history_flushed_pairs || 0),
    })),
    pagination: { page, limit, total: Number(countRow?.total || 0), totalPages: Math.ceil(Number(countRow?.total || 0) / limit) },
  });
}));

router.get('/admin/AdminPanel/Dashboard-Sales-Trend', adminAuth, asyncHandler(async (req, res) => {
  const period = String(req.query.period || 'monthly');
  if (period !== 'monthly' && period !== 'annually') {
    return res.status(400).json({ status: 'false', message: 'Choose a monthly or annual sales period.' });
  }

  const points = period === 'monthly'
    ? await db.query(
      DB,
      `WITH periods AS (
         SELECT generate_series(date_trunc('month', CURRENT_DATE), CURRENT_DATE, interval '1 day')::date AS period_start
       )
       SELECT to_char(p.period_start, 'DD') AS label,
              COALESCE(SUM(a.totalpaidinyourcurrency), 0) AS amount
       FROM periods p
       LEFT JOIN dbo.tbl_allsubscriptionmaster a
         ON a.status = 1 AND a.isapproved = 1 AND COALESCE(a.isordercanceled, 0) = 0
        AND COALESCE(a.approvaldate, a.puchasedate) >= p.period_start::timestamp
        AND COALESCE(a.approvaldate, a.puchasedate) < (p.period_start + 1)::timestamp
       GROUP BY p.period_start
       ORDER BY p.period_start`,
      {}
    )
    : await db.query(
      DB,
      `WITH periods AS (
         SELECT generate_series(date_trunc('year', CURRENT_DATE), date_trunc('month', CURRENT_DATE), interval '1 month')::date AS period_start
       )
       SELECT to_char(p.period_start, 'Mon') AS label,
              COALESCE(SUM(a.totalpaidinyourcurrency), 0) AS amount
       FROM periods p
       LEFT JOIN dbo.tbl_allsubscriptionmaster a
         ON a.status = 1 AND a.isapproved = 1 AND COALESCE(a.isordercanceled, 0) = 0
        AND COALESCE(a.approvaldate, a.puchasedate) >= p.period_start::timestamp
        AND COALESCE(a.approvaldate, a.puchasedate) < (p.period_start + interval '1 month')::timestamp
       GROUP BY p.period_start
       ORDER BY p.period_start`,
      {}
    );

  return res.json({
    period,
    points: points.map((point) => ({ label: point.label, amount: moneyNumber(point.amount) })),
  });
}));

// ---------------------------------------------------------------- ActionResult Index()
// auth (admin dashboard; legacy had no session check - PORT-NOTE: protected with adminAuth)
// route-config: "AdminPanel/Dashboard" -> Dashboard/Index
router.all([`/admin/${C}/Index{/:id}`, `/admin/${C}`, '/admin/AdminPanel/Dashboard'], adminAuth, asyncHandler(async (req, res) => {
  const ds = {}; // new DataSet() (empty model)
  const ViewBag = {};
  const memberSummary = await dashboardMemberSummary();
  ViewBag.TotalMember = memberSummary.total;
  ViewBag.ActiveMember = memberSummary.paid;
  ViewBag.InactiveMember = memberSummary.free;
  ViewBag.BlockMember = memberSummary.blocked;
  ViewBag.EWalletRequestPending = await first(5, 'int');
  ViewBag.TotalSales = await dashboardSalesTotal();
  ViewBag.PendingKYC = await first(7, 'int');
  ViewBag.ApprovedKYC = await first(8, 'int');
  ViewBag.NonKYC = await first(9, 'int');
  ViewBag.PerPendingKYC = await first(10, 'decimal');
  ViewBag.PerApprovedKYC = await first(11, 'decimal');
  ViewBag.PerNonKYC = await first(12, 'decimal');
  ViewBag.MaxLoginCount = await first(13, 'int');
  ViewBag.MaxLoginDate = await first(14, 'string');
  ViewBag.MinLoginCount = await first(15, 'int');
  ViewBag.MinLoginDate = await first(16, 'string');
  ViewBag.DirectIncome = await first(17, 'decimal');
  ViewBag.BinaryIncome = await first(18, 'decimal');
  ViewBag.ROI = await first(19, 'decimal');
  ViewBag.LevelIncome = await first(20, 'decimal');
  ViewBag.DirectIncomePer = ViewBag.TotalSales > 0 ? moneyNumber(ViewBag.DirectIncome * 100 / ViewBag.TotalSales) : 0;
  ViewBag.BinaryIncomePer = ViewBag.TotalSales > 0 ? moneyNumber(ViewBag.BinaryIncome * 100 / ViewBag.TotalSales) : 0;
  ViewBag.ROIPer = ViewBag.TotalSales > 0 ? moneyNumber(ViewBag.ROI * 100 / ViewBag.TotalSales) : 0;
  ViewBag.LevelIncomePer = ViewBag.TotalSales > 0 ? moneyNumber(ViewBag.LevelIncome * 100 / ViewBag.TotalSales) : 0;
  ViewBag.RejectedKYC = await first(25, 'int');
  ViewBag.PerRejectedKYC = await first(26, 'decimal');
  const ws = await mode(27);
  ViewBag.Wallet_Summary = ws.length ? mapRow(ws[0], WALLET_SUMMARY_PROPS) : null;
  ViewBag.Ewallet_Member = mapRows(await mode(28), EWALLET_MEMBER_PROPS);
  ViewBag.GrowthWa_Member = mapRows(await mode(29), GROWTHWA_MEMBER_PROPS);
  ViewBag.ShoppingWa_Member = mapRows(await mode(30), SHOPPINGWA_MEMBER_PROPS);
  ViewBag.CommissionWa_Member = mapRows(await mode(31), COMMISSIONWA_MEMBER_PROPS);
  [ViewBag.Direct_IncomeEarner, ViewBag.Binary_IncomeEarner, ViewBag.Roi_IncomeEarner, ViewBag.Levle_IncomeEarner] = await Promise.all([
    dashboardTopEarners('directincome', 'DIRECTINCOME'),
    dashboardTopEarners('pairincome', 'BINARYINCOME'),
    dashboardTopEarners('roi', 'ROI'),
    dashboardTopEarners('levelincome', 'LEVELINCOME'),
  ]);
  ViewBag.LastRunPayout = await first(35, 'string');
  return res.json({ view: '~/Views/AdminPanel/Dashboard/Index.cshtml', Model: ds, ...ViewBag });
}));

// ---------------------------------------------------------------- JsonResult MemberDetails()
// auth (admin dashboard data; legacy had no session check - PORT-NOTE: protected with adminAuth)
router.all(`/admin/${C}/MemberDetails{/:id}`, adminAuth, asyncHandler(async (req, res) => {
  const LoginGraph = mapRows(await db.proc(DB, 'USP_Member_DETAILS_Dashboard', {}), MEMBER_DETAILS_PROPS);
  return res.json(LoginGraph);
}));

// ---------------------------------------------------------------- JsonResult DashboardDetail()
// auth (admin dashboard config; legacy had no session check - PORT-NOTE: protected with adminAuth)
router.all(`/admin/${C}/DashboardDetail{/:id}`, adminAuth, asyncHandler(async (req, res) => {
  const rows = await db.query(DB, 'select adcid, sectionname, status from tbl_admindashboard_content where status = 1', {});
  return res.json(mapRows(rows, ADMINDASHBOARD_CONTENT_PROPS));
}));

module.exports = router;
