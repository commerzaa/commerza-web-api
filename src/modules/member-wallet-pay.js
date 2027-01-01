'use strict';
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const db = require('../db');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const config = require('../config');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();
const customerGuard = [auth, requireType('customer', 'member')];
const memberGuard = [auth, requireType('member')];
const customerClid = (req) => Number(req.user?.clid);
const memberRegno = (req) => Number(req.user?.plid);
const clean = (v) => String(v ?? '').trim();

function verifyReferralCode(code) {
  const match = /^CMZ-M-(\d+)-([A-Za-z0-9_-]+)$/.exec(clean(code));
  if (!match || match[2].length !== 22) return null;
  const regno = Number(match[1]);
  const signature = crypto.createHmac('sha256', config.jwt.secret)
    .update(`member-referral:${regno}`).digest('base64url').slice(0, 22);
  return crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature)) ? regno : null;
}

/**
 * Extracts a member/partner lookup key from any Member or Partner QR payload:
 * - Partner/Unified QR JSON: {"app":"commerzaa","type":"shop_cashback","pmid":21,"shopCode":"CG100122"}
 * - Pipe format: "CG100122|Shop Name"
 * - Prefix format: "shop:CG100122" or "member:CG100122"
 * - Signed referral code: "CMZ-M-<regno>-<hmac>"
 * - URL: ".../api/member-qr/details/<id>" or ".../member/signup/<id>"
 * - Plain loginId / shopCode / regno
 */
function parseMemberQrKey(raw) {
  const trimmed = clean(raw);
  if (!trimmed) return null;

  const signedRegno = verifyReferralCode(trimmed);
  if (signedRegno) return { regno: signedRegno, preferMember: true };

  if (trimmed.startsWith('{')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (decoded && typeof decoded === 'object') {
        const shopCode = clean(decoded.shopCode || decoded.loginId || decoded.memberId);
        const pmid = Number(decoded.pmid || 0);
        const isShop = decoded.type === 'shop_cashback' || pmid > 0;
        if (shopCode) return { id: shopCode, pmid: pmid > 0 ? pmid : null, preferPartner: isShop };
        if (pmid > 0) return { pmid, preferPartner: true };
      }
    } catch {
      // fall through
    }
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('member:')) {
    const val = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    if (!val) return null;
    return /^\d+$/.test(val) ? { regno: Number(val), preferMember: true } : { id: val, preferMember: true };
  }
  if (lower.startsWith('shop:')) {
    const val = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    if (!val) return null;
    return /^\d+$/.test(val) ? { regno: Number(val), pmid: Number(val), preferPartner: true } : { id: val, preferPartner: true };
  }

  if (trimmed.includes('|')) {
    const first = clean(trimmed.split('|')[0]);
    if (first) {
      return /^\d+$/.test(first) ? { regno: Number(first), pmid: Number(first), preferPartner: true } : { id: first, preferPartner: true };
    }
  }

  const uri = (() => {
    try {
      return new URL(trimmed);
    } catch {
      return null;
    }
  })();
  if (uri) {
    const segs = uri.pathname.split('/').filter(Boolean);
    const qrDetailsIdx = segs.findIndex((s) => s.toLowerCase() === 'details');
    if (qrDetailsIdx >= 0 && segs[qrDetailsIdx + 1]) {
      const val = decodeURIComponent(segs[qrDetailsIdx + 1]).trim();
      return /^\d+$/.test(val) ? { regno: Number(val), preferMember: true } : { id: val, preferMember: true };
    }
    const signupIdx = segs.findIndex((s) => s.toLowerCase() === 'signup');
    if (signupIdx >= 0 && segs[signupIdx + 1]) {
      const val = decodeURIComponent(segs[signupIdx + 1]).trim();
      return /^\d+$/.test(val) ? { regno: Number(val), preferMember: true } : { id: val, preferMember: true };
    }
  }

  if (/^\d+$/.test(trimmed)) return { regno: Number(trimmed), pmid: Number(trimmed) };
  if (/^[A-Za-z0-9_.@-]{3,100}$/.test(trimmed)) return { id: trimmed };
  return null;
}

