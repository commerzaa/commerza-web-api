'use strict';
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');

const router = express.Router();
const customerGuard = [auth, requireType('customer', 'member')];
const memberGuard = [auth, requireType('member')];
const memberRegno = (req) => Number(req.user?.plid);
const customerClid = (req) => Number(req.user?.clid);
const clean = (v) => String(v ?? '').trim();

function verifyReferralCode(code) {
  const match = /^CMZ-M-(\d+)-([A-Za-z0-9_-]+)$/.exec(clean(code));
  if (!match || match[2].length !== 22) return null;
  const regno = Number(match[1]);
  const signature = crypto.createHmac('sha256', config.jwt.secret)
    .update(`member-referral:${regno}`).digest('base64url').slice(0, 22);
  return crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature)) ? regno : null;
}

function documentType(fileName, encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) return null;
  const ext = clean(fileName).toLowerCase().split('.').pop();
  if (ext === 'pdf' && bytes.subarray(0, 5).toString() === '%PDF-') return { mime: 'application/pdf', bytes };
  if (ext === 'jpg' || ext === 'jpeg') {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', bytes };
  }
  if (ext === 'png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { mime: 'image/png', bytes };
  return null;
}
function indiaToday() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

router.get('/api/storefront/referrals/:code/bill-form', asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = verifyReferralCode(req.params.code);
  if (!regno) return res.status(404).json({ status: 'false', message: 'Invalid member QR code.' });
  const [member, settings] = await Promise.all([
    db.queryOne('affiliate', `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
      TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(mname, ''), NULLIF(lname, ''))) AS full_name, mobile, emailid
      FROM dbo.member_master WHERE regno = @regno AND COALESCE(status, true) = true LIMIT 1`, { regno }),
    db.queryOne('shopping', 'SELECT commission_type, commission_percent, commission_amount FROM dbo.commerza_member_referral_settings WHERE member_regno = @regno', { regno }),
  ]);
  if (!member) return res.status(404).json({ status: 'false', message: 'Member is not active.' });
  res.json({ status: 'true', member: {
    id: Number(member.regno), loginId: member.loginid, name: member.full_name || member.username,
    mobile: member.mobile || '', email: member.emailid || '',
    commissionType: settings?.commission_type || 'percent',
    commissionPercent: Number(settings?.commission_percent ?? 5),
    commissionAmount: Number(settings?.commission_amount ?? 0),
  } });
}));

router.post('/api/storefront/member-bill-requests', customerGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const clid = customerClid(req);
  const regno = verifyReferralCode(req.body?.referralCode);
  if (!Number.isInteger(clid) || clid <= 0) return res.status(401).json({ status: 'false', message: 'Customer sign-in required.' });
  if (!regno) return res.status(400).json({ status: 'false', message: 'Scan a valid member QR code first.' });
  const billDate = clean(req.body?.billDate);
  const amount = Number(req.body?.billAmount);
  const parsedBillDate = /^\d{4}-\d{2}-\d{2}$/.test(billDate) ? new Date(`${billDate}T00:00:00Z`) : null;
  if (!parsedBillDate || Number.isNaN(parsedBillDate.getTime()) || parsedBillDate.toISOString().slice(0, 10) !== billDate || billDate > indiaToday()) {
    return res.status(400).json({ status: 'false', message: 'Enter a valid bill date that is today or earlier.' });
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) return res.status(400).json({ status: 'false', message: 'Bill amount must be greater than zero and within the allowed limit.' });
  const fileName = clean(req.body?.fileName).replace(/[\\/\0]/g, '').slice(0, 255);
  const doc = documentType(fileName, clean(req.body?.fileData));
  if (!doc) return res.status(400).json({ status: 'false', message: 'Attach a valid PDF, JPG or PNG bill no larger than 8 MB.' });
  const active = await db.queryOne('affiliate', 'SELECT regno FROM dbo.member_master WHERE regno = @regno AND COALESCE(status, true) = true LIMIT 1', { regno });
  if (!active) return res.status(404).json({ status: 'false', message: 'Member is not active.' });
  const settings = await db.queryOne('shopping', 'SELECT commission_type, commission_percent, commission_amount FROM dbo.commerza_member_referral_settings WHERE member_regno = @regno', { regno });
  const commissionType = settings?.commission_type === 'fixed' ? 'fixed' : 'percent';
  const percent = commissionType === 'percent' ? Number(settings?.commission_percent ?? 5) : 0;
  const commissionAmount = commissionType === 'fixed' ? Number(settings?.commission_amount ?? 0) : 0;
  const cashback = Number((commissionType === 'fixed' ? commissionAmount : amount * percent / 100).toFixed(2));
  const row = await db.queryOne('shopping',
    `INSERT INTO dbo.commerza_member_bill_requests
      (clid, member_regno, bill_date, bill_amount, commission_type, commission_percent, commission_amount, cashback_amount, document_name, document_mime, document_data)
     VALUES (@clid, @regno, @billDate::date, @amount, @commissionType, @percent, @commissionAmount, @cashback, @fileName, @mime, @bytes)
     RETURNING id, status, cashback_amount, commission_type, commission_percent, commission_amount`,
    { clid, regno, billDate, amount, commissionType, percent, commissionAmount, cashback, fileName: fileName || `bill.${doc.mime === 'application/pdf' ? 'pdf' : doc.mime === 'image/png' ? 'png' : 'jpg'}`, mime: doc.mime, bytes: doc.bytes });
  res.status(201).json({ status: 'true', message: 'Bill request submitted for member review.', request: row });
}));

