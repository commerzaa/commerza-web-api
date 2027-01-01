'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const db = require('../db');
const { auth, optionalAuth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const {
  findAffiliateMember,
  memberRegnoForPartner,
  executeTopupWalletTransfer,
  executeIncomeWalletTransfer,
} = require('../lib/memberAccount');
const { portalMethodLimiter } = require('../lib/rateLimiters');
const partnerApi = require('./partnerApi');
const {
  round2,
  calculateClusterOfferSplit,
  creditCustomerWallet,
  applyAffiliateCashbackSplit,
} = require('../lib/cashbackSplit');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('merchant'), partnerMenuAccess];
const requireKycApproved = asyncHandler(async (req, res, next) => {
  const state = await partnerApi.getPartnerSubscriptionState(Number(req.user.pmid));
  if (!state?.kycApproved) {
    return res.status(403).json({
      status: 'false',
      code: 'KYC_REQUIRED',
      message: state?.kycStatus === 'REJECTED'
        ? 'Your KYC was rejected. Please update your KYC in Shop Profile & KYC and wait for Admin approval.'
        : 'Admin KYC approval is required before using shop cashback features.',
    });
  }
  next();
});

router.use('/api/partner/cashback', portalMethodLimiter);

const RECEIPT_DIR = path.join(__dirname, '..', '..', 'uploads', 'receipts');
fs.mkdirSync(RECEIPT_DIR, { recursive: true });

const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, RECEIPT_DIR),
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname) || '.jpg').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
      cb(null, `rcpt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
});

const CASHBACK_SCHEMA_REQUIRED = Object.freeze({
  merchant_configuration: [
    'mcid', 'merchant_id', 'cash_back_bill_amout_flag', 'cash_back_reciept_upload_flag',
    'cash_back_type', 'cash_back_value', 'min_purchase_amount',
  ],
  commerza_seller_cp_wallet: ['pmid', 'credit_cp', 'used_cp', 'available_cp', 'reserved_cp', 'updated_at'],
  commerza_seller_cp_requests: [
    'id', 'pmid', 'bank_name', 'amount', 'cp_points', 'paymode', 'reference_no',
    'reference_date', 'tx_id', 'receipt_url', 'remark', 'admin_remark', 'status',
    'created_at', 'processed_at',
  ],
  commerza_seller_cp_ledger: [
    'id', 'pmid', 'customer_regno', 'customer_username', 'customer_name',
    'customer_mobile', 'customer_email', 'order_id', 'direction', 'cp_points',
    'remark', 'created_at',
  ],
  commerza_qr_cashback_requests: [
    'id', 'pmid', 'shop_code', 'customer_regno', 'customer_username', 'customer_name',
    'customer_mobile', 'customer_email', 'order_no', 'bill_amount', 'cp_points',
    'receipt_url', 'note', 'status', 'admin_remark', 'created_at', 'processed_at',
    'customer_clid', 'requester_type', 'referral_member_regno', 'self_gross',
    'admin_charge', 'tds_amount', 'self_net', 'generation_pool', 'direct_pool',
    'direct_net', 'direct_member_regno', 'direct_member_loginid',
    'unallocated_admin_pool', 'purchase_pool', 'repurchase_pool', 'admin_pool',
  ],
});

async function missingCashbackSchemaColumns() {
  const tables = Object.keys(CASHBACK_SCHEMA_REQUIRED);
  const rows = await db.query(
    DB,
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'dbo' AND table_name = ANY(@tables::text[])`,
    { tables }
  );
  const existing = new Set(rows.map((row) => `${row.table_name}.${row.column_name}`));
  return tables.flatMap((table) => CASHBACK_SCHEMA_REQUIRED[table]
    .filter((column) => !existing.has(`${table}.${column}`))
    .map((column) => `${table}.${column}`));
}