async function resolveActiveMemberOrPartner(rawCode) {
  const key = parseMemberQrKey(rawCode);
  if (!key) return null;

  let member = null;
  if (key.regno) {
    member = await db.queryOne(
      'affiliate',
      `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
              TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(mname, ''), NULLIF(lname, ''))) AS full_name,
              mobile, emailid
       FROM dbo.member_master
       WHERE regno = @regno AND COALESCE(status, true) = true
       LIMIT 1`,
      { regno: key.regno }
    );
  }
  if (!member && key.id) {
    member = await db.queryOne(
      'affiliate',
      `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
              TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(mname, ''), NULLIF(lname, ''))) AS full_name,
              mobile, emailid
       FROM dbo.member_master
       WHERE (lower(loginid) = lower(@id) OR lower(COALESCE(username, '')) = lower(@id))
         AND COALESCE(status, true) = true
       LIMIT 1`,
      { id: key.id }
    );
  }

  // Also check Partner (portal_login / portal_master in db_shopping)
  let partner = null;
  if (key.pmid) {
    partner = await db.queryOne(
      'shopping',
      `SELECT m.pmid, l.loginid, m.companyname, m.mobileno, m.comemailid
       FROM portal_master m
       LEFT JOIN portal_login l ON l.pmid = m.pmid
       WHERE m.pmid = @pmid
       ORDER BY l.plid ASC LIMIT 1`,
      { pmid: key.pmid }
    );
  }
  if (!partner && (key.id || member?.loginid)) {
    const lookupId = key.id || member.loginid;
    partner = await db.queryOne(
      'shopping',
      `SELECT m.pmid, l.loginid, m.companyname, m.mobileno, m.comemailid
       FROM portal_login l
       JOIN portal_master m ON m.pmid = l.pmid
       WHERE lower(l.loginid) = lower(@id)
       LIMIT 1`,
      { id: lookupId }
    );
  }

  // If partner found first (e.g. via pmid), try matching member by partner's loginid or mobile
  if (!member && partner) {
    member = await db.queryOne(
      'affiliate',
      `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
              TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(mname, ''), NULLIF(lname, ''))) AS full_name,
              mobile, emailid
       FROM dbo.member_master
       WHERE (lower(loginid) = lower(@loginid) OR lower(COALESCE(username, '')) = lower(@loginid)
              OR (NULLIF(@mobile, '') IS NOT NULL AND mobile = @mobile))
         AND COALESCE(status, true) = true
       LIMIT 1`,
      { loginid: partner.loginid || '', mobile: partner.mobileno || '' }
    );
  }

  if (!member && !partner) return null;

  // Explicit Member QR (CMZ-M-..., member:..., /api/member-qr/details/...) always
  // credits the Member's Income Wallet even if that person also owns a Partner shop.
  if (key.preferMember && member) {
    return {
      targetType: 'member',
      id: Number(member.regno),
      pmid: null,
      loginId: member.loginid || '',
      username: member.username || '',
      name: member.full_name || member.username || member.loginid || `Member #${member.regno}`,
      mobile: member.mobile || '',
      email: member.emailid || '',
    };
  }

  // A QR with a partner ID (shop_cashback, shop:..., pmid) is a merchant payment.
  if (partner) {
    return {
      targetType: 'partner',
      id: Number(partner.pmid),
      pmid: Number(partner.pmid),
      loginId: partner.loginid || `SHOP${partner.pmid}`,
      username: partner.loginid || '',
      name: partner.companyname || partner.loginid || `Partner #${partner.pmid}`,
      mobile: partner.mobileno || '',
      email: partner.comemailid || '',
    };
  }

  if (member) {
    return {
      targetType: 'member',
      id: Number(member.regno),
      pmid: null,
      loginId: member.loginid || partner?.loginid || '',
      username: member.username || '',
      name: member.full_name || member.username || member.loginid || `Member #${member.regno}`,
      mobile: member.mobile || '',
      email: member.emailid || '',
    };
  }

  return {
    targetType: 'partner',
    id: Number(partner.pmid),
    pmid: Number(partner.pmid),
    loginId: partner.loginid || `SHOP${partner.pmid}`,
    username: partner.loginid || '',
    name: partner.companyname || partner.loginid || `Partner #${partner.pmid}`,
    mobile: partner.mobileno || '',
    email: partner.comemailid || '',
  };
}