router.post('/api/storefront/member-bill-requests/list', customerGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query('shopping',
    `SELECT r.id, r.member_regno, r.bill_date, r.bill_amount, r.commission_percent, r.cashback_amount, r.status, r.decision_note, r.created_at
       FROM dbo.commerza_member_bill_requests r
      WHERE r.clid = @clid ORDER BY r.created_at DESC`, { clid: customerClid(req) });
  res.json({ status: 'true', requests: rows });
}));

router.get('/api/customer/member-bill-requests/:id/document', customerGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const row = await db.queryOne('shopping', 'SELECT document_name, document_mime, document_data FROM dbo.commerza_member_bill_requests WHERE id = @id AND clid = @clid', { id: Number(req.params.id), clid: customerClid(req) });
  if (!row) return res.sendStatus(404);
  res.type(row.document_mime).set('Content-Disposition', `inline; filename="${String(row.document_name).replace(/["\r\n]/g, '')}"`).send(row.document_data);
}));

router.get('/api/member/referral-settings', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = memberRegno(req);
  await db.exec('shopping', 'INSERT INTO dbo.commerza_member_referral_settings (member_regno) VALUES (@regno) ON CONFLICT (member_regno) DO NOTHING', { regno });
  const row = await db.queryOne('shopping', 'SELECT commission_type, commission_percent, commission_amount, updated_at FROM dbo.commerza_member_referral_settings WHERE member_regno = @regno', { regno });
  res.json({ status: 'true', commissionType: row.commission_type, commissionPercent: Number(row.commission_percent), commissionAmount: Number(row.commission_amount), updatedAt: row.updated_at });
}));

router.post('/api/member/referral-settings/read', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = memberRegno(req);
  await db.exec('shopping', 'INSERT INTO dbo.commerza_member_referral_settings (member_regno) VALUES (@regno) ON CONFLICT (member_regno) DO NOTHING', { regno });
  const row = await db.queryOne('shopping', 'SELECT commission_type, commission_percent, commission_amount, updated_at FROM dbo.commerza_member_referral_settings WHERE member_regno = @regno', { regno });
  res.json({ status: 'true', commissionType: row.commission_type, commissionPercent: Number(row.commission_percent), commissionAmount: Number(row.commission_amount), updatedAt: row.updated_at });
}));

router.post('/api/member/referral-settings', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const commissionType = clean(req.body?.commissionType).toLowerCase();
  const percent = Number(req.body?.commissionPercent);
  const amount = Number(req.body?.commissionAmount);
  if (!['percent', 'fixed'].includes(commissionType)) return res.status(400).json({ status: 'false', message: 'Choose percentage or fixed amount.' });
  if (commissionType === 'percent' && (!Number.isFinite(percent) || percent < 0 || percent > 50)) return res.status(400).json({ status: 'false', message: 'Commission percentage must be between 0% and 50%.' });
  if (commissionType === 'fixed' && (!Number.isFinite(amount) || amount < 0 || amount > 10000000)) return res.status(400).json({ status: 'false', message: 'Fixed cashback must be between ₹0 and ₹10,000,000.' });
  const row = await db.queryOne('shopping',
    `INSERT INTO dbo.commerza_member_referral_settings (member_regno, commission_type, commission_percent, commission_amount, updated_at)
     VALUES (@regno, @type, @percent, @amount, NOW()) ON CONFLICT (member_regno) DO UPDATE SET
       commission_type = EXCLUDED.commission_type, commission_percent = EXCLUDED.commission_percent,
       commission_amount = EXCLUDED.commission_amount, updated_at = NOW()
     RETURNING commission_type, commission_percent, commission_amount`,
    { regno: memberRegno(req), type: commissionType, percent: commissionType === 'percent' ? percent : 0, amount: commissionType === 'fixed' ? amount : 0 });
  res.json({ status: 'true', commissionType: row.commission_type, commissionPercent: Number(row.commission_percent), commissionAmount: Number(row.commission_amount), message: 'Commission setting saved.' });
}));