let deductedColsReady = null;
async function hasDeductedWalletColumns() {
  if (deductedColsReady !== null) return deductedColsReady;
  try {
    const rows = await db.query(
      DB,
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'dbo' AND table_name = 'commerza_qr_cashback_requests'
         AND column_name IN ('deducted_wallet', 'deducted_account')`
    );
    if (rows.length === 2) {
      deductedColsReady = true;
      return true;
    }
    await db.query(
      DB,
      `ALTER TABLE dbo.commerza_qr_cashback_requests
         ADD COLUMN IF NOT EXISTS deducted_wallet VARCHAR(32) NOT NULL DEFAULT '',
         ADD COLUMN IF NOT EXISTS deducted_account VARCHAR(160) NOT NULL DEFAULT ''`
    );
    deductedColsReady = true;
    return true;
  } catch {
    deductedColsReady = false;
    return false;
  }
}

let schemaReady = null;
function ensureCashbackSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      // Production tables are owned by the migration role, not the application role. Avoid running
      // ALTER TABLE on every request when the deployed schema is already complete.
      const missingBefore = await missingCashbackSchemaColumns();
      if (missingBefore.length === 0) return;

      await db.query(DB, `
        CREATE SCHEMA IF NOT EXISTS dbo;
        CREATE TABLE IF NOT EXISTS dbo.merchant_configuration (
          mcid SERIAL PRIMARY KEY,
          merchant_id INTEGER NOT NULL,
          cash_back_bill_amout_flag BOOLEAN NOT NULL DEFAULT true,
          cash_back_reciept_upload_flag BOOLEAN NOT NULL DEFAULT true,
          cash_back_type VARCHAR(4) NOT NULL DEFAULT 'P',
          cash_back_value NUMERIC(18,2) NOT NULL DEFAULT 1,
          min_purchase_amount NUMERIC(18,2) NOT NULL DEFAULT 0
        );
        ALTER TABLE dbo.merchant_configuration
          ADD COLUMN IF NOT EXISTS min_purchase_amount NUMERIC(18,2) NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS dbo.commerza_seller_cp_wallet (
          pmid BIGINT PRIMARY KEY,
          credit_cp NUMERIC(18,2) NOT NULL DEFAULT 0,
          used_cp NUMERIC(18,2) NOT NULL DEFAULT 0,
          available_cp NUMERIC(18,2) NOT NULL DEFAULT 0,
          reserved_cp NUMERIC(18,2) NOT NULL DEFAULT 0,
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        ALTER TABLE dbo.commerza_seller_cp_wallet
          ADD COLUMN IF NOT EXISTS reserved_cp NUMERIC(18,2) NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS dbo.commerza_seller_cp_requests (
          id BIGSERIAL PRIMARY KEY,
          pmid BIGINT NOT NULL,
          bank_name VARCHAR(150) NOT NULL DEFAULT '',
          amount NUMERIC(18,2) NOT NULL DEFAULT 0,
          cp_points NUMERIC(18,2) NOT NULL DEFAULT 0,
          paymode VARCHAR(40) NOT NULL DEFAULT '',
          reference_no VARCHAR(100) NOT NULL DEFAULT '',
          reference_date VARCHAR(40) NOT NULL DEFAULT '',
          tx_id VARCHAR(64) NOT NULL DEFAULT '',
          receipt_url TEXT NOT NULL DEFAULT '',
          remark TEXT NOT NULL DEFAULT '',
          admin_remark TEXT NOT NULL DEFAULT '',
          status VARCHAR(30) NOT NULL DEFAULT 'Pending',
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          processed_at TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS dbo.commerza_seller_cp_ledger (
          id BIGSERIAL PRIMARY KEY,
          pmid BIGINT NOT NULL,
          customer_regno BIGINT NOT NULL DEFAULT 0,
          customer_username VARCHAR(80) NOT NULL DEFAULT '',
          customer_name VARCHAR(160) NOT NULL DEFAULT '',
          customer_mobile VARCHAR(30) NOT NULL DEFAULT '',
          customer_email VARCHAR(160) NOT NULL DEFAULT '',
          order_id VARCHAR(80) NOT NULL DEFAULT '',
          direction VARCHAR(16) NOT NULL DEFAULT 'DEBIT',
          cp_points NUMERIC(18,2) NOT NULL DEFAULT 0,
          remark TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS dbo.commerza_qr_cashback_requests (
          id BIGSERIAL PRIMARY KEY,
          pmid BIGINT NOT NULL,
          shop_code VARCHAR(80) NOT NULL DEFAULT '',
          customer_regno BIGINT NOT NULL DEFAULT 0,
          customer_username VARCHAR(80) NOT NULL DEFAULT '',
          customer_name VARCHAR(160) NOT NULL DEFAULT '',
          customer_mobile VARCHAR(30) NOT NULL DEFAULT '',
          customer_email VARCHAR(160) NOT NULL DEFAULT '',
          order_no VARCHAR(80) NOT NULL DEFAULT '',
          bill_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
          cp_points NUMERIC(18,2) NOT NULL DEFAULT 0,
          receipt_url TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          status VARCHAR(30) NOT NULL DEFAULT 'Pending',
          admin_remark TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          processed_at TIMESTAMP
        );
        ALTER TABLE dbo.commerza_qr_cashback_requests
          ADD COLUMN IF NOT EXISTS customer_clid BIGINT NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS requester_type VARCHAR(20) NOT NULL DEFAULT 'member',
          ADD COLUMN IF NOT EXISTS referral_member_regno BIGINT NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS self_gross NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS admin_charge NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS tds_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS self_net NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS generation_pool NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS direct_pool NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS direct_net NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS direct_member_regno BIGINT NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS direct_member_loginid VARCHAR(80) NOT NULL DEFAULT '',
          ADD COLUMN IF NOT EXISTS unallocated_admin_pool NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS purchase_pool NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS repurchase_pool NUMERIC(18,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS admin_pool NUMERIC(18,2) NOT NULL DEFAULT 0;
      `);

      const missingAfter = await missingCashbackSchemaColumns();
      if (missingAfter.length) {
        console.warn('[partnerCashback] Incomplete cashback schema columns:', missingAfter.join(', '));
      }
    })().catch((e) => {
      if (e?.code === '42501' || /must be owner/i.test(String(e?.message || ''))) {
        console.warn('[partnerCashback] Skipping cashback DDL migration (app role is not table owner).');
        return;
      }
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

async function getOrCreateConfig(pmid) {
  await ensureCashbackSchema();
  let row = await db.queryOne(
    DB,
    'SELECT * FROM dbo.merchant_configuration WHERE merchant_id = @pmid ORDER BY mcid ASC LIMIT 1',
    { pmid }
  );
  if (!row) {
    row = await db.queryOne(
      DB,
      `INSERT INTO dbo.merchant_configuration
         (merchant_id, cash_back_bill_amout_flag, cash_back_reciept_upload_flag, cash_back_type, cash_back_value)
       VALUES (@pmid, true, true, 'P', 1)
       RETURNING *`,
      { pmid }
    );
  }
  const cashbackType = String(row.cash_back_type || 'P').toUpperCase() === 'F' ? 'F' : 'P';
  const minPurchaseAmount = Number(row.min_purchase_amount ?? 0);
  const billAmountRequired = cashbackType === 'F' || minPurchaseAmount > 0 || Boolean(row.cash_back_bill_amout_flag);
  return {
    mcid: Number(row.mcid),
    merchantId: Number(row.merchant_id),
    billAmountFlag: billAmountRequired ? 1 : 0,
    receiptUploadFlag: row.cash_back_reciept_upload_flag ? 1 : 0,
    cashbackType,
    cashbackValue: Number(row.cash_back_value ?? 1),
    minPurchaseAmount,
  };
}

async function getCpWallet(pmid, t = null) {
  await ensureCashbackSchema();
  const runner = t || { queryOne: (sql, params) => db.queryOne(DB, sql, params) };
  let row = await runner.queryOne(
    'SELECT pmid, credit_cp, used_cp, available_cp, reserved_cp FROM dbo.commerza_seller_cp_wallet WHERE pmid = @pmid',
    { pmid }
  );
  if (!row) {
    row = await runner.queryOne(
      `INSERT INTO dbo.commerza_seller_cp_wallet (pmid, credit_cp, used_cp, available_cp)
       VALUES (@pmid, 0, 0, 0)
       ON CONFLICT (pmid) DO UPDATE SET updated_at = NOW()
       RETURNING pmid, credit_cp, used_cp, available_cp, reserved_cp`,
      { pmid }
    );
  }
  return {
    totalCredit: Number(row?.credit_cp || 0),
    totalUsed: Number(row?.used_cp || 0),
    availableCp: Number(row?.available_cp || 0),
    reservedCp: Number(row?.reserved_cp || 0),
  };
}

async function creditCustomerCppoint(regno, cpPoints) {
  if (!regno || cpPoints <= 0) return;
  await db.tx('affiliate', async (t) => {
    const existing = await t.queryOne('SELECT regno FROM dbo.cppoint WHERE regno = @r LIMIT 1', { r: regno });
    if (existing) {
      await t.query('UPDATE dbo.cppoint SET amount = COALESCE(amount, 0) + @amt WHERE regno = @r', { r: regno, amt: cpPoints });
    } else {
      await t.query('INSERT INTO dbo.cppoint (regno, amount) VALUES (@r, @amt)', { r: regno, amt: cpPoints });
    }
  });
}

// 1. Configuration Setting
router.get('/api/partner/cashback/config', ...guard, asyncHandler(async (req, res) => {
  const config = await getOrCreateConfig(Number(req.user.pmid));
  res.json({ status: 'true', config });
}));

router.put('/api/partner/cashback/config', ...guard, requireKycApproved, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  await getOrCreateConfig(pmid);
  const receiptUploadFlag = String(req.body?.receiptUploadFlag ?? '1') === '1' || req.body?.receiptUploadFlag === true;
  const cashbackType = String(req.body?.cashbackType || 'P').trim().toUpperCase() === 'F' ? 'F' : 'P';
  const cashbackValue = Math.max(0, Number(req.body?.cashbackValue ?? 1) || 0);
  const minPurchaseAmount = Math.max(0, Number(req.body?.minPurchaseAmount ?? 0) || 0);
  const requestedBillAmountFlag = String(req.body?.billAmountFlag ?? '1') === '1' || req.body?.billAmountFlag === true;
  const billAmountFlag = cashbackType === 'F' || minPurchaseAmount > 0 || requestedBillAmountFlag;

  await db.query(
    DB,
    `UPDATE dbo.merchant_configuration
     SET cash_back_bill_amout_flag = @billFlag,
         cash_back_reciept_upload_flag = @rcptFlag,
         cash_back_type = @cbType,
         cash_back_value = @cbVal,
         min_purchase_amount = @minAmt
     WHERE merchant_id = @pmid`,
    { pmid, billFlag: billAmountFlag, rcptFlag: receiptUploadFlag, cbType: cashbackType, cbVal: cashbackValue, minAmt: minPurchaseAmount }
  );
  const config = await getOrCreateConfig(pmid);
  res.json({ status: 'true', message: 'Configuration updated', config });
}));

// 2. Balance & Banks
// Income Wallet transfer is backed by the affiliate member wallet. Keep it independent
// from the seller CP wallet so a CP-only schema issue cannot block member transfers.
router.get('/api/partner/cashback/income-balance', ...guard, asyncHandler(async (req, res) => {
  const memberRegno = await memberRegnoForPartner(Number(req.user.pmid));
  let topupBalance = 0;
  let incomeBalance = 0;
  if (memberRegno > 0) {
    const perf = await db.queryOne(
      'affiliate',
      `SELECT COALESCE(available_fund, 0) AS available_fund,
              COALESCE(availablecommissionwallet, 0) AS available_commission
       FROM member_performance WHERE regno = @r LIMIT 1`,
      { r: memberRegno }
    );
    topupBalance = Number(perf?.available_fund || 0);
    incomeBalance = Number(perf?.available_commission || 0);
  }
  res.json({
    status: 'true',
    topupBalance,
    incomeBalance,
    memberRegno,
    memberLinked: memberRegno > 0,
  });
}));

router.get('/api/partner/cashback/balance', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const [wallet, memberRegno] = await Promise.all([
    getCpWallet(pmid),
    memberRegnoForPartner(pmid),
  ]);
  let topupBalance = 0;
  let incomeBalance = 0;
  if (memberRegno > 0) {
    const perf = await db.queryOne(
      'affiliate',
      'SELECT COALESCE(available_fund, 0) AS available_fund, COALESCE(availablecommissionwallet, 0) AS available_commission FROM member_performance WHERE regno = @r LIMIT 1',
      { r: memberRegno }
    );
    topupBalance = Number(perf?.available_fund || 0);
    incomeBalance = Number(perf?.available_commission || 0);
  }
  res.json({
    status: 'true',
    ...wallet,
    topupBalance,
    incomeBalance,
    memberRegno,
    memberLinked: memberRegno > 0,
  });
}));

router.get('/api/partner/cashback/banks', ...guard, asyncHandler(async (_req, res) => {
  const banks = [
    { id: 1, label: 'HDFC (50200119109877)', holderName: 'M/S. CLUSTER LEVEL MARKETING PRIVATE LIMITED', upiId: '9946220005.eazypay@icici' },
    { id: 2, label: 'ICICI (Current A/C)', holderName: 'M/S. CLUSTER LEVEL MARKETING PRIVATE LIMITED', upiId: '9946220005.eazypay@icici' },
  ];
  res.json({ status: 'true', banks });
}));

// 3. C Point Request & List
router.post('/api/partner/cashback/cp-request', ...guard, requireKycApproved, receiptUpload.single('receipt'), asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const pmid = Number(req.user.pmid);
  const bankName = String(req.body?.bankName || '').trim();
  const amount = Number(req.body?.amount || 0);
  const cpPoints = Number(req.body?.cpPoints || amount || 0);
  const paymode = String(req.body?.paymode || '').trim();
  const referenceNo = String(req.body?.referenceNo || '').trim();
  const referenceDate = String(req.body?.referenceDate || new Date().toISOString().slice(0, 10)).trim();
  const remark = String(req.body?.remark || '').trim();
  const receiptUrl = req.file ? `/uploads/receipts/${req.file.filename}` : String(req.body?.receiptUrl || '').trim();

  if (!bankName) return res.status(400).json({ status: 'false', message: 'Select Bank is required' });
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ status: 'false', message: 'Enter a valid Amount' });
  if (!Number.isFinite(cpPoints) || cpPoints <= 0) return res.status(400).json({ status: 'false', message: 'Enter valid CP Points' });
  if (!paymode) return res.status(400).json({ status: 'false', message: 'Select Payment Mode' });

  const txId = crypto.randomBytes(12).toString('hex').toUpperCase();
  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_seller_cp_requests
       (pmid, bank_name, amount, cp_points, paymode, reference_no, reference_date, tx_id, receipt_url, remark, status)
     VALUES (@pmid, @bankName, @amount, @cpPoints, @paymode, @referenceNo, @referenceDate, @txId, @receiptUrl, @remark, 'Pending')
     RETURNING *`,
    { pmid, bankName, amount, cpPoints, paymode, referenceNo, referenceDate, txId, receiptUrl, remark }
  );
  res.json({ status: 'true', message: 'C Point request submitted for Admin approval', request: row });
}));

router.get('/api/partner/cashback/cp-requests', ...guard, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const pmid = Number(req.user.pmid);
  const fromDate = String(req.query.fromDate || '').trim();
  const toDate = String(req.query.toDate || '').trim();
  const search = String(req.query.search || '').trim();

  let where = 'pmid = @pmid';
  if (fromDate) where += ' AND created_at::date >= @fromDate::date';
  if (toDate) where += ' AND created_at::date <= @toDate::date';
  if (search) where += ' AND (reference_no ILIKE @q OR tx_id ILIKE @q OR paymode ILIKE @q OR remark ILIKE @q OR admin_remark ILIKE @q)';

  const requests = await db.query(
    DB,
    `SELECT id, bank_name, amount, cp_points, paymode, reference_no, reference_date, tx_id, receipt_url, remark, admin_remark, status, created_at, processed_at
     FROM dbo.commerza_seller_cp_requests
     WHERE ${where}
     ORDER BY id DESC LIMIT 200`,
    { pmid, fromDate: fromDate || null, toDate: toDate || null, q: `%${search}%` }
  );
  res.json({ status: 'true', requests });
}));

// 4. Transfer Cashback + Customer Lookup
router.get('/api/partner/cashback/customer-lookup', ...guard, asyncHandler(async (req, res) => {
  const q = String(req.query.query || '').trim();
  const membersOnly = String(req.query.membersOnly || '').toLowerCase() === 'true';
  if (!q) return res.json({ status: 'true', customer: null });
  const m = await db.queryOne(
    'affiliate',
    `SELECT regno, loginid, username, fname, lname, mobile, emailid
     FROM dbo.member_master
     WHERE lower(loginid) = lower(@q) OR lower(username) = lower(@q) OR mobile = @q OR lower(emailid) = lower(@q)
     LIMIT 1`,
    { q }
  );
  if (m) {
    return res.json({
      status: 'true',
      customer: {
        kind: 'member',
        regno: Number(m.regno),
        clid: 0,
        loginId: m.loginid,
        username: m.username || m.loginid,
        name: [m.fname, m.lname].filter(Boolean).join(' ').trim() || m.loginid,
        mobile: m.mobile || '',
        email: m.emailid || '',
      },
    });
  }
  if (membersOnly) return res.json({ status: 'true', customer: null });

  // CP cashback may be sent to a shopping customer as well as an affiliate member.
  const customer = await db.queryOne(
    DB,
    `SELECT clid, loginid, username, fname, lname, phone, emailid
     FROM dbo.tbl_customerlogin
     WHERE lower(COALESCE(loginid, '')) = lower(@q)
        OR lower(COALESCE(username, '')) = lower(@q)
        OR phone = @q
        OR lower(COALESCE(emailid, '')) = lower(@q)
     LIMIT 1`,
    { q }
  );
  if (!customer) return res.json({ status: 'true', customer: null });
  return res.json({
    status: 'true',
    customer: {
      kind: 'customer',
      regno: 0,
      clid: Number(customer.clid),
      loginId: customer.loginid || customer.username || customer.phone,
      username: customer.username || customer.loginid || customer.phone,
      name: [customer.fname, customer.lname].filter(Boolean).join(' ').trim()
        || customer.username || customer.loginid || customer.phone,
      mobile: customer.phone || '',
      email: customer.emailid || '',
    },
  });
}));

router.post('/api/partner/cashback/transfer', ...guard, requireKycApproved, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const pmid = Number(req.user.pmid);
  const orderId = String(req.body?.orderId || '').trim();
  const customerId = String(req.body?.customerId || '').trim();
  const cpPoints = Number(req.body?.cpPoints || 0);
  const remark = String(req.body?.remark || '').trim() || `Cashback transfer for Order ${orderId}`;

  if (!orderId) return res.status(400).json({ status: 'false', message: 'Order Id is required' });
  if (!customerId) return res.status(400).json({ status: 'false', message: 'Customer Id is required' });
  if (!Number.isFinite(cpPoints) || cpPoints <= 0) return res.status(400).json({ status: 'false', message: 'Enter valid CP Point amount' });

  const cust = await db.queryOne(
    'affiliate',
    `SELECT regno, loginid, username, fname, lname, mobile, emailid
     FROM dbo.member_master
     WHERE lower(loginid) = lower(@q) OR lower(username) = lower(@q) OR mobile = @q
     LIMIT 1`,
    { q: customerId }
  );
  const custLogin = !cust ? await db.queryOne(
    DB,
    `SELECT clid, loginid, username, fname, lname, phone, emailid, member_regno, referred_member_regno
     FROM dbo.tbl_customerlogin
     WHERE lower(loginid) = lower(@q) OR lower(username) = lower(@q) OR phone = @q OR lower(emailid) = lower(@q)
     LIMIT 1`,
    { q: customerId }
  ) : null;
  if (!cust && !custLogin) return res.status(404).json({ status: 'false', message: `Member or Customer "${customerId}" not found` });

  const custName = cust
    ? ([cust.fname, cust.lname].filter(Boolean).join(' ').trim() || cust.loginid)
    : ([custLogin.fname, custLogin.lname].filter(Boolean).join(' ').trim() || custLogin.loginid || custLogin.phone);
  const targetRegno = cust ? Number(cust.regno) : Number(custLogin.referred_member_regno || 0);
  const targetUname = cust ? (cust.loginid || cust.username || customerId) : (custLogin.loginid || custLogin.phone || customerId);
  const shopRow = await db.queryOne(DB, 'SELECT companyname FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid });
  const split = calculateClusterOfferSplit(cpPoints);
  await getCpWallet(pmid);

  const updated = await db.tx(DB, async (t) => {
    const debited = await t.queryOne(
      `UPDATE dbo.commerza_seller_cp_wallet
       SET used_cp = used_cp + @cp,
           available_cp = available_cp - @cp,
           updated_at = NOW()
       WHERE pmid = @pmid AND available_cp >= @cp
       RETURNING credit_cp, used_cp, available_cp`,
      { pmid, cp: cpPoints }
    );
    if (!debited) return null;
    if (custLogin && split.selfNet > 0) {
      await creditCustomerWallet(t, {
        clid: Number(custLogin.clid),
        loginid: custLogin.loginid || custLogin.phone,
        amount: split.selfNet,
        remark: `Cashback transfer from ${shopRow?.companyname || `Shop #${pmid}`} · Order ${orderId}`,
        trace: `TRF-${orderId}`,
      });
    }
    await t.query(
      `INSERT INTO dbo.commerza_seller_cp_ledger
         (pmid, customer_regno, customer_username, customer_name, customer_mobile, customer_email, order_id, direction, cp_points, remark)
       VALUES (@pmid, @regno, @uname, @name, @mobile, @email, @orderId, 'DEBIT', @cp, @remark)`,
      {
        pmid,
        regno: targetRegno,
        uname: targetUname,
        name: custName,
        mobile: cust ? (cust.mobile || '') : (custLogin.phone || ''),
        email: cust ? (cust.emailid || '') : (custLogin.emailid || ''),
        orderId,
        cp: cpPoints,
        remark,
      }
    );
    return debited;
  });

  if (!updated) {
    return res.status(400).json({ status: 'false', message: 'Insufficient CP Point balance in your Merchant Wallet.' });
  }

  const affRes = await applyAffiliateCashbackSplit({
    pmid,
    shopName: shopRow?.companyname || `Shop #${pmid}`,
    orderNo: orderId,
    totalCp: cpPoints,
    selfMemberRegno: cust ? targetRegno : 0,
    directReferrerRegno: !cust ? targetRegno : 0,
    creditSelfToMember: Boolean(cust),
    startAtSelf: !cust && targetRegno > 0,
    fromLabel: cust ? (cust.loginid || cust.username) : (custLogin?.phone || custLogin?.loginid),
  });
  if (custLogin && split.selfNet > 0) {
    require('../lib/fcmPush').notifyCustomerClid(
      Number(custLogin.clid),
      'Cashback Credited!',
      `₹${split.selfNet.toFixed(2)} cashback from ${shopRow?.companyname || `Shop #${pmid}`} has been added to your wallet.`,
      { type: 'cashback', amount: String(split.selfNet), orderId: String(orderId) }
    );
  }
  res.json({
    status: 'true',
    message: `Transferred ${cpPoints} CP (Self Net: ₹${affRes.split.selfNet.toFixed(2)}, Direct Referral: ₹${affRes.split.directCreditedAmount.toFixed(2)}, Generation: ${affRes.levelsCredited.length} level(s), Admin Pool: ${affRes.split.adminPool.toFixed(2)}).`,
    availableCp: Number(updated.available_cp),
    split: affRes.split,
    directCredited: affRes.directCredited,
    levelsCredited: affRes.levelsCredited,
  });
}));

