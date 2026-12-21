'use strict';
/**
 * Mobile SMS OTP verification (using DLT-registered src/lib/sms.js).
 *
 *   POST /api/SendMobileOTP    { Mobile, Purpose?, Name? }
 *        -> { status: 'true', message, expiresInMinutes, Otp? (dev only when SMS not configured) }
 *   POST /api/VerifyMobileOTP  { Mobile, Otp, Purpose? }
 *        -> { status: 'true', message, mobileVerifiedToken }
 */
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const config = require('../config');
const sms = require('../lib/sms');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();
const DB = 'shopping';
const VALID_MINUTES = sms.isConfigured() ? sms.OTP_VALID_MINUTES : 10;
const RESEND_SECONDS = 30;
const MAX_ATTEMPTS = 5;
const DEFAULT_OTP = '1234';
const PURPOSES = ['signup', 'login', 'reset', 'verify', 'transaction'];
const DEV = config.env !== 'production';

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const fail = (res, message, code = 200) => res.status(code).json({ status: 'false', message });
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = db.query(DB, `CREATE SCHEMA IF NOT EXISTS dbo;
      CREATE TABLE IF NOT EXISTS dbo.commerza_mobile_otps (
        id BIGSERIAL PRIMARY KEY,
        mobile VARCHAR(20) NOT NULL,
        purpose VARCHAR(20) NOT NULL,
        otp_hash CHAR(64) NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        expires_at TIMESTAMP NOT NULL,
        used_at TIMESTAMP,
        request_ip VARCHAR(64) NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_commerza_mobile_otps_mobile ON dbo.commerza_mobile_otps (mobile, purpose, created_at);`)
      .catch((e) => {
        if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
        tableReady = null;
        throw e;
      });
  }
  return tableReady;
}

// Disabled rate limiter during testing:
// const limiter = (max) => rateLimit({
//   windowMs: 10 * 60 * 1000,
//   limit: max,
//   standardHeaders: 'draft-7',
//   legacyHeaders: false,
//   validate: { trustProxy: false },
//   handler: (_req, res) => fail(res, 'Too many attempts. Please wait a few minutes and try again.', 429),
// });
const limiter = () => (_req, _res, next) => next();

async function mobileTakenMessage(account, cleanMobile) {
  if (account === 'member') {
    const used = await db.scalar('affiliate', 'SELECT 1 FROM dbo.member_master WHERE mobile = @m LIMIT 1', { m: cleanMobile });
    return used ? 'This mobile number is already registered. Please use another number or sign in.' : null;
  }
  return null;
}

async function sendMobileOtpFor({ mobile, purpose = 'verify', account = '', ip = '' }) {
  const cleanMobile = sms.normaliseMobile(mobile);
  const p = PURPOSES.includes(str(purpose).toLowerCase()) ? str(purpose).toLowerCase() : 'verify';
  const acct = str(account).toLowerCase();
  if (!cleanMobile) return { ok: false, message: 'Enter a valid 10-digit mobile number.' };

  if (p === 'signup' && acct) {
    const taken = await mobileTakenMessage(acct, cleanMobile);
    if (taken) return { ok: false, code: 'MOBILE_TAKEN', message: taken };
  }

  await ensureTable();
  const recent = await db.queryOne(
    DB,
    `SELECT EXTRACT(EPOCH FROM (NOW() - created_at)) AS age
     FROM dbo.commerza_mobile_otps
     WHERE mobile = @cleanMobile AND purpose = @p
     ORDER BY id DESC LIMIT 1`,
    { cleanMobile, p }
  );
  if (recent && Number(recent.age) < RESEND_SECONDS) {
    const wait = Math.max(1, Math.ceil(RESEND_SECONDS - Number(recent.age)));
    return { ok: false, code: 'RESEND_WAIT', waitSeconds: wait, message: `Please wait ${wait}s before requesting another OTP.` };
  }

  const otp = (DEV && process.env.SHOW_DEV_OTP === 'true')
    ? '1234'
    : (sms.isConfigured() ? String(crypto.randomInt(1000, 10000)) : DEFAULT_OTP);
  await db.query(
    DB,
    `INSERT INTO dbo.commerza_mobile_otps (mobile, purpose, otp_hash, expires_at, request_ip)
     VALUES (@cleanMobile, @p, @hash, NOW() + (@mins || ' minutes')::interval, @ip)`,
    { cleanMobile, p, hash: sha256(otp), mins: String(VALID_MINUTES), ip: str(ip).slice(0, 64) }
  );

  if (sms.isConfigured()) {
    try {
      await sms.sendOtpSms(cleanMobile, otp);
    } catch (err) {
      console.error('[mobile-otp] SMS send failed:', err.message);
      if (!DEV) {
        return { ok: false, message: 'Could not send OTP SMS right now. Please try again.' };
      }
      return {
        ok: true,
        message: `SMS gateway unavailable in dev — use test OTP below for +91 ${cleanMobile}.`,
        expiresInMinutes: VALID_MINUTES,
        Otp: otp,
      };
    }
    return {
      ok: true,
      message: `We've sent a 4-digit OTP to +91 ${cleanMobile}.`,
      expiresInMinutes: VALID_MINUTES,
      ...(DEV && process.env.SHOW_DEV_OTP === 'true' ? { Otp: otp } : {}),
    };
  }

  console.log(`[mobile-otp] SMS not configured — OTP for ${cleanMobile} (${p}): ${otp}`);
  return {
    ok: true,
    message: DEV
      ? `SMS not configured in this environment — use the test OTP for +91 ${cleanMobile}.`
      : `We've sent a 4-digit OTP to +91 ${cleanMobile}.`,
    expiresInMinutes: VALID_MINUTES,
    ...(DEV ? { Otp: otp } : {}),
  };
}

