'use strict';
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();
const customerGuard = [auth, requireType('customer', 'member')];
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

/**
 * Extracts a member lookup key ({ regno } or { loginOrUsername }) from any
 * member-generated QR payload (CMZ-M-..., /api/member-qr/details/..., /member/signup/...,
 * member:..., or raw loginId/regno).
 */
function parseMemberQrKey(raw) {
  const trimmed = clean(raw);
  if (!trimmed) return null;

  const signedRegno = verifyReferralCode(trimmed);
  if (signedRegno) return { regno: signedRegno };

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('member:')) {
    const val = trimmed.slice('member:'.length).trim();
    if (!val) return null;
    return /^\d+$/.test(val) ? { regno: Number(val) } : { id: val };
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
      return /^\d+$/.test(val) ? { regno: Number(val) } : { id: val };
    }
    const signupIdx = segs.findIndex((s) => s.toLowerCase() === 'signup');
    if (signupIdx >= 0 && segs[signupIdx + 1]) {
      const val = decodeURIComponent(segs[signupIdx + 1]).trim();
      return /^\d+$/.test(val) ? { regno: Number(val) } : { id: val };
    }
  }

  if (/^\d+$/.test(trimmed)) return { regno: Number(trimmed) };
  if (/^[A-Za-z0-9_.-]{3,64}$/.test(trimmed)) return { id: trimmed };
  return null;
}

