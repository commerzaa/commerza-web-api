'use strict';
/**
 * Email OTP verification for every Commerzaa website (storefront, partners portal, admin back office, panels).
 * Codes are emailed from the Gmail account in .env (GMAIL_USER, see src/lib/mailer.js).
 *
 *   POST /api/SendEmailOTP    { Email, Purpose?, Name?, Account? }   Purpose: signup | login | reset | verify | transaction (default verify)
 *        Account (with Purpose signup): 'member' | 'customer' -> refuses at once, without sending a code, when that
 *        email is already registered, so the user doesn't type a code only to be told the email is taken.
 *        -> { status: 'true', message, expiresInMinutes }
 *   POST /api/VerifyEmailOTP  { Email, Otp, Purpose? }
 *        -> { status: 'true', message, emailVerifiedToken }   a 30-minute JWT proving the email was verified
 *
 * Another endpoint can require a verified email with:
 *   const { checkEmailVerifiedToken } = require('./email-otp');
 *   checkEmailVerifiedToken(req.p.EmailVerifiedToken, email, 'signup')  // -> true / false
 *
 * Only a SHA-256 hash of each code is stored (dbo.commerza_email_otps in db_shopping, created on first use).
 * A code lasts 10 minutes, works once and allows 5 wrong tries. When Gmail is not configured and NODE_ENV is
 * not production, the code is logged and returned in the response (`Otp`) so the flow can be tested.
 */
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const config = require('../config');
const mailer = require('../lib/mailer');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();
const DB = 'shopping';
const VALID_MINUTES = 10;
const RESEND_SECONDS = 30;
const MAX_ATTEMPTS = 5;
const PURPOSES = ['signup', 'login', 'reset', 'verify', 'transaction'];
const DEV = config.env !== 'production';

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const fail = (res, message, code = 200) => res.status(code).json({ status: 'false', message });
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const isEmail = (v) => v.length <= 254 && /^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/i.test(v);

/** Error message when `email` can't be used for a new `account`, else null. Same rules as the registration itself. */
async function emailTakenMessage(account, email) {
  if (account === 'member') {
    // usp_membermaster: at most tbl_memberofuser_allowed(mouaid 2).counting members per email
    const allowed = Number(await db.scalar('affiliate', 'select coalesce(counting, 0) from tbl_memberofuser_allowed where mouaid = 2 limit 1')) || 0;
    const used = Number(await db.scalar('affiliate', 'select count(1) from member_master where emailid = @email', { email })) || 0;
    return used >= allowed ? 'This email ID is already registered. Please use another email or sign in.' : null;
  }
  if (account === 'customer') {
    const did = parseInt(config.app.DID, 10) || 1;
    const used = await db.scalar(DB, 'select 1 from dbo.tbl_customerlogin where lower(emailid) = @email and did = @did limit 1', { email, did });
    return used ? 'This email address is already registered. Please sign in.' : null;
  }
  if (account === 'delivery') {
    const used = await db.scalar(DB, 'select 1 from dbo.commerza_partner_staff where lower(email) = @email limit 1', { email });
    return used ? 'This email address is already registered as a delivery partner. Please sign in.' : null;
  }
  return null;
}

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = db.query(DB, `CREATE SCHEMA IF NOT EXISTS dbo;
      CREATE TABLE IF NOT EXISTS dbo.commerza_email_otps (
        id BIGSERIAL PRIMARY KEY,
        email VARCHAR(254) NOT NULL,
        purpose VARCHAR(20) NOT NULL,
        otp_hash CHAR(64) NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        expires_at TIMESTAMP NOT NULL,
        used_at TIMESTAMP,
        request_ip VARCHAR(64) NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_commerza_email_otps_email ON dbo.commerza_email_otps (email, purpose, created_at);`)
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
//   handler: (req, res) => fail(res, 'Too many attempts. Please wait a few minutes and try again.', 429),
// });
const limiter = () => (_req, _res, next) => next();

function readInput(req) {
  const email = str(req.p.Email || req.p.EmailId).toLowerCase();
  const purpose = str(req.p.Purpose).toLowerCase() || 'verify';
  if (!isEmail(email)) return { error: 'Please enter a valid email address.' };
  if (!PURPOSES.includes(purpose)) return { error: `Purpose must be one of: ${PURPOSES.join(', ')}.` };
  return { email, purpose };
}

/**
 * Issues and emails a 6-digit OTP for `email` and `purpose` (used by /api/SendEmailOTP and delivery password reset).
 * Returns `{ ok, statusCode, message, expiresInMinutes, emailed, Otp? }`.
 */