function readWalletTransferInput(req) {
  const customerId = String(req.body?.customerId || '').trim();
  const amount = Math.round(Number(req.body?.amount || 0) * 100) / 100;
  const remark = String(req.body?.remark || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const requestId = String(req.body?.requestId || '').trim();
  if (!customerId) return { error: 'Member ID / Mobile is required.' };
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Enter a valid transfer amount.' };
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) return { error: 'Invalid transfer request. Please refresh and try again.' };
  return { customerId, amount, remark, requestId };
}

// No transaction PIN: the authenticated Partner session, linked member ownership, KYC and confirmation are required.
router.post('/api/partner/cashback/topup-transfer', ...guard, requireKycApproved, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const input = readWalletTransferInput(req);
  if (input.error) return res.status(400).json({ status: 'false', message: input.error });

  const senderRegno = await memberRegnoForPartner(pmid);
  if (!senderRegno) {
    return res.status(400).json({ status: 'false', message: 'No linked member account found for this shop.' });
  }

  const recipient = await findAffiliateMember(input.customerId);
  if (!recipient) {
    return res.status(404).json({ status: 'false', message: `Member "${input.customerId}" not found.` });
  }
  const recipientRegno = Number(recipient.regno);
  if (recipientRegno === senderRegno) {
    return res.status(400).json({ status: 'false', message: 'You cannot transfer Top-up Wallet funds to your own account.' });
  }

  const trf = await executeTopupWalletTransfer({
    fromRegno: senderRegno,
    toRegno: recipientRegno,
    amount: input.amount,
    remark: input.remark || 'Partner Panel transfer',
    transferRef: input.requestId,
  });
  if (!trf.ok) {
    return res.status(400).json({ status: 'false', message: trf.message || 'Top-up Wallet transfer failed.' });
  }
  const recipientName = [recipient.fname, recipient.lname].filter(Boolean).join(' ').trim() || recipient.loginid;

  res.json({
    status: 'true',
    repeated: Boolean(trf.repeated),
    transferRef: trf.transferRef,
    message: trf.repeated
      ? 'This transfer was already completed. Top-Up Wallet balance was not deducted again.'
      : `₹${input.amount.toFixed(2)} sent from Top-Up Wallet to ${recipientName} (${recipient.loginid}).`,
    topupBalance: trf.fromBalance,
    recipient: {
      regno: recipientRegno,
      loginId: recipient.loginid,
      name: recipientName,
      mobile: recipient.mobile || '',
    },
  });
}));