async function resolveActiveMember(rawCode) {
  const key = parseMemberQrKey(rawCode);
  if (!key) return null;

  const member = key.regno
    ? await db.queryOne(
        'affiliate',
        `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
                TRIM(CONCAT_WS(' ', NULLIF(fname, ''), NULLIF(mname, ''), NULLIF(lname, ''))) AS full_name,
                mobile, emailid
         FROM dbo.member_master
         WHERE regno = @regno AND COALESCE(status, true) = true
         LIMIT 1`,
        { regno: key.regno }
      )
    : await db.queryOne(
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

  if (!member) return null;
  return {
    id: Number(member.regno),
    loginId: member.loginid || '',
    username: member.username || '',
    name: member.full_name || member.username || member.loginid || `Member #${member.regno}`,
    mobile: member.mobile || '',
    email: member.emailid || '',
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

router.post('/api/storefront/member-pay/lookup', ...customerGuard, asyncHandler(async (req, res) => {
  const clid = customerClid(req);
  if (!Number.isInteger(clid) || clid <= 0) {
    return res.status(401).json({ status: 'false', message: 'Customer sign-in required.' });
  }
  const code = clean(req.body?.code || req.body?.qrCode);
  if (!code) {
    return res.status(400).json({ status: 'false', message: 'Scan a valid member QR code.' });
  }

  const [member, walletBalance] = await Promise.all([
    resolveActiveMember(code),
    getCustomerWalletBalance(clid),
  ]);

  if (!member) {
    return res.status(404).json({
      status: 'false',
      message: 'No active member found for this QR code.',
    });
  }

  res.json({
    status: 'true',
    member,
    walletBalance,
  });
}));

router.post('/api/storefront/member-pay/transfer', ...customerGuard, asyncHandler(async (req, res) => {
  const clid = customerClid(req);
  if (!Number.isInteger(clid) || clid <= 0) {
    return res.status(401).json({ status: 'false', message: 'Customer sign-in required.' });
  }

  const qrCode = clean(req.body?.qrCode || req.body?.code || req.body?.memberId);
  const rawAmount = Number(req.body?.amount);
  const note = clean(req.body?.note).slice(0, 200);

  if (!qrCode) {
    return res.status(400).json({ status: 'false', message: 'Member QR code is required.' });
  }
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 10000000) {
    return res.status(400).json({
      status: 'false',
      message: 'Enter a valid payment amount greater than zero.',
    });
  }
  const amount = Number(rawAmount.toFixed(2));

  const member = await resolveActiveMember(qrCode);
  if (!member) {
    return res.status(404).json({
      status: 'false',
      message: 'Scanned member account was not found or is inactive.',
    });
  }

  const trace = `MPAY-${Date.now()}-${clid}-${member.id}`;
  const debitRemark = note
    ? `QR Pay to ${member.name} (${member.loginId || member.id}): ${note}`.slice(0, 500)
    : `QR Pay to ${member.name} (${member.loginId || member.id})`.slice(0, 500);

  // 1. Atomically verify and debit customer wallet in shopping DB
  const debitResult = await db.tx('shopping', async (t) => {
    const customer = await t.queryOne(
      'SELECT clid, loginid, fname, lname FROM dbo.tbl_customerlogin WHERE clid = @clid FOR UPDATE',
      { clid }
    );
    if (!customer) {
      return { statusCode: 404, error: 'Customer account not found.' };
    }

    await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', {
      key: `customer-wallet-pay:${clid}`,
    });

    const walletRows = await t.query(
      'SELECT tcwid, availablebalance FROM dbo.tbl_customerwallet WHERE clid = @clid ORDER BY tcwid FOR UPDATE',
      { clid }
    );
    const oldBalance = Number(
      walletRows.reduce((sum, r) => sum + Number(r.availablebalance || 0), 0).toFixed(2)
    );

    if (oldBalance < amount) {
      return {
        statusCode: 400,
        code: 'INSUFFICIENT_BALANCE',
        error: `Insufficient wallet balance. Available: ₹${oldBalance.toFixed(2)}, Required: ₹${amount.toFixed(2)}.`,
        availableBalance: oldBalance,
      };
    }

    let remaining = amount;
    for (const row of walletRows) {
      if (remaining <= 0) break;
      const rowBal = Number(row.availablebalance || 0);
      if (rowBal <= 0) continue;
      const deduct = Math.min(rowBal, remaining);
      const nextRowBal = Number((rowBal - deduct).toFixed(2));
      await t.exec(
        'UPDATE dbo.tbl_customerwallet SET availablebalance = @bal, updateddate = NOW() WHERE tcwid = @tcwid',
        { tcwid: row.tcwid, bal: nextRowBal }
      );
      remaining = Number((remaining - deduct).toFixed(2));
    }

    const newBalance = Number((oldBalance - amount).toFixed(2));
    await t.exec(
      `INSERT INTO dbo.tbl_customerwallet_statements
        (clid, processdate, crdrtype, cramt, dramt, old_balance, balance, remarks, traceno, status)
       VALUES (@clid, NOW(), 'DR', 0, @amount, @oldBalance, @newBalance, @remarks, @trace, 1)`,
      {
        clid,
        amount,
        oldBalance,
        newBalance,
        remarks: debitRemark,
        trace,
      }
    );

    return {
      ok: true,
      customerLoginId: customer.loginid || String(clid),
      customerName: [customer.fname, customer.lname].filter(Boolean).join(' ').trim() || customer.loginid || `Customer #${clid}`,
      oldBalance,
      newBalance,
    };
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

  // 2. Credit scanned member's E-Wallet in affiliate DB (compensate customer on failure)
  const creditRemark = note
    ? `Customer QR Pay from ${debitResult.customerName} (${trace}): ${note}`.slice(0, 500)
    : `Customer QR Pay from ${debitResult.customerName} (${trace})`.slice(0, 500);

  try {
    const memberBalance = await db.tx('affiliate', async (t) => {
      let row = await t.queryOne(
        `UPDATE member_performance
         SET available_fund = COALESCE(available_fund, 0) + @amt
         WHERE regno = @regno
         RETURNING available_fund`,
        { regno: member.id, amt: amount }
      );
      if (!row) {
        row = await t.queryOne(
          `INSERT INTO member_performance (regno, available_fund)
           VALUES (@regno, @amt)
           RETURNING available_fund`,
          { regno: member.id, amt: amount }
        );
      }
      const nextMemberBal = Number(row.available_fund || 0);
      await t.exec(
        `INSERT INTO tbl_fund_history
          (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance, p_type)
         VALUES (@regno, 'Cr', @amt, @regno, NOW(), @remark, 1, 1, 1, 1, @bal, 'CUSTOMER QR PAY')`,
        { regno: member.id, amt: amount, remark: creditRemark, bal: nextMemberBal }
      );
      return nextMemberBal;
    });

    return res.json({
      status: 'true',
      message: `₹${amount.toFixed(2)} paid to ${member.name}.`,
      transactionId: trace,
      amount,
      customerWalletBalance: debitResult.newBalance,
      memberWalletBalance: memberBalance,
      member,
    });
  } catch (creditErr) {
    // Compensate customer wallet so no funds are lost if affiliate credit fails
    try {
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
    } catch (revErr) {
      console.error('[member-pay] compensation failed:', revErr.message);
    }
    throw creditErr;
  }
}));

module.exports = router;