async function sendEmailOtpFor(rawEmail, rawPurpose, { name = '', ip = '' } = {}) {
  const email = str(rawEmail).toLowerCase();
  const purpose = str(rawPurpose).toLowerCase() || 'verify';
  if (!isEmail(email)) return { ok: false, statusCode: 200, message: 'Please enter a valid email address.' };
  if (!PURPOSES.includes(purpose)) return { ok: false, statusCode: 200, message: `Purpose must be one of: ${PURPOSES.join(', ')}.` };
  await ensureTable();

  const recent = await db.scalar(DB, `select 1 from dbo.commerza_email_otps where email = @email and purpose = @purpose
      and created_at > NOW() - make_interval(secs => @secs) limit 1`, { email, purpose, secs: RESEND_SECONDS });
  if (recent) return { ok: false, statusCode: 200, message: `Please wait ${RESEND_SECONDS} seconds before requesting another code.` };

  const otp = (DEV && process.env.SHOW_DEV_OTP === 'true') ? '1234' : String(crypto.randomInt(100000, 1000000));
  await db.tx(DB, async (t) => {
    await t.exec('update dbo.commerza_email_otps set used_at = NOW() where email = @email and purpose = @purpose and used_at is null',
      { email, purpose });
    await t.exec(`insert into dbo.commerza_email_otps (email, purpose, otp_hash, expires_at, request_ip)
      values (@email, @purpose, @hash, NOW() + make_interval(mins => @mins), @ip)`,
    { email, purpose, hash: sha256(otp), mins: VALID_MINUTES, ip: String(ip || '').slice(0, 64) });
  });

  const out = {
    ok: true,
    statusCode: 200,
    message: `We've emailed a 6-digit code to ${email}. It is valid for ${VALID_MINUTES} minutes.`,
    expiresInMinutes: VALID_MINUTES,
    emailed: false,
  };
  if (mailer.isConfigured()) {
    try {
      await mailer.sendOtpEmail({ to: email, otp, name: str(name), purpose, validMinutes: VALID_MINUTES });
      out.emailed = true;
      if (DEV && process.env.SHOW_DEV_OTP === 'true') {
        out.Otp = otp;
      }
    } catch (e) {
      console.error('[email-otp] send failed:', e.message);
      if (DEV && process.env.SHOW_DEV_OTP === 'true') {
        out.Otp = otp;
        out.message = `Email could not be sent. Use dev OTP: ${otp}`;
      } else {
        return { ok: false, statusCode: 502, message: 'We could not send the email right now. Please try again in a minute.' };
      }
    }
  } else if (DEV) {
    console.log(`[email-otp] Gmail not configured. OTP for ${email} (${purpose}): ${otp}`);
    out.Otp = otp;
  } else {
    return { ok: false, statusCode: 503, message: 'Email service is not configured.' };
  }
  return out;
}

/**
 * Verifies a 6-digit OTP for `email` and `purpose`, marks it used, and returns an `emailVerifiedToken` JWT.
 */
async function verifyEmailOtpFor(rawEmail, rawOtp, rawPurpose = 'verify') {
  const email = str(rawEmail).toLowerCase();
  const purpose = str(rawPurpose).toLowerCase() || 'verify';
  const otp = str(rawOtp);
  if (!isEmail(email)) return { ok: false, message: 'Please enter a valid email address.' };
  if (!PURPOSES.includes(purpose)) return { ok: false, message: `Purpose must be one of: ${PURPOSES.join(', ')}.` };
  const devOtp1234 = DEV && process.env.SHOW_DEV_OTP === 'true' && otp === '1234';
  if (!devOtp1234 && !/^\d{6}$/.test(otp)) return { ok: false, message: 'Please enter the 6-digit code.' };
  await ensureTable();

  const row = await db.queryOne(DB, `select id, otp_hash, attempts from dbo.commerza_email_otps
      where email = @email and purpose = @purpose and used_at is null and expires_at > NOW()
      order by id desc limit 1`, { email, purpose });
  if (!row) return { ok: false, message: 'This code has expired. Please request a new one.' };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, message: 'Too many wrong codes. Please request a new one.' };

  const ok = crypto.timingSafeEqual(Buffer.from(row.otp_hash), Buffer.from(sha256(otp)));
  if (!ok) {
    await db.exec(DB, 'update dbo.commerza_email_otps set attempts = attempts + 1 where id = @id', { id: row.id });
    const left = MAX_ATTEMPTS - row.attempts - 1;
    return { ok: false, message: left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong codes. Please request a new one.' };
  }
  await db.exec(DB, 'update dbo.commerza_email_otps set used_at = NOW() where id = @id', { id: row.id });

  const emailVerifiedToken = jwt.sign({ typ: 'email-verified', email, purpose }, config.jwt.secret, { expiresIn: '30m' });
  return { ok: true, message: 'Email verified.', emailVerifiedToken };
}

// public
router.post('/api/SendEmailOTP', limiter(10), asyncHandler(async (req, res) => {
  const { email, purpose, error } = readInput(req);
  if (error) return fail(res, error);
  const account = str(req.p.Account).toLowerCase();
  if (purpose === 'signup' && account) {
    const taken = await emailTakenMessage(account, email);
    if (taken) return res.json({ status: 'false', code: 'EMAIL_TAKEN', message: taken });
  }
  const result = await sendEmailOtpFor(email, purpose, { name: str(req.p.Name), ip: req.ip });
  if (!result.ok) return fail(res, result.message, result.statusCode);
  const body = {
    status: 'true',
    message: result.message,
    expiresInMinutes: result.expiresInMinutes,
    emailed: result.emailed,
  };
  if (result.Otp) body.Otp = result.Otp;
  return res.json(body);
}));

// public
router.post('/api/VerifyEmailOTP', limiter(30), asyncHandler(async (req, res) => {
  const { email, purpose, error } = readInput(req);
  if (error) return fail(res, error);
  const result = await verifyEmailOtpFor(email, str(req.p.Otp), purpose);
  if (!result.ok) return fail(res, result.message);
  return res.json({ status: 'true', message: result.message, emailVerifiedToken: result.emailVerifiedToken });
}));

/** true when `token` came from VerifyEmailOTP for this email (and purpose, when given) and has not expired. */
function checkEmailVerifiedToken(token, email, purpose) {
  try {
    const p = jwt.verify(String(token || ''), config.jwt.secret);
    return p.typ === 'email-verified' && p.email === String(email || '').trim().toLowerCase() && (!purpose || p.purpose === purpose);
  } catch {
    return false;
  }
}

module.exports = router;
module.exports.checkEmailVerifiedToken = checkEmailVerifiedToken;
module.exports.sendEmailOtpFor = sendEmailOtpFor;
module.exports.verifyEmailOtpFor = verifyEmailOtpFor;