async function getCustomerWalletBalance(clid) {
  const val = await db.scalar(
    'shopping',
    'SELECT COALESCE(SUM(availablebalance), 0)::numeric(18,2) FROM dbo.tbl_customerwallet WHERE clid = @clid',
    { clid }
  );
  return Number(val || 0);
}

async function getPayerWallet(req, clid) {
  let regno = req.user?.userType === 'member' ? Number(req.user.plid || 0) : 0;
  if (!regno) regno = Number(await db.scalar('shopping',
    'SELECT COALESCE(member_regno, 0) FROM dbo.tbl_customerlogin WHERE clid = @clid LIMIT 1', { clid }) || 0);
  if (regno > 0) {
    const balance = Number(await db.scalar('affiliate',
      'SELECT COALESCE(availablecommissionwallet, 0) FROM dbo.member_performance WHERE regno = @regno LIMIT 1', { regno }) || 0);
    return { type: 'member_income', regno, balance };
  }
  return { type: 'customer', regno: 0, balance: await getCustomerWalletBalance(clid) };
}

async function insertMemberWalletStatement(t, { regno, amount, oldBalance, newBalance, trace, remark, direction }) {
  await t.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
  const next = await t.queryOne('SELECT COALESCE(MAX(processid), 0) + 1 AS pid FROM dbo.money_statements');
  await t.exec(
    `INSERT INTO dbo.money_statements
       (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, status, traceno, old_bal, balance, transactiontype, referencenumber)
     VALUES (@pid, @regno, NOW(), @direction, @credit, @debit, @remark, 'Commission', true, @trace, @old, @bal, 2, @trace)`,
    { pid: Number(next?.pid || 1), regno, direction: direction === 'DR' ? 'Dr' : 'Cr',
      credit: direction === 'DR' ? 0 : amount, debit: direction === 'DR' ? amount : 0,
      remark: String(remark || '').slice(0, 500), trace, old: oldBalance, bal: newBalance }
  );
}

/**
 * Unified QR endpoint for Member Login so Member & Partner logins render
 * the exact same QR payload for the same ID.
 */
router.get('/api/member/unified-qr', ...memberGuard, asyncHandler(async (req, res) => {
  const regno = memberRegno(req);
  const member = await db.queryOne(
    'affiliate',
    `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
            TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(mname, ''), NULLIF(lname, ''))) AS full_name,
            mobile
     FROM dbo.member_master WHERE regno = @regno LIMIT 1`,
    { regno }
  );
  const shopCode = clean(member?.loginid || member?.username || req.user?.userName || `MEM${regno}`);
  const partner = await db.queryOne(
    'shopping',
    `SELECT m.pmid, m.companyname, l.loginid
     FROM portal_login l
     JOIN portal_master m ON m.pmid = l.pmid
     WHERE lower(l.loginid) = lower(@code)
     LIMIT 1`,
    { code: shopCode }
  );
  const pmid = partner ? Number(partner.pmid) : 0;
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
    pmid,
    name: partner?.companyname || member?.full_name || shopCode,
    qrPayload,
    qrDataUrl,
  });
}));