// Cashback distribution from the Partner's selected wallet to member Income Wallets.
router.post('/api/partner/cashback/income-transfer', ...guard, requireKycApproved, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const input = readWalletTransferInput(req);
  if (input.error) return res.status(400).json({ status: 'false', message: input.error });
  const sourceWallet = String(req.body?.sourceWallet || 'income').trim().toLowerCase();
  if (sourceWallet !== 'income' && sourceWallet !== 'topup') {
    return res.status(400).json({ status: 'false', message: 'Select a valid source wallet.' });
  }

  const senderRegno = await memberRegnoForPartner(pmid);
  if (!senderRegno) {
    return res.status(400).json({ status: 'false', message: 'No linked member account found for this shop.' });
  }

  const recipient = await findAffiliateMember(input.customerId);
  if (!recipient) {
    return res.status(404).json({ status: 'false', message: `Member "${input.customerId}" not found.` });
  }
  const recipientRegno = Number(recipient.regno);
  if (recipientRegno === senderRegno) {
    return res.status(400).json({ status: 'false', message: 'You cannot transfer Income Wallet funds to your own account.' });
  }

  const shop = await db.queryOne(DB, 'SELECT companyname FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid });

  const trf = await executeIncomeWalletTransfer({
    fromRegno: senderRegno,
    toRegno: recipientRegno,
    amount: input.amount,
    remark: input.remark || 'Partner Panel transfer',
    transferRef: input.requestId,
    sourceWallet,
    pmid,
    shopName: shop?.companyname || `Shop #${pmid}`,
  });
  if (!trf.ok) {
    return res.status(400).json({ status: 'false', message: trf.message || 'Income Wallet transfer failed.' });
  }
  const recipientName = [recipient.fname, recipient.lname].filter(Boolean).join(' ').trim() || recipient.loginid;

  res.json({
    status: 'true',
    repeated: Boolean(trf.repeated),
    transferRef: trf.transferRef,
    message: trf.repeated
      ? 'This cashback distribution was already completed. Your selected wallet was not debited again.'
      : `₹${input.amount.toFixed(2)} distributed from ${sourceWallet === 'topup' ? 'Top-Up Wallet' : 'Income Wallet'}: ₹${Number(trf.recipientAmount || 0).toFixed(2)} to ${recipientName}, ₹${Number(trf.referralAmount || 0).toFixed(2)} referral, ₹${Number(trf.generationAmount || 0).toFixed(2)} generation and ₹${Number(trf.adminAmount || 0).toFixed(2)} admin.`,
    sourceWallet,
    sourceBalance: trf.fromBalance,
    topupBalance: trf.topupBalance,
    incomeBalance: trf.incomeBalance,
    distribution: {
      grossAmount: input.amount,
      recipientAmount: Number(trf.recipientAmount || 0),
      referralAmount: Number(trf.referralAmount || 0),
      generationAmount: Number(trf.generationAmount || 0),
      adminAmount: Number(trf.adminAmount || 0),
      referralMember: trf.directCredited || null,
      generationLevels: trf.levelsCredited || [],
    },
    recipient: {
      regno: recipientRegno,
      loginId: recipient.loginid,
      name: recipientName,
      mobile: recipient.mobile || '',
    },
  });
}));

// Linked member wallet debit/credit history for the Partner transfer page.
router.get('/api/partner/cashback/income-history', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const memberRegno = await memberRegnoForPartner(pmid);
  if (!memberRegno) {
    return res.json({ status: 'true', rows: [], total: 0, page: 1, pageSize: 20, credits: 0, debits: 0 });
  }

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(10, parseInt(req.query.pageSize, 10) || 20));
  const offset = (page - 1) * pageSize;
  const requestedDirection = String(req.query.direction || '').trim().toLowerCase();
  const direction = requestedDirection === 'cr' || requestedDirection === 'dr' ? requestedDirection : '';
  const rawFromDate = String(req.query.fromDate || '').trim();
  const rawToDate = String(req.query.toDate || '').trim();
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(rawFromDate) ? rawFromDate : '';
  const toDate = /^\d{4}-\d{2}-\d{2}$/.test(rawToDate) ? rawToDate : '';
  const search = String(req.query.search || '').trim().slice(0, 100);

  let where = `ms.regno = @regno
    AND (COALESCE(ms.transactiontype, 0) = 3 OR upper(COALESCE(ms.referencenumber, '')) LIKE 'IWT-%')`;
  if (direction) where += ` AND lower(COALESCE(ms.crdrtype, '')) = @direction`;
  if (fromDate) where += ' AND ms.processdate::date >= @fromDate::date';
  if (toDate) where += ' AND ms.processdate::date <= @toDate::date';
  if (search) {
    where += ` AND (
      COALESCE(ms.remarks, '') ILIKE @search
      OR COALESCE(ms.referencenumber, '') ILIKE @search
      OR COALESCE(ms.traceno, '') ILIKE @search
      OR COALESCE(counterparty.loginid, '') ILIKE @search
      OR COALESCE(counterparty.username, '') ILIKE @search
      OR COALESCE(counterparty.mobile, '') ILIKE @search
    )`;
  }

  const params = {
    regno: memberRegno,
    direction,
    fromDate,
    toDate,
    search: `%${search}%`,
    limit: pageSize,
    offset,
  };
  const baseSql = `
    FROM dbo.money_statements ms
    LEFT JOIN dbo.member_master counterparty ON counterparty.regno = ms.typeid
    WHERE ${where}`;

  const [summary, rows] = await Promise.all([
    db.queryOne(
      'affiliate',
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(COALESCE(ms.cr_amount, 0)), 0) AS credits,
              COALESCE(SUM(COALESCE(ms.dr_amount, 0)), 0) AS debits
       ${baseSql}`,
      params
    ),
    db.query(
      'affiliate',
      `SELECT ms.processid, ms.processdate, COALESCE(ms.crdrtype, '') AS direction,
              COALESCE(ms.cr_amount, 0) AS credit, COALESCE(ms.dr_amount, 0) AS debit,
              COALESCE(ms.remarks, '') AS description,
              COALESCE(ms.old_bal, 0) AS old_balance, COALESCE(ms.balance, 0) AS balance,
              COALESCE(ms.referencenumber, ms.traceno, '') AS reference,
              COALESCE(ms.status, true) AS completed, COALESCE(ms.typeid, 0) AS counterparty_regno,
              COALESCE(NULLIF(counterparty.loginid, ''), NULLIF(counterparty.username, ''), '') AS counterparty_login,
              trim(concat_ws(' ', counterparty.fname, counterparty.lname)) AS counterparty_name
       ${baseSql}
       ORDER BY ms.processdate DESC NULLS LAST, ms.processid DESC
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);

  const cashbackTransferRefs = [...new Set(rows
    .filter((row) => String(row.direction || '').toLowerCase() === 'dr'
      && /^IWT-/i.test(String(row.reference || '')))
    .map((row) => String(row.reference)))];
  const payoutRows = cashbackTransferRefs.length
    ? await db.query(
      'affiliate',
      `WITH transfer_refs AS (
         SELECT unnest(@refs::text[]) AS transfer_ref
       )
       SELECT t.transfer_ref,
              CASE
                WHEN ms.referencenumber = t.transfer_ref || '-SELF' THEN 'Recipient'
                WHEN ms.referencenumber = t.transfer_ref || '-DR' THEN 'Referral'
                ELSE 'Generation Level ' || substring(ms.referencenumber FROM '-L([0-9]+)$')
              END AS allocation,
              ms.regno AS member_regno,
              COALESCE(NULLIF(member.loginid, ''), NULLIF(member.username, ''), 'CG' || ms.regno::text) AS member_login,
              trim(concat_ws(' ', member.fname, member.lname)) AS member_name,
              COALESCE(ms.cr_amount, 0) AS amount,
              ms.processdate AS credited_at
       FROM transfer_refs t
       JOIN dbo.money_statements ms
         ON left(COALESCE(ms.referencenumber, ''), length(t.transfer_ref) + 1) = t.transfer_ref || '-'
        AND lower(COALESCE(ms.crdrtype, '')) = 'cr'
        AND COALESCE(ms.status, true) = true
        AND (
          ms.referencenumber = t.transfer_ref || '-SELF'
          OR ms.referencenumber = t.transfer_ref || '-DR'
          OR ms.referencenumber ~ ('^' || t.transfer_ref || '-L[0-9]+$')
        )
       LEFT JOIN dbo.member_master member ON member.regno = ms.regno
       ORDER BY t.transfer_ref,
                CASE
                  WHEN ms.referencenumber = t.transfer_ref || '-SELF' THEN 1
                  WHEN ms.referencenumber = t.transfer_ref || '-DR' THEN 2
                  ELSE 3
                END,
                CASE
                  WHEN ms.referencenumber ~ ('^' || t.transfer_ref || '-L[0-9]+$')
                  THEN substring(ms.referencenumber FROM '-L([0-9]+)$')::int
                  ELSE 0
                END`,
      { refs: cashbackTransferRefs }
    )
    : [];
  const payoutsByTransfer = new Map();
  for (const payout of payoutRows) {
    const ref = String(payout.transfer_ref || '');
    const items = payoutsByTransfer.get(ref) || [];
    items.push({
      allocation: String(payout.allocation || ''),
      memberRegno: Number(payout.member_regno || 0),
      memberLogin: String(payout.member_login || ''),
      memberName: String(payout.member_name || ''),
      amount: Number(payout.amount || 0),
      creditedAt: payout.credited_at,
    });
    payoutsByTransfer.set(ref, items);
  }

  return res.json({
    status: 'true',
    memberRegno,
    rows: rows.map((row) => {
      const directionValue = String(row.direction || '').toLowerCase() === 'cr' ? 'Cr' : 'Dr';
      const reference = String(row.reference || '');
      const payouts = payoutsByTransfer.get(reference) || [];
      const paidOut = payouts.reduce((sum, payout) => sum + payout.amount, 0);
      const adminPool = payouts.length
        ? Math.max(0, Math.round((Number(row.debit || 0) - paidOut) * 100) / 100)
        : 0;
      const distribution = adminPool > 0
        ? [...payouts, {
          allocation: 'Admin pool',
          memberRegno: 0,
          memberLogin: '',
          memberName: 'Retained by admin',
          amount: adminPool,
          creditedAt: row.processdate,
        }]
        : payouts;
      return {
        id: Number(row.processid),
        date: row.processdate,
        direction: directionValue,
        credit: Number(row.credit || 0),
        debit: Number(row.debit || 0),
        description: row.description || '',
        oldBalance: Number(row.old_balance || 0),
        balance: Number(row.balance || 0),
        reference,
        wallet: /Source Wallet: Top-Up Wallet/i.test(String(row.description || '')) ? 'Top-Up Wallet' : 'Income Wallet',
        completed: row.completed !== false,
        counterpartyRegno: Number(row.counterparty_regno || 0),
        counterpartyLogin: row.counterparty_login || '',
        counterpartyName: row.counterparty_name || '',
        distribution: directionValue === 'Dr' && /^IWT-/i.test(reference) ? distribution : [],
      };
    }),
    total: Number(summary?.total || 0),
    credits: Number(summary?.credits || 0),
    debits: Number(summary?.debits || 0),
    page,
    pageSize,
  });
}));