router.get('/api/member/referral-bill-requests', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query('shopping',
    `SELECT r.id, r.clid, r.bill_date, r.bill_amount, r.commission_type, r.commission_percent, r.commission_amount, r.cashback_amount, r.status,
            r.decision_note, r.created_at, c.fname, c.lname, c.phone, c.emailid
       FROM dbo.commerza_member_bill_requests r JOIN dbo.tbl_customerlogin c ON c.clid = r.clid
      WHERE r.member_regno = @regno ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC`, { regno: memberRegno(req) });
  res.json({ status: 'true', requests: rows });
}));

router.post('/api/member/referral-bill-requests/list', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const rows = await db.query('shopping',
    `SELECT r.id, r.clid, r.bill_date, r.bill_amount, r.commission_type, r.commission_percent, r.commission_amount, r.cashback_amount, r.status,
            r.decision_note, r.created_at, c.fname, c.lname, c.phone, c.emailid
       FROM dbo.commerza_member_bill_requests r JOIN dbo.tbl_customerlogin c ON c.clid = r.clid
      WHERE r.member_regno = @regno ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC`, { regno: memberRegno(req) });
  res.json({ status: 'true', requests: rows });
}));

router.get('/api/member/referral-bill-requests/:id/document', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const row = await db.queryOne('shopping', 'SELECT document_name, document_mime, document_data FROM dbo.commerza_member_bill_requests WHERE id = @id AND member_regno = @regno', { id: Number(req.params.id), regno: memberRegno(req) });
  if (!row) return res.sendStatus(404);
  res.type(row.document_mime).set('Content-Disposition', `inline; filename="${String(row.document_name).replace(/["\r\n]/g, '')}"`).send(row.document_data);
}));

router.post('/api/member/referral-bill-requests/:id/decision', ...memberGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const id = Number(req.params.id);
  const action = clean(req.body?.action).toLowerCase();
  const note = clean(req.body?.note).slice(0, 500);
  if (!Number.isInteger(id) || id <= 0 || !['approve', 'reject'].includes(action)) return res.status(400).json({ status: 'false', message: 'Choose approve or reject for a valid request.' });
  const result = await db.tx('shopping', async (t) => {
    const row = await t.queryOne('SELECT id, clid, cashback_amount, status FROM dbo.commerza_member_bill_requests WHERE id = @id AND member_regno = @regno FOR UPDATE', { id, regno: memberRegno(req) });
    if (!row) return { error: 'Bill request not found.' };
    if (row.status !== 'pending') return { error: `This request is already ${row.status}.` };
    const status = action === 'approve' ? 'approved' : 'rejected';
    if (action === 'approve') {
      const customer = await t.queryOne('SELECT clid, loginid FROM dbo.tbl_customerlogin WHERE clid = @clid FOR UPDATE', { clid: row.clid });
      if (!customer) return { error: 'Customer account not found.' };
      await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `referral-wallet:${row.clid}` });
      let wallet = await t.queryOne('SELECT availablebalance FROM dbo.tbl_customerwallet WHERE clid = @clid ORDER BY tcwid LIMIT 1 FOR UPDATE', { clid: row.clid });
      const oldBalance = Number(wallet?.availablebalance || 0);
      const newBalance = Number((oldBalance + Number(row.cashback_amount)).toFixed(2));
      if (wallet) {
        await t.exec('UPDATE dbo.tbl_customerwallet SET availablebalance = @balance, updateddate = NOW() WHERE clid = @clid', { clid: row.clid, balance: newBalance });
      } else {
        await t.exec(`INSERT INTO dbo.tbl_customerwallet (clid, loginid, addmoney, transfertobank, totalbalance, availablebalance, updateddate, active)
          VALUES (@clid, @loginid, 0, 0, @balance, @balance, NOW(), 1)`, { clid: row.clid, loginid: customer.loginid, balance: newBalance });
      }
      await t.exec(`INSERT INTO dbo.tbl_customerwallet_statements
        (clid, processdate, crdrtype, cramt, dramt, old_balance, balance, remarks, traceno, status)
        VALUES (@clid, NOW(), 'CR', @amount, 0, @oldBalance, @newBalance, @remarks, @trace, 1)`,
      { clid: row.clid, amount: row.cashback_amount, oldBalance, newBalance, remarks: `Member bill cashback request ${id}`.slice(0, 500), trace: `MBILL-${id}` });
    }
    await t.exec('UPDATE dbo.commerza_member_bill_requests SET status = @status, decision_note = @note, decided_at = NOW(), wallet_credited_at = CASE WHEN @approved THEN NOW() ELSE NULL END WHERE id = @id',
      { id, status, note, approved: action === 'approve' });
    return { status, cashbackAmount: action === 'approve' ? Number(row.cashback_amount) : 0 };
  });
  if (result.error) return res.status(409).json({ status: 'false', message: result.error });
  res.json({ status: 'true', message: result.status === 'approved' ? 'Request approved and cashback credited to customer wallet.' : 'Request rejected.', ...result });
}));

module.exports = router;