router.post('/api/storefront/member-pay/lookup', ...customerGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const clid = customerClid(req);
  if (!Number.isInteger(clid) || clid <= 0) {
    return res.status(401).json({ status: 'false', message: 'Customer sign-in required.' });
  }
  const code = clean(req.body?.code || req.body?.qrCode);
  if (!code) {
    return res.status(400).json({ status: 'false', message: 'Scan a valid member or partner QR code.' });
  }

  const [member, payerWallet] = await Promise.all([
    resolveActiveMemberOrPartner(code),
    getPayerWallet(req, clid),
  ]);

  if (!member) {
    return res.status(404).json({
      status: 'false',
      message: 'No active member or partner found for this QR code.',
    });
  }

  res.json({
    status: 'true',
    member,
    walletBalance: payerWallet.balance,
    walletType: payerWallet.type,
    walletLabel: payerWallet.type === 'member_income' ? 'Income Wallet' : 'Customer Wallet',
  });
}));

router.post('/api/storefront/member-pay/transfer', ...customerGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const clid = customerClid(req);
  if (!Number.isInteger(clid) || clid <= 0) {
    return res.status(401).json({ status: 'false', message: 'Customer sign-in required.' });
  }

  const qrCode = clean(req.body?.qrCode || req.body?.code || req.body?.memberId);
  const rawAmount = Number(req.body?.amount);
  const note = clean(req.body?.note).slice(0, 200);

  if (!qrCode) {
    return res.status(400).json({ status: 'false', message: 'Member/Partner QR code is required.' });
  }
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 10000000) {
    return res.status(400).json({
      status: 'false',
      message: 'Enter a valid payment amount greater than zero.',
    });
  }
  const amount = Number(rawAmount.toFixed(2));
  const payerWallet = await getPayerWallet(req, clid);

  const target = await resolveActiveMemberOrPartner(qrCode);
  if (!target) {
    return res.status(404).json({
      status: 'false',
      message: 'Scanned member/partner account was not found or is inactive.',
    });
  }

  const trace = `MPAY-${Date.now()}-${clid}-${target.id}`;
  const debitRemark = note
    ? `QR Pay to ${target.name} (${target.loginId || target.id}): ${note}`.slice(0, 500)
    : `QR Pay to ${target.name} (${target.loginId || target.id})`.slice(0, 500);

  // Debit the same wallet returned by lookup. Members and linked customers use
  // their Income Wallet; standalone customers retain the Customer Wallet path.
  const debitResult = payerWallet.type === 'member_income'
    ? await db.tx('affiliate', async (t) => {
      await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `member-income-pay:${payerWallet.regno}` });
      const row = await t.queryOne('SELECT COALESCE(availablecommissionwallet, 0) AS balance FROM dbo.member_performance WHERE regno = @regno FOR UPDATE', { regno: payerWallet.regno });
      const oldBalance = Number(row?.balance || 0);
      if (oldBalance < amount) return { statusCode: 400, code: 'INSUFFICIENT_BALANCE', error: `Insufficient Income Wallet balance. Available: ₹${oldBalance.toFixed(2)}, Required: ₹${amount.toFixed(2)}.`, availableBalance: oldBalance };
      const newBalance = Number((oldBalance - amount).toFixed(2));
      await t.exec('UPDATE dbo.member_performance SET availablecommissionwallet = @bal WHERE regno = @regno', { regno: payerWallet.regno, bal: newBalance });
      await insertMemberWalletStatement(t, { regno: payerWallet.regno, amount, oldBalance, newBalance, trace, remark: debitRemark, direction: 'DR' });
      const customer = await db.queryOne('shopping', 'SELECT loginid, fname, lname FROM dbo.tbl_customerlogin WHERE clid = @clid LIMIT 1', { clid });
      return { ok: true, customerLoginId: customer?.loginid || String(clid), customerName: [customer?.fname, customer?.lname].filter(Boolean).join(' ').trim() || customer?.loginid || `Member #${payerWallet.regno}`, oldBalance, newBalance };
    })
    : await db.tx('shopping', async (t) => {
      const customer = await t.queryOne('SELECT clid, loginid, fname, lname FROM dbo.tbl_customerlogin WHERE clid = @clid FOR UPDATE', { clid });
      if (!customer) return { statusCode: 404, error: 'Customer account not found.' };
      await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `customer-wallet-pay:${clid}` });
      const walletRows = await t.query('SELECT tcwid, availablebalance FROM dbo.tbl_customerwallet WHERE clid = @clid ORDER BY tcwid FOR UPDATE', { clid });
      const oldBalance = Number(walletRows.reduce((sum, row) => sum + Number(row.availablebalance || 0), 0).toFixed(2));
      if (oldBalance < amount) return { statusCode: 400, code: 'INSUFFICIENT_BALANCE', error: `Insufficient Customer Wallet balance. Available: ₹${oldBalance.toFixed(2)}, Required: ₹${amount.toFixed(2)}.`, availableBalance: oldBalance };
      let remaining = amount;
      for (const wallet of walletRows) {
        if (remaining <= 0) break;
        const rowBal = Number(wallet.availablebalance || 0);
        const deduct = Math.min(rowBal, remaining);
        await t.exec('UPDATE dbo.tbl_customerwallet SET availablebalance = @bal, updateddate = NOW() WHERE tcwid = @tcwid', { tcwid: wallet.tcwid, bal: Number((rowBal - deduct).toFixed(2)) });
        remaining = Number((remaining - deduct).toFixed(2));
      }
      const newBalance = Number((oldBalance - amount).toFixed(2));
      await t.exec(`INSERT INTO dbo.tbl_customerwallet_statements
        (clid, processdate, crdrtype, cramt, dramt, old_balance, balance, remarks, traceno, status)
        VALUES (@clid, NOW(), 'DR', 0, @amount, @oldBalance, @newBalance, @remarks, @trace, 1)`,
        { clid, amount, oldBalance, newBalance, remarks: debitRemark, trace });
      return { ok: true, customerLoginId: customer.loginid || String(clid), customerName: [customer.fname, customer.lname].filter(Boolean).join(' ').trim() || customer.loginid || `Customer #${clid}`, oldBalance, newBalance };
    });
  if (!debitResult.ok) {
    return res.status(debitResult.statusCode || 400).json({
      status: 'false',
      code: debitResult.code || 'TRANSFER_FAILED',
      message: debitResult.error,
      ...(debitResult.availableBalance !== undefined
        ? { availableBalance: debitResult.availableBalance }
        : {}),
    });
  }

  // 2. Credit scanned member's E-Wallet (or partner wallet if partner-only)
  const creditRemark = note
    ? `Customer QR Pay from ${debitResult.customerName} (${trace}): ${note}`.slice(0, 500)
    : `Customer QR Pay from ${debitResult.customerName} (${trace})`.slice(0, 500);

  try {
    let targetBalance = 0;
    if (target.targetType === 'member') {
      targetBalance = await db.tx('affiliate', async (t) => {
        let row = await t.queryOne(
          `UPDATE member_performance
           SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @amt
           WHERE regno = @regno
           RETURNING availablecommissionwallet`,
          { regno: target.id, amt: amount }
        );
        if (!row) {
          row = await t.queryOne(
            `INSERT INTO member_performance (regno, availablecommissionwallet)
             VALUES (@regno, @amt)
             RETURNING availablecommissionwallet`,
            { regno: target.id, amt: amount }
          );
        }
        const nextMemberBal = Number(row.availablecommissionwallet || 0);
        await insertMemberWalletStatement(t, { regno: target.id, amount, oldBalance: Number((nextMemberBal - amount).toFixed(2)),
          newBalance: nextMemberBal, trace, remark: creditRemark, direction: 'CR' });
        return nextMemberBal;
      });
    } else {
      await db.exec(
        'shopping',
        `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, description, ref_id)
         VALUES (@pmid, 'income', 'credit', 'qr_pay', @amt, @desc, @refId)`,
        { pmid: target.id, amt: amount, desc: creditRemark, refId: trace }
      );
      targetBalance = Number(await db.scalar('shopping',
        `SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount ELSE -amount END), 0)::numeric(18,2)
           FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid
             AND COALESCE(wallet_type, 'income') = 'income'`, { pmid: target.id }) || 0);
    }

    try {
      const fcmPush = require('../lib/fcmPush');
      fcmPush.notifyCustomerClid(
        clid,
        '💸 QR Payment Sent',
        `₹${amount.toFixed(2)} paid to ${target.name} (${trace}).`,
        { type: 'qr_pay', direction: 'debit', transactionId: trace }
      ).catch(() => {});

      if (target.targetType === 'member') {
        fcmPush.notifyMemberByRegno(
          target.id,
          '💰 QR Payment Received!',
          `₹${amount.toFixed(2)} received from ${debitResult.customerName} in your Income Wallet.`,
          { type: 'qr_pay', direction: 'credit', transactionId: trace }
        ).catch(() => {});
      } else {
        const partnerNotifs = require('../lib/partnerNotifications');
        await partnerNotifs.ensureNotificationSchema();
        await partnerNotifs.notifyPartner(
          { exec: (sql, p) => db.exec('shopping', sql, p) },
          {
            pmid: target.id,
            type: 'qr_pay',
            title: '💰 QR Payment Received',
            message: `₹${amount.toFixed(2)} paid by ${debitResult.customerName} (${trace}).`,
            link: '/wallet?walletType=income',
            ref: `qrpay:${trace}`,
          }
        );
      }
    } catch { /* best effort */ }

    return res.json({
      status: 'true',
      message: `₹${amount.toFixed(2)} paid to ${target.name}.`,
      transactionId: trace,
      amount,
      customerWalletBalance: payerWallet.type === 'customer' ? debitResult.newBalance : undefined,
      memberWalletBalance: targetBalance,
      partnerIncomeWalletBalance: target.targetType === 'partner' ? targetBalance : undefined,
      incomeWalletBalance: payerWallet.type === 'member_income' ? debitResult.newBalance : undefined,
      walletType: payerWallet.type,
      member: target,
    });
  } catch (creditErr) {
    // Compensate the exact payer wallet so no funds are lost if credit fails.
    try {
      if (payerWallet.type === 'member_income') {
        await db.tx('affiliate', async (t) => {
          await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `member-income-pay:${payerWallet.regno}` });
          const row = await t.queryOne('SELECT COALESCE(availablecommissionwallet, 0) AS balance FROM dbo.member_performance WHERE regno = @regno FOR UPDATE', { regno: payerWallet.regno });
          const oldBalance = Number(row?.balance || 0);
          const restored = Number((oldBalance + amount).toFixed(2));
          await t.exec('UPDATE dbo.member_performance SET availablecommissionwallet = @bal WHERE regno = @regno', { regno: payerWallet.regno, bal: restored });
          await insertMemberWalletStatement(t, { regno: payerWallet.regno, amount, oldBalance, newBalance: restored,
            trace: `${trace}-REV`, remark: `Reversal for failed QR Pay ${trace}`, direction: 'CR' });
        });
      } else {
      await db.tx('shopping', async (t) => {
        await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', {
          key: `customer-wallet-pay:${clid}`,
        });
        const wallet = await t.queryOne(
          'SELECT tcwid, availablebalance FROM dbo.tbl_customerwallet WHERE clid = @clid ORDER BY tcwid LIMIT 1 FOR UPDATE',
          { clid }
        );
        const curBal = Number(wallet?.availablebalance || 0);
        const restored = Number((curBal + amount).toFixed(2));
        if (wallet) {
          await t.exec(
            'UPDATE dbo.tbl_customerwallet SET availablebalance = @bal, updateddate = NOW() WHERE tcwid = @tcwid',
            { tcwid: wallet.tcwid, bal: restored }
          );
        }
        await t.exec(
          `INSERT INTO dbo.tbl_customerwallet_statements
            (clid, processdate, crdrtype, cramt, dramt, old_balance, balance, remarks, traceno, status)
           VALUES (@clid, NOW(), 'CR', @amount, 0, @oldBalance, @newBalance, @remarks, @trace, 1)`,
          {
            clid,
            amount,
            oldBalance: curBal,
            newBalance: restored,
            remarks: `Reversal for failed QR Pay ${trace}`.slice(0, 500),
            trace: `${trace}-REV`,
          }
        );
      });
      }
    } catch (revErr) {
      console.error('[member-pay] compensation failed:', revErr.message);
    }
    throw creditErr;
  }
}));