// 5. C Point Statement
router.get('/api/partner/cashback/statement', ...guard, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const pmid = Number(req.user.pmid);
  const fromDate = String(req.query.fromDate || '').trim();
  const toDate = String(req.query.toDate || '').trim();
  const search = String(req.query.search || '').trim();

  let where = 'pmid = @pmid';
  if (fromDate) where += ' AND created_at::date >= @fromDate::date';
  if (toDate) where += ' AND created_at::date <= @toDate::date';
  if (search) where += ' AND (customer_username ILIKE @q OR customer_name ILIKE @q OR customer_mobile ILIKE @q OR order_id ILIKE @q OR remark ILIKE @q)';

  const [wallet, rows] = await Promise.all([
    getCpWallet(pmid),
    db.query(
      DB,
      `SELECT id, customer_username, customer_name, customer_mobile, customer_email, order_id, direction, cp_points, remark, created_at
       FROM dbo.commerza_seller_cp_ledger
       WHERE ${where}
       ORDER BY id DESC LIMIT 300`,
      { pmid, fromDate: fromDate || null, toDate: toDate || null, q: `%${search}%` }
    ),
  ]);

  res.json({ status: 'true', ...wallet, rows });
}));

// 6. Generate QR
router.get('/api/partner/cashback/qr', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const [shop, config, loginRow] = await Promise.all([
    db.queryOne(DB, 'SELECT pmid, companyname, address, pincode, areaname, mobileno, comemailid FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid }),
    getOrCreateConfig(pmid),
    db.queryOne(DB, 'SELECT loginid FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1', { pmid }),
  ]);

  const shopCode = String(loginRow?.loginid || req.user?.userName || `SHOP${pmid}`).trim();
  const qrPayload = JSON.stringify({
    app: 'commerzaa',
    type: 'shop_cashback',
    pmid,
    shopCode,
  });
  const qrDataUrl = await QRCode.toDataURL(qrPayload, {
    width: 360,
    margin: 2,
    color: { dark: '#0b2a36', light: '#ffffff' },
  });

  res.json({
    status: 'true',
    shopCode,
    shopName: shop?.companyname || `Shop #${pmid}`,
    address: shop?.address || '',
    qrText: `${shopCode}|${shop?.companyname || `Shop #${pmid}`}`,
    qrPayload,
    qrDataUrl,
    config,
  });
}));

// 7. QR C Point Request (List + Send / Reject)
router.get('/api/partner/cashback/qr-requests', ...guard, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const pmid = Number(req.user.pmid);
  const fromDate = String(req.query.fromDate || '').trim();
  const toDate = String(req.query.toDate || '').trim();
  const status = String(req.query.status || 'all').trim();
  const search = String(req.query.search || '').trim();

  let where = 'pmid = @pmid';
  if (fromDate) where += ' AND created_at::date >= @fromDate::date';
  if (toDate) where += ' AND created_at::date <= @toDate::date';
  if (status && status.toLowerCase() !== 'all') where += ' AND lower(status) = lower(@status)';
  if (search) where += ' AND (customer_name ILIKE @q OR customer_username ILIKE @q OR order_no ILIKE @q OR customer_mobile ILIKE @q)';

  const requests = await db.query(
    DB,
    `SELECT id, customer_regno, customer_clid, requester_type, referral_member_regno,
            customer_username, customer_name, customer_mobile, customer_email,
            order_no, bill_amount, cp_points,
            self_gross, admin_charge, tds_amount, self_net,
            generation_pool, purchase_pool, repurchase_pool, admin_pool,
            receipt_url, note, status, admin_remark, created_at, processed_at
     FROM dbo.commerza_qr_cashback_requests
     WHERE ${where}
     ORDER BY id DESC LIMIT 200`,
    { pmid, fromDate: fromDate || null, toDate: toDate || null, status: status || null, q: `%${search}%` }
  );
  res.json({ status: 'true', requests });
}));

router.get('/api/partner/cashback/qr-wallet-balances', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const linkedMemberRegno = await memberRegnoForPartner(pmid);
  const [partnerTopupRaw, partnerIncomeRaw, pendingWithdrawRaw, memberPerfRow] = await Promise.all([
    db.scalar(DB, "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(18,2) FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid AND wallet_type = 'topup'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(18,2) FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid AND COALESCE(wallet_type, 'income') = 'income'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(18,2) FROM dbo.commerza_partner_withdrawals WHERE pmid = @pmid AND status = 'pending'", { pmid }),
    linkedMemberRegno > 0
      ? db.queryOne('affiliate', 'SELECT COALESCE(available_fund, 0) AS topup, COALESCE(availablecommissionwallet, 0) AS income FROM dbo.member_performance WHERE regno = @r LIMIT 1', { r: linkedMemberRegno })
      : null,
  ]);
  const topupBalance = round2(
    Math.max(0, Number(partnerTopupRaw || 0)) + Math.max(0, Number(memberPerfRow?.topup || 0))
  );
  const incomeBalance = round2(
    Math.max(0, Number(partnerIncomeRaw || 0) - Number(pendingWithdrawRaw || 0)) + Math.max(0, Number(memberPerfRow?.income || 0))
  );
  res.json({ status: 'true', topupBalance, incomeBalance, memberLinked: linkedMemberRegno > 0 });
}));