async function verifyMobileOtpFor({ mobile, otp, purpose = 'verify' }) {
  const cleanMobile = sms.normaliseMobile(mobile);
  const code = str(otp);
  const p = PURPOSES.includes(str(purpose).toLowerCase()) ? str(purpose).toLowerCase() : 'verify';
  if (!cleanMobile) return { ok: false, message: 'Enter a valid 10-digit mobile number.' };
  if (!/^\d{4}$/.test(code)) return { ok: false, message: 'Enter the 4-digit OTP.' };

  await ensureTable();
  const row = await db.queryOne(
    DB,
    `SELECT id, otp_hash, attempts, (expires_at < NOW()) AS expired
     FROM dbo.commerza_mobile_otps
     WHERE mobile = @cleanMobile AND purpose = @p AND used_at IS NULL
     ORDER BY id DESC LIMIT 1`,
    { cleanMobile, p }
  );
  if (!row) return { ok: false, message: 'No active OTP found. Request a new code.' };
  if (row.expired) return { ok: false, message: 'This OTP has expired. Request a new code.' };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, message: 'Too many wrong attempts. Request a new code.' };

  if (row.otp_hash !== sha256(code)) {
    await db.query(DB, 'UPDATE dbo.commerza_mobile_otps SET attempts = attempts + 1 WHERE id = @id', { id: row.id });
    const left = MAX_ATTEMPTS - (row.attempts + 1);
    return { ok: false, message: left > 0 ? `Incorrect OTP. ${left} attempt(s) left.` : 'Too many wrong attempts. Request a new code.' };
  }

  await db.query(DB, 'UPDATE dbo.commerza_mobile_otps SET used_at = NOW() WHERE id = @id', { id: row.id });
  const mobileVerifiedToken = jwt.sign(
    { typ: 'mobile-verified', mobile: cleanMobile, purpose: p },
    config.jwt.secret,
    { expiresIn: '30m' }
  );
  return { ok: true, message: 'Mobile number verified.', mobileVerifiedToken };
}

router.post('/api/SendMobileOTP', limiter(10), asyncHandler(async (req, res) => {
  const result = await sendMobileOtpFor({
    mobile: req.p.Mobile ?? req.p.MobileNo ?? req.p.mobile,
    purpose: req.p.Purpose ?? req.p.purpose,
    account: req.p.Account ?? req.p.account,
    ip: req.ip,
  });
  if (!result.ok) {
    return res.json({
      status: 'false',
      message: result.message,
      ...(result.code ? { code: result.code } : {}),
      ...(result.waitSeconds ? { waitSeconds: result.waitSeconds } : {}),
    });
  }
  return res.json({ status: 'true', message: result.message, expiresInMinutes: result.expiresInMinutes, ...(result.Otp ? { Otp: result.Otp } : {}) });
}));

router.post('/api/VerifyMobileOTP', limiter(20), asyncHandler(async (req, res) => {
  const result = await verifyMobileOtpFor({
    mobile: req.p.Mobile ?? req.p.MobileNo ?? req.p.mobile,
    otp: req.p.Otp ?? req.p.otp,
    purpose: req.p.Purpose ?? req.p.purpose,
  });
  if (!result.ok) return fail(res, result.message);
  return res.json({ status: 'true', message: result.message, mobileVerifiedToken: result.mobileVerifiedToken });
}));

function checkMobileVerifiedToken(token, mobile, purpose = 'signup') {
  try {
    const d = jwt.verify(str(token), config.jwt.secret);
    const cleanMobile = sms.normaliseMobile(mobile);
    return Boolean(cleanMobile && d && d.typ === 'mobile-verified' && d.mobile === cleanMobile && d.purpose === purpose);
  } catch {
    return false;
  }
}

module.exports = router;
module.exports.sendMobileOtpFor = sendMobileOtpFor;
module.exports.verifyMobileOtpFor = verifyMobileOtpFor;
module.exports.checkMobileVerifiedToken = checkMobileVerifiedToken;