router.get('/api/storefront/member-pay/history', ...customerGuard, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const clid = customerClid(req);
  if (!Number.isInteger(clid) || clid <= 0) {
    return res.status(401).json({ status: 'false', message: 'Customer sign-in required.' });
  }
  const payerWallet = await getPayerWallet(req, clid);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));

  if (payerWallet.type === 'member_income' && payerWallet.regno > 0) {
    const rows = await db.query(
      'affiliate',
      `SELECT processid AS id, processdate AS date, crdrtype AS direction,
              COALESCE(cr_amount, 0)::numeric(18,2) AS credit,
              COALESCE(dr_amount, 0)::numeric(18,2) AS debit,
              old_bal AS "oldBalance", balance, remarks, traceno AS "transactionId"
       FROM dbo.money_statements
       WHERE regno = @regno AND traceno LIKE 'MPAY-%'
       ORDER BY processid DESC
       LIMIT @limit`,
      { regno: payerWallet.regno, limit }
    );
    try {
      const fcmPush = require('../lib/fcmPush');
      fcmPush.notifyCustomerClid(
        clid,
        '💸 QR Payment Sent',
        `₹${amount.toFixed(2)} paid to ${target.name} (${trace}).`,
        { type: 'qr_pay', direction: 'debit', transactionId: trace }
      ).catch(() => {});

      if (target.targetType === 'member') {
        fcmPush.notifyMemberByRegno(
          target.id,
          '💰 QR Payment Received!',
          `₹${amount.toFixed(2)} received from ${debitResult.customerName} in your Income Wallet.`,
          { type: 'qr_pay', direction: 'credit', transactionId: trace }
        ).catch(() => {});
      } else {
        const partnerNotifs = require('../lib/partnerNotifications');
        await partnerNotifs.ensureNotificationSchema();
        await partnerNotifs.notifyPartner(
          { exec: (sql, p) => db.exec('shopping', sql, p) },
          {
            pmid: target.id,
            type: 'qr_pay',
            title: '💰 QR Payment Received',
            message: `₹${amount.toFixed(2)} paid by ${debitResult.customerName} (${trace}).`,
            link: '/wallet?walletType=income',
            ref: `qrpay:${trace}`,
          }
        );
      }
    } catch { /* best effort */ }

    return res.json({ status: 'true', walletType: payerWallet.type, balance: payerWallet.balance, history: rows });
  }

  const rows = await db.query(
    'shopping',
    `SELECT tcwsid AS id, processdate AS date, crdrtype AS direction,
            COALESCE(cramt, 0)::numeric(18,2) AS credit,
            COALESCE(dramt, 0)::numeric(18,2) AS debit,
            old_balance AS "oldBalance", balance, remarks, traceno AS "transactionId"
     FROM dbo.tbl_customerwallet_statements
     WHERE clid = @clid AND traceno LIKE 'MPAY-%'
     ORDER BY tcwsid DESC
     LIMIT @limit`,
    { clid, limit }
  );
  return res.json({ status: 'true', walletType: payerWallet.type, balance: payerWallet.balance, history: rows });
}));

module.exports = router;