router.post('/api/partner/cashback/qr-requests/:id/action', ...guard, requireKycApproved, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const pmid = Number(req.user.pmid);
  const id = parseInt(req.params.id, 10);
  const action = String(req.body?.action || '').trim().toLowerCase();
  const remark = String(req.body?.remark || '').trim();

  if (!['send', 'approve', 'reject'].includes(action)) {
    return res.status(400).json({ status: 'false', message: 'Invalid action' });
  }

  const row = await db.queryOne(
    DB,
    'SELECT * FROM dbo.commerza_qr_cashback_requests WHERE id = @id AND pmid = @pmid LIMIT 1',
    { id, pmid }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'QR request not found' });
  const requestStatus = String(row.status).toLowerCase();
  if (!['pending', 'processing'].includes(requestStatus)) {
    return res.status(400).json({ status: 'false', message: `Request already ${row.status}` });
  }
  if (requestStatus === 'processing' && action !== 'approve') {
    return res.status(409).json({ status: 'false', message: 'This approval is being finalized. Retry Approve to safely resume it.' });
  }

  if (action === 'reject') {
    await db.query(
      DB,
      `UPDATE dbo.commerza_qr_cashback_requests
       SET status = 'Rejected', admin_remark = @remark, processed_at = NOW()
       WHERE id = @id`,
      { id, remark: remark || 'Rejected by seller' }
    );
    const fcmPush = require('../lib/fcmPush');
    const rejMsg = `Your cashback bill request (₹${Number(row.bill_amount || 0).toFixed(2)}) was rejected${remark ? `: ${remark}` : '.'}`;
    if (Number(row.customer_clid || 0) > 0) {
      fcmPush.notifyCustomerClid(Number(row.customer_clid), '❌ Cashback Request Rejected', rejMsg, { type: 'cashback', status: 'rejected', requestId: String(id) }).catch(() => {});
    } else if (Number(row.customer_regno || 0) > 0) {
      fcmPush.notifyMemberByRegno(Number(row.customer_regno), '❌ Cashback Request Rejected', rejMsg, { type: 'cashback', status: 'rejected', requestId: String(id) }).catch(() => {});
    }
    return res.json({ status: 'true', message: 'QR cashback request rejected' });
  }

  const cpPoints = Number(row.cp_points || 0);
  const walletSource = String(req.body?.walletSource || 'topup').trim().toLowerCase();
  if (!['topup', 'income'].includes(walletSource)) {
    return res.status(400).json({ status: 'false', message: 'Invalid walletSource. Use topup or income.' });
  }
  const split = calculateClusterOfferSplit(cpPoints);
  const shopRow = await db.queryOne(DB, 'SELECT companyname FROM portal_master WHERE pmid = @pmid LIMIT 1', { pmid });
  const shopName = shopRow?.companyname || `Shop #${pmid}`;
  const customerClid = Number(row.customer_clid || 0);
  const memberRegno = Number(row.customer_regno || 0);
  const referralMemberRegno = Number(row.referral_member_regno || 0);
  const isCustomerRequester = customerClid > 0 || String(row.requester_type || '').toLowerCase() === 'customer';
  const linkedMemberRegno = await memberRegnoForPartner(pmid);

  const [partnerTopupRaw, partnerIncomeRaw, pendingWithdrawRaw, memberPerfRow] = await Promise.all([
    db.scalar(DB, "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(18,2) FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid AND wallet_type = 'topup'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(18,2) FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid AND COALESCE(wallet_type, 'income') = 'income'", { pmid }),
    db.scalar(DB, "SELECT COALESCE(SUM(amount), 0)::numeric(18,2) FROM dbo.commerza_partner_withdrawals WHERE pmid = @pmid AND status = 'pending'", { pmid }),
    linkedMemberRegno > 0
      ? db.queryOne('affiliate', 'SELECT COALESCE(available_fund, 0) AS topup, COALESCE(availablecommissionwallet, 0) AS income FROM dbo.member_performance WHERE regno = @r LIMIT 1', { r: linkedMemberRegno })
      : null,
  ]);
  const partnerTopupBal = Math.max(0, Number(partnerTopupRaw || 0));
  const partnerIncomeBal = Math.max(0, Number(partnerIncomeRaw || 0) - Number(pendingWithdrawRaw || 0));
  const memberTopupBal = Math.max(0, Number(memberPerfRow?.topup || 0));
  const memberIncomeBal = Math.max(0, Number(memberPerfRow?.income || 0));
  const totalTopupBal = round2(partnerTopupBal + memberTopupBal);
  const totalIncomeBal = round2(partnerIncomeBal + memberIncomeBal);

  let chosenSource = '';
  let deductedWalletLabel = '';
  let deductedAccountLabel = '';
  if (cpPoints > 0) {
    if (walletSource === 'topup') {
      if (partnerTopupBal >= cpPoints) {
        chosenSource = 'partner_topup';
        deductedWalletLabel = 'topup';
        deductedAccountLabel = `Partner Top-Up Wallet (${shopName})`;
      } else if (linkedMemberRegno > 0 && memberTopupBal >= cpPoints) {
        chosenSource = 'member_topup';
        deductedWalletLabel = 'member_topup';
        deductedAccountLabel = `Member Top-Up Wallet (Reg #${linkedMemberRegno})`;
      } else if (partnerIncomeBal >= cpPoints || (linkedMemberRegno > 0 && memberIncomeBal >= cpPoints)) {
        return res.status(409).json({
          status: 'false',
          code: 'TOPUP_INSUFFICIENT_OFFER_INCOME',
          message: `Top-up wallet has insufficient balance (Available: ₹${totalTopupBal.toFixed(2)}, Required: ₹${cpPoints.toFixed(2)}). Do you want to proceed and reduce it from your Income Wallet?`,
          requiredAmount: cpPoints,
          topupBalance: totalTopupBal,
          incomeBalance: totalIncomeBal,
        });
      } else {
        return res.status(400).json({
          status: 'false',
          code: 'BOTH_WALLETS_INSUFFICIENT',
          message: `Insufficient balance on both Top-Up Wallet (₹${totalTopupBal.toFixed(2)}) and Income Wallet (₹${totalIncomeBal.toFixed(2)}). Please top up your wallet.`,
          requiredAmount: cpPoints,
          topupBalance: totalTopupBal,
          incomeBalance: totalIncomeBal,
        });
      }
    } else {
      if (partnerIncomeBal >= cpPoints) {
        chosenSource = 'partner_income';
        deductedWalletLabel = 'income';
        deductedAccountLabel = `Partner Income Wallet (${shopName})`;
      } else if (linkedMemberRegno > 0 && memberIncomeBal >= cpPoints) {
        chosenSource = 'member_income';
        deductedWalletLabel = 'member_income';
        deductedAccountLabel = `Member Income Wallet (Reg #${linkedMemberRegno})`;
      } else {
        return res.status(400).json({
          status: 'false',
          code: 'BOTH_WALLETS_INSUFFICIENT',
          message: `Insufficient balance on both Top-Up Wallet (₹${totalTopupBal.toFixed(2)}) and Income Wallet (₹${totalIncomeBal.toFixed(2)}). Please top up your wallet.`,
          requiredAmount: cpPoints,
          topupBalance: totalTopupBal,
          incomeBalance: totalIncomeBal,
        });
      }
    }
  }

  let memberDeductDone = false;
  if (cpPoints > 0 && (chosenSource === 'member_topup' || chosenSource === 'member_income')) {
    const col = chosenSource === 'member_topup' ? 'available_fund' : 'availablecommissionwallet';
    const okMem = await db.tx('affiliate', async (tAff) => {
      await tAff.exec('SELECT pg_advisory_xact_lock(hashtext(@k))', { k: `qr-cashback-mem-debit:${linkedMemberRegno}` });
      const cur = await tAff.queryOne(`SELECT COALESCE(${col}, 0) AS bal FROM dbo.member_performance WHERE regno = @r FOR UPDATE`, { r: linkedMemberRegno });
      const oldBal = Number(cur?.bal || 0);
      if (oldBal < cpPoints) return false;
      const newBal = round2(oldBal - cpPoints);
      await tAff.exec(`UPDATE dbo.member_performance SET ${col} = @bal WHERE regno = @r`, { r: linkedMemberRegno, bal: newBal });
      await tAff.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
      const nextPid = await tAff.queryOne('SELECT COALESCE(MAX(processid), 0) + 1 AS pid FROM dbo.money_statements');
      await tAff.exec(
        `INSERT INTO dbo.money_statements
           (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, status, traceno, old_bal, balance, transactiontype, referencenumber)
         VALUES (@pid, @regno, NOW(), 'Dr', 0, @amt, @remark, 'Cashback', true, @trace, @old, @bal, 2, @trace)`,
        {
          pid: Number(nextPid?.pid || 1),
          regno: linkedMemberRegno,
          amt: cpPoints,
          remark: `QR Cashback approved for ${row.order_no || `SQR-${id}`} (${deductedAccountLabel})`,
          trace: `SQR-DEBIT-${id}`,
          old: oldBal,
          bal: newBal,
        }
      );
      return true;
    });
    if (!okMem) {
      return res.status(400).json({
        status: 'false',
        code: 'BOTH_WALLETS_INSUFFICIENT',
        message: 'Wallet balance changed. Please top up your wallet and try again.',
        requiredAmount: cpPoints,
        topupBalance: totalTopupBal,
        incomeBalance: totalIncomeBal,
      });
    }
    memberDeductDone = true;
  }

  const includeDeductedCols = await hasDeductedWalletColumns();
  let wasProcessing = false;
  const ok = await db.tx(DB, async (t) => {
    const locked = await t.queryOne(
      'SELECT id, status FROM dbo.commerza_qr_cashback_requests WHERE id = @id AND pmid = @pmid FOR UPDATE',
      { id, pmid }
    );
    if (!locked || !['pending', 'processing'].includes(String(locked.status).toLowerCase())) return 'ALREADY_PROCESSED';
    wasProcessing = String(locked.status).toLowerCase() === 'processing';

    if (!wasProcessing && cpPoints > 0 && (chosenSource === 'partner_topup' || chosenSource === 'partner_income')) {
      const wType = chosenSource === 'partner_topup' ? 'topup' : 'income';
      await t.exec('SELECT pg_advisory_xact_lock(hashtext(@k))', { k: `partner-wallet:${pmid}:${wType}` });
      const curBal = Number(await t.scalar(
        "SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(18,2) FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid AND COALESCE(wallet_type, 'income') = @wt",
        { pmid, wt: wType }
      ) || 0);
      if (curBal < cpPoints) return 'INSUFFICIENT_WALLET';
      await t.exec(
        `INSERT INTO dbo.commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, ref_id)
         VALUES (@pmid, @wt, 'debit', 'qr_cashback', @amt, @desc, @refId)`,
        {
          pmid,
          wt: wType,
          amt: cpPoints,
          desc: `QR Cashback approved · Order ${row.order_no || `SQR-${id}`} · Buyer ${row.customer_username || row.customer_name || ''}`.slice(0, 500),
          refId: `SQR-DEBIT-${id}`,
        }
      );
    }

    if (!wasProcessing && isCustomerRequester && memberRegno <= 0 && customerClid > 0 && split.selfNet > 0) {
      await creditCustomerWallet(t, {
        clid: customerClid,
        loginid: row.customer_username || String(customerClid),
        amount: split.selfNet,
        remark: `Shop QR Cashback from ${shopName} · Bill ₹${Number(row.bill_amount || 0).toFixed(2)}`,
        trace: `SQR-${id}`,
      });
    }

    await t.query(
      `UPDATE dbo.commerza_qr_cashback_requests
       SET status = 'Processing',
           self_gross = @selfGross,
           admin_charge = @adm,
           tds_amount = @tds,
           self_net = @selfNet,
           generation_pool = @genPool,
           purchase_pool = @purPool,
           repurchase_pool = @repPool,
           admin_pool = @admPool,
           ${includeDeductedCols ? 'deducted_wallet = @dedWallet, deducted_account = @dedAccount,' : ''}
           admin_remark = @remark,
           processed_at = NOW()
       WHERE id = @id`,
      {
        id,
        selfGross: split.selfGross,
        adm: split.adminCharge,
        tds: split.tdsAmount,
        selfNet: split.selfNet,
        genPool: split.generationPool,
        purPool: split.purchasePool,
        repPool: split.repurchasePool,
        admPool: split.adminPool,
        ...(includeDeductedCols ? { dedWallet: deductedWalletLabel, dedAccount: deductedAccountLabel } : {}),
        remark: remark || `Approved (${deductedAccountLabel || 'Wallet'}) · Self Net ₹${split.selfNet.toFixed(2)} · Gen Pool ${split.generationPool.toFixed(2)}`,
      }
    );

    if (!wasProcessing) await t.query(
      `INSERT INTO dbo.commerza_seller_cp_ledger
         (pmid, customer_regno, customer_username, customer_name, customer_mobile, customer_email, order_id, direction, cp_points, remark)
       VALUES (@pmid, @regno, @uname, @name, @mobile, @email, @orderNo, 'DEBIT', @cp, @remark)`,
      {
        pmid,
        regno: memberRegno || referralMemberRegno || 0,
        uname: row.customer_username || '',
        name: row.customer_name || '',
        mobile: row.customer_mobile || '',
        email: row.customer_email || '',
        orderNo: row.order_no || '',
        cp: cpPoints,
        remark: remark || `[${deductedAccountLabel || 'Wallet'}] QR Cashback approved for bill ₹${Number(row.bill_amount || 0).toFixed(2)} (Self Net ₹${split.selfNet.toFixed(2)})`,
      }
    );
    return 'OK';
  });

  if (ok !== 'OK' && memberDeductDone) {
    // Compensate member wallet if shopping tx did not finalize
    const col = chosenSource === 'member_topup' ? 'available_fund' : 'availablecommissionwallet';
    await db.exec('affiliate', `UPDATE dbo.member_performance SET ${col} = COALESCE(${col}, 0) + @amt WHERE regno = @r`, { r: linkedMemberRegno, amt: cpPoints });
  }

  if (ok === 'ALREADY_PROCESSED') {
    return res.status(409).json({ status: 'false', message: 'Request was already processed.' });
  }
  if (ok !== 'OK') {
    return res.status(400).json({
      status: 'false',
      code: 'BOTH_WALLETS_INSUFFICIENT',
      message: 'Insufficient balance in your wallet. Please top up your wallet.',
      requiredAmount: cpPoints,
      topupBalance: totalTopupBal,
      incomeBalance: totalIncomeBal,
    });
  }

  if (!wasProcessing && isCustomerRequester && memberRegno <= 0 && customerClid > 0 && split.selfNet > 0) {
    require('../lib/fcmPush').notifyCustomerClid(
      customerClid,
      'QR Cashback Approved!',
      `₹${split.selfNet.toFixed(2)} cashback from ${shopName} has been added to your wallet.`,
      { type: 'cashback', amount: String(split.selfNet), requestId: String(id) }
    );
  }

  let affRes = {
    split: {
      ...split,
      directCredited: false,
      directCreditedAmount: 0,
      allocatedGenGross: 0,
      unallocatedDirectToAdmin: split.directGross,
      unallocatedGenToAdmin: split.generationPool,
      adminPool: round2(split.baseAdminPool + split.directGross + split.generationPool),
    },
    directCredited: null,
    levelsCredited: [],
  };
  if (isCustomerRequester) {
    if (memberRegno > 0) {
      affRes = await applyAffiliateCashbackSplit({
        pmid,
        shopName,
        orderNo: row.order_no || `SQR-${id}`,
        totalCp: cpPoints,
        selfMemberRegno: memberRegno,
        directReferrerRegno: referralMemberRegno,
        creditSelfToMember: true,
        startAtSelf: true,
        idempotencyPrefix: `SQR-${id}`,
        fromLabel: row.customer_username || row.customer_name || `C${customerClid}`,
      });
    } else if (referralMemberRegno > 0) {
      affRes = await applyAffiliateCashbackSplit({
        pmid,
        shopName,
        orderNo: row.order_no || `SQR-${id}`,
        totalCp: cpPoints,
        selfMemberRegno: 0,
        directReferrerRegno: referralMemberRegno,
        creditSelfToMember: false,
        startAtSelf: true,
        idempotencyPrefix: `SQR-${id}`,
        fromLabel: row.customer_username || row.customer_name || `C${customerClid}`,
      });
    }
  } else if (memberRegno > 0) {
    affRes = await applyAffiliateCashbackSplit({
      pmid,
      shopName,
      orderNo: row.order_no || `SQR-${id}`,
      totalCp: cpPoints,
      selfMemberRegno: memberRegno,
      directReferrerRegno: 0,
      creditSelfToMember: true,
      startAtSelf: false,
      idempotencyPrefix: `SQR-${id}`,
      fromLabel: row.customer_username || `M${memberRegno}`,
    });
  }

  const unallocAdmin = round2(affRes.split.unallocatedDirectToAdmin + affRes.split.unallocatedGenToAdmin);
  const finalRemark = remark || `Approved · Self Net ₹${affRes.split.selfNet.toFixed(2)} · Direct ${affRes.directCredited ? `${affRes.directCredited.loginid} ₹${affRes.split.directCreditedAmount.toFixed(2)}` : '→ Admin'} · Gen ${affRes.levelsCredited.length} lvl · Admin ${affRes.split.adminPool.toFixed(2)}`;
  await db.query(
    DB,
    `UPDATE dbo.commerza_qr_cashback_requests
     SET status = 'Approved',
         direct_pool = @dirPool,
         direct_net = @dirNet,
         direct_member_regno = @dirRegno,
         direct_member_loginid = @dirLogin,
         generation_pool = @genAlloc,
         unallocated_admin_pool = @unalloc,
         admin_pool = @admTotal,
         admin_remark = @finalRemark
     WHERE id = @id`,
    {
      id,
      dirPool: affRes.directCredited ? affRes.split.directGross : 0,
      dirNet: affRes.split.directCreditedAmount,
      dirRegno: Number(affRes.directCredited?.regno || 0),
      dirLogin: String(affRes.directCredited?.loginid || ''),
      genAlloc: affRes.split.allocatedGenGross,
      unalloc: unallocAdmin,
      admTotal: affRes.split.adminPool,
      finalRemark,
    }
  );

  if (isCustomerRequester && memberRegno <= 0 && customerClid > 0 && affRes.split.selfNet > 0) {
    require('../lib/fcmPush').notifyCustomerClid(
      customerClid,
      '🎉 Cashback Credited!',
      `₹${affRes.split.selfNet.toFixed(2)} cashback from ${shopName} added to your Customer Wallet!`,
      { type: 'cashback', requestId: String(id), orderNo: row.order_no || `SQR-${id}` }
    ).catch(() => {});
  }

  res.json({
    status: 'true',
    message: `Approved (${deductedAccountLabel || 'Top-Up Wallet'})! Total ${cpPoints.toFixed(2)} CP → Self Net ₹${affRes.split.selfNet.toFixed(2)}, Direct Net ₹${affRes.split.directCreditedAmount.toFixed(2)}, Gen ${affRes.levelsCredited.length} level(s), Admin ${affRes.split.adminPool.toFixed(2)} CP.`,
    deductedWallet: deductedWalletLabel,
    deductedAccount: deductedAccountLabel,
    split: affRes.split,
    directCredited: affRes.directCredited,
    levelsCredited: affRes.levelsCredited,
  });
}));

// ---- Public / Customer & Member QR Scan Endpoints ----
function normalizeShopScanCode(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      s = String(parsed.shopCode || parsed.pmid || '').trim();
    } catch { /* keep raw */ }
  }
  if (/^shop:/i.test(s)) s = s.slice(5).trim();
  if (s.includes('|')) s = s.split('|')[0].trim();
  return s;
}

router.get('/api/storefront/shop-qr', asyncHandler(async (_req, res) => {
  await ensureCashbackSchema();
  const shops = await db.query(
    DB,
    `SELECT pm.pmid, pm.companyname, pm.address, pm.pincode, pm.areaname,
            COALESCE(pl.loginid, pm.pmid::text) AS shop_code,
            COALESCE(mc.cash_back_type, 'P') AS cashback_type,
            COALESCE(mc.cash_back_value, 1) AS cashback_value,
            COALESCE(mc.min_purchase_amount, 0) AS min_purchase_amount
     FROM portal_master pm
     LEFT JOIN LATERAL (
       SELECT loginid FROM portal_login WHERE pmid = pm.pmid ORDER BY plid ASC LIMIT 1
     ) pl ON TRUE
     LEFT JOIN LATERAL (
       SELECT * FROM dbo.merchant_configuration WHERE merchant_id = pm.pmid ORDER BY mcid ASC LIMIT 1
     ) mc ON TRUE
     WHERE COALESCE(pm.active, true) = true AND COALESCE(pm.isverified, 0) = 1
     ORDER BY pm.pmid ASC
     LIMIT 100`
  );
  res.json({
    status: 'true',
    shops: shops.map((s) => ({
      pmid: Number(s.pmid),
      shopCode: s.shop_code,
      shopName: s.companyname || `Shop #${s.pmid}`,
      address: s.address || '',
      pincode: s.pincode || '',
      areaName: s.areaname || '',
      cashbackType: String(s.cashback_type || 'P').toUpperCase() === 'F' ? 'F' : 'P',
      cashbackValue: Number(s.cashback_value ?? 1),
      minPurchaseAmount: Number(s.min_purchase_amount ?? 0),
    })),
  });
}));

router.get('/api/storefront/shop-qr/my-requests', auth, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const userType = String(req.user?.userType || '');
  if (userType === 'customer') {
    const clid = Number(req.user?.clid || 0);
    const rows = await db.query(
      DB,
      `SELECT r.id, r.pmid, r.shop_code, pm.companyname AS shop_name, r.order_no, r.bill_amount, r.cp_points,
              r.self_gross, r.admin_charge, r.tds_amount, r.self_net, r.generation_pool,
              r.receipt_url, r.note, r.status, r.admin_remark, r.created_at, r.processed_at
       FROM dbo.commerza_qr_cashback_requests r
       LEFT JOIN portal_master pm ON pm.pmid = r.pmid
       WHERE r.customer_clid = @clid
       ORDER BY r.id DESC LIMIT 100`,
      { clid }
    );
    return res.json({ status: 'true', requests: rows });
  }
  if (userType === 'member') {
    const regno = Number(req.user?.plid || 0);
    const rows = await db.query(
      DB,
      `SELECT r.id, r.pmid, r.shop_code, pm.companyname AS shop_name, r.order_no, r.bill_amount, r.cp_points,
              r.self_gross, r.admin_charge, r.tds_amount, r.self_net, r.generation_pool,
              r.requester_type, r.customer_name, r.receipt_url, r.note, r.status, r.admin_remark, r.created_at, r.processed_at
       FROM dbo.commerza_qr_cashback_requests r
       LEFT JOIN portal_master pm ON pm.pmid = r.pmid
       WHERE r.customer_regno = @regno OR r.referral_member_regno = @regno
       ORDER BY r.id DESC LIMIT 100`,
      { regno }
    );
    return res.json({ status: 'true', requests: rows });
  }
  return res.status(403).json({ status: 'false', message: 'Customer or Member login required' });
}));

router.get('/api/storefront/shop-qr/:shopCode', asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const code = normalizeShopScanCode(req.params.shopCode);
  const shop = await db.queryOne(
    DB,
    `SELECT pm.pmid, pm.companyname, pm.address, pm.pincode, pm.areaname, pl.loginid
     FROM portal_master pm
     LEFT JOIN portal_login pl ON pl.pmid = pm.pmid
     WHERE lower(COALESCE(pl.loginid, '')) = lower(@code)
        OR lower(COALESCE(pl.username, '')) = lower(@code)
        OR pm.pmid::text = @code
     ORDER BY pl.plid ASC LIMIT 1`,
    { code }
  );
  if (!shop) return res.status(404).json({ status: 'false', message: 'Registered shop not found' });

  const config = await getOrCreateConfig(Number(shop.pmid));
  res.json({
    status: 'true',
    shop: {
      pmid: Number(shop.pmid),
      shopCode: shop.loginid || String(shop.pmid),
      shopName: shop.companyname,
      address: shop.address || '',
      pincode: shop.pincode || '',
      areaName: shop.areaname || '',
    },
    scanFields: {
      billAmountRequired: config.billAmountFlag === 1,
      receiptUploadRequired: config.receiptUploadFlag === 1,
      cashbackType: config.cashbackType,
      cashbackValue: config.cashbackValue,
      minPurchaseAmount: config.minPurchaseAmount,
    },
    splitInfo: {
      selfPercent: 50,
      adminChargePercent: 5,
      tdsPercent: 5,
      directPercent: 20,
      generationPercent: 20,
      generationLevels: 10,
      perLevelPercent: 2,
      purchasePercent: 0,
      repurchasePercent: 0,
      adminPercent: 10,
      unallocatedToAdmin: true,
    },
  });
}));

router.post('/api/storefront/shop-qr/upload-receipt', (req, res, next) => {
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('multipart/form-data')) return receiptUpload.single('receipt')(req, res, next);
  return next();
}, asyncHandler(async (req, res) => {
  if (req.file) {
    return res.json({ status: 'true', receiptUrl: `/uploads/receipts/${req.file.filename}` });
  }
  const encoded = String(req.body?.fileData || '').trim();
  if (!encoded) return res.status(400).json({ status: 'false', message: 'Receipt image or PDF is required' });
  const bytes = Buffer.from(encoded.replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) {
    return res.status(400).json({ status: 'false', message: 'Receipt must be between 1 byte and 8 MB' });
  }
  let ext = null;
  if (bytes.subarray(0, 5).toString() === '%PDF-') ext = '.pdf';
  else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ext = '.jpg';
  else if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ext = '.png';
  if (!ext) {
    return res.status(400).json({ status: 'false', message: 'Receipt must be a valid JPG, PNG, or PDF file' });
  }
  const outName = `rcpt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
  fs.writeFileSync(path.join(RECEIPT_DIR, outName), bytes);
  res.json({ status: 'true', receiptUrl: `/uploads/receipts/${outName}` });
}));

router.post('/api/storefront/shop-qr/submit', optionalAuth, asyncHandler(async (req, res) => {
  await ensureCashbackSchema();
  const shopCode = normalizeShopScanCode(req.body?.shopCode || req.body?.pmid || '');
  const billAmount = Number(req.body?.billAmount || 0);
  const requestedCashbackAmount = Number(req.body?.cashbackAmount || 0);
  const receiptUrl = String(req.body?.receiptUrl || '').trim();
  const note = String(req.body?.note || '').trim();
  const providedOrderNo = String(req.body?.orderNo || req.body?.orderNumber || '').trim().slice(0, 80);

  if (!shopCode) return res.status(400).json({ status: 'false', message: 'Shop code is required' });

  const shop = await db.queryOne(
    DB,
    `SELECT pm.pmid, pm.companyname, pl.loginid
     FROM portal_master pm
     LEFT JOIN portal_login pl ON pl.pmid = pm.pmid
     WHERE lower(COALESCE(pl.loginid, '')) = lower(@code)
        OR lower(COALESCE(pl.username, '')) = lower(@code)
        OR pm.pmid::text = @code
     ORDER BY pl.plid ASC LIMIT 1`,
    { code: shopCode }
  );
  if (!shop) return res.status(404).json({ status: 'false', message: 'Shop not found' });

  const config = await getOrCreateConfig(Number(shop.pmid));
  if (config.billAmountFlag === 1 && (!Number.isFinite(billAmount) || billAmount <= 0)) {
    return res.status(400).json({ status: 'false', message: 'Bill amount is mandatory for this shop' });
  }
  if (config.receiptUploadFlag === 1 && !receiptUrl) {
    return res.status(400).json({ status: 'false', message: 'Receipt image is mandatory for this shop' });
  }
  if (config.billAmountFlag === 1 && config.minPurchaseAmount > 0 && (!Number.isFinite(billAmount) || billAmount < config.minPurchaseAmount)) {
    return res.status(400).json({
      status: 'false',
      message: `Minimum purchase amount of ₹${config.minPurchaseAmount} is required for cashback at this shop`,
    });
  }

  let requesterType = 'member';
  let customerClid = 0;
  let memberRegno = 0;
  let referralMemberRegno = 0;
  let uname = '';
  let custName = '';
  let mobile = '';
  let email = '';

  if (req.user?.userType === 'customer' && Number(req.user?.clid) > 0) {
    const clRow = await db.queryOne(
      DB,
      `SELECT clid, loginid, username, fname, lname, phone, emailid, member_regno, referred_member_regno
       FROM dbo.tbl_customerlogin WHERE clid = @clid LIMIT 1`,
      { clid: Number(req.user.clid) }
    );
    if (!clRow) return res.status(401).json({ status: 'false', message: 'Customer account not found' });
    requesterType = 'customer';
    customerClid = Number(clRow.clid);
    memberRegno = Number(clRow.member_regno || 0);
    referralMemberRegno = Number(clRow.referred_member_regno || 0);
    uname = clRow.loginid || clRow.username || clRow.phone || `C${customerClid}`;
    custName = [clRow.fname, clRow.lname].filter(Boolean).join(' ').trim() || uname;
    mobile = clRow.phone || '';
    email = clRow.emailid || '';
  } else {
    const memberId = req.user?.userType === 'member'
      ? String(req.user.plid || req.user.loginid || '')
      : String(req.body?.customerId || req.body?.customerUsername || req.user?.loginid || req.user?.userName || '').trim();
    if (!memberId) return res.status(401).json({ status: 'false', message: 'Please sign in as a Customer or Member to submit a cashback bill.' });

    const cust = await db.queryOne(
      'affiliate',
      `SELECT regno, loginid, username, fname, lname, mobile, emailid
       FROM dbo.member_master
       WHERE regno::text = @q OR lower(loginid) = lower(@q) OR lower(username) = lower(@q) OR mobile = @q
       LIMIT 1`,
      { q: memberId }
    );
    if (cust) {
      requesterType = 'member';
      memberRegno = Number(cust.regno);
      uname = cust.loginid || cust.username || memberId;
      custName = [cust.fname, cust.lname].filter(Boolean).join(' ').trim() || uname;
      mobile = cust.mobile || '';
      email = cust.emailid || '';
    } else {
      const clRow = await db.queryOne(
        DB,
        `SELECT clid, loginid, username, fname, lname, phone, emailid, member_regno, referred_member_regno
         FROM dbo.tbl_customerlogin
         WHERE lower(loginid) = lower(@q) OR lower(username) = lower(@q) OR phone = @q OR lower(emailid) = lower(@q)
         LIMIT 1`,
        { q: memberId }
      );
      if (!clRow) return res.status(404).json({ status: 'false', message: 'Customer or Member account not found' });
      requesterType = 'customer';
      customerClid = Number(clRow.clid);
      memberRegno = Number(clRow.member_regno || 0);
      referralMemberRegno = Number(clRow.referred_member_regno || 0);
      uname = clRow.loginid || clRow.username || clRow.phone || memberId;
      custName = [clRow.fname, clRow.lname].filter(Boolean).join(' ').trim() || uname;
      mobile = clRow.phone || '';
      email = clRow.emailid || '';
    }
  }

  const cpPoints = config.billAmountFlag === 0
    ? round2(requestedCashbackAmount)
    : config.cashbackType === 'P'
      ? round2((Math.max(0, billAmount) * config.cashbackValue) / 100)
      : round2(config.cashbackValue);
  if (config.billAmountFlag === 0 && (!Number.isFinite(requestedCashbackAmount) || requestedCashbackAmount <= 0)) {
    return res.status(400).json({ status: 'false', message: 'Cashback amount is required for this shop' });
  }
  const split = calculateClusterOfferSplit(cpPoints);
  const orderNo = providedOrderNo || `${Date.now().toString().slice(-7)}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const created = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_qr_cashback_requests
       (pmid, shop_code, customer_regno, customer_clid, requester_type, referral_member_regno,
        customer_username, customer_name, customer_mobile, customer_email,
        order_no, bill_amount, cp_points,
        self_gross, admin_charge, tds_amount, self_net,
        direct_pool, direct_net, generation_pool, purchase_pool, repurchase_pool, admin_pool,
        receipt_url, note, status)
     VALUES (@pmid, @shopCode, @regno, @clid, @reqType, @refRegno,
             @uname, @name, @mobile, @email,
             @orderNo, @bill, @cp,
             @selfGross, @adm, @tds, @selfNet,
             @dirPool, @dirNet, @genPool, 0, 0, @admPool,
             @rcpt, @note, 'Pending')
     RETURNING *`,
    {
      pmid: Number(shop.pmid),
      shopCode: shop.loginid || shopCode,
      regno: memberRegno,
      clid: customerClid,
      reqType: requesterType,
      refRegno: referralMemberRegno,
      uname,
      name: custName,
      mobile,
      email,
      orderNo,
      bill: Math.max(0, billAmount),
      cp: Math.max(0, cpPoints),
      selfGross: split.selfGross,
      adm: split.adminCharge,
      tds: split.tdsAmount,
      selfNet: split.selfNet,
      dirPool: split.directGross,
      dirNet: split.directNet,
      genPool: split.generationPool,
      admPool: split.baseAdminPool,
      rcpt: receiptUrl,
      note,
    }
  );

  try {
    const partnerNotifs = require('../lib/partnerNotifications');
    await partnerNotifs.ensureNotificationSchema();
    await partnerNotifs.notifyPartner(
      { exec: (sql, p) => db.exec(DB, sql, p) },
      {
        pmid: Number(shop.pmid),
        type: 'qr_cashback_request',
        title: '🧾 New Cashback Bill Request',
        message: `${custName} submitted a ₹${Math.max(0, billAmount).toFixed(2)} bill (${Math.max(0, cpPoints).toFixed(2)} CP) for approval.`,
        link: '/cashback/qr-requests',
        ref: `sqr:${created.id}`,
      }
    );
  } catch { /* best effort */ }

  res.json({
    status: 'true',
    message: `Cashback request submitted! Waiting for ${shop.companyname || 'Partner'} approval.`,
    request: created,
    split,
  });
}));

router.ensureCashbackSchema = ensureCashbackSchema;
module.exports = router;
