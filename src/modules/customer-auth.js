'use strict';
/**
 * Shopping-site customer sign-up / sign-in by mobile OTP.
 *
 * Customers are stored in db_shopping.dbo.tbl_customerlogin (the legacy customer table) and OTPs in
 * dbo.tbl_customers_otp. The legacy stored procedures for this flow (usp_visitor_signup_customer_temp,
 * usp_portallogin_m_customer) do not run on the migrated PostgreSQL database, so the same tables are
 * written here directly.
 *
 *   POST /api/CustomerSendOTP  { MobileNo, Mode: 'signup' | 'login' }
 *   POST /api/CustomerSignUp   { FullName, MobileNo, EmailId?, Otp }
 *   POST /api/CustomerSignIn   { MobileNo, Otp }
 *
 * Each sign-in / sign-up adds a row to dbo.tbl_customerloginhistory (status = 1) and the token carries its clhid as
 * `lsid`. middleware/auth.js rejects the token once that row's status is 0, so logout works server-side:
 *   POST /api/CustomerLogout     {}   ends this token's session
 *   POST /api/CustomerLogoutAll  {}   ends every session of the customer (all devices)
 *
 * Tokens: sign-in / sign-up return a short-lived access `token` (JWT, config.jwt.customerExpiresIn, default 15m) and a
 * long-lived `refreshToken` (config.jwt.refreshExpiresDays, default 30, renewed on every refresh). Only a SHA-256 hash of
 * the refresh token is stored, in dbo.commerza_customer_refresh_tokens (one row per login session, keyed by clhid).
 *   POST /api/CustomerRefreshToken { RefreshToken }   public; returns a new { token, refreshToken, expiresIn }.
 *        The refresh token is rotated: the one sent is no longer valid afterwards. Fails with 401 once the session is
 *        logged out, the refresh token expired or was already used, or the account is inactive.
 *
 * Signed-in customer (Authorization: Bearer <token from sign-up / sign-in>). The customer is always taken
 * from the token, never from the request body. Addresses are stored in dbo.ims_customeraddress with
 * tousertype 'Customer' and touserid = clid, the same convention checkout (ChecoutController) reads.
 *   POST /api/CustomerProfile             {}
 *   POST /api/CustomerUpdateProfile       { FullName, EmailId? }
 *   POST /api/CustomerAddressList         {}
 *   POST /api/CustomerAddressMeta         {}   (public: delivery country + states from dbo.country / dbo.state)
 *   POST /api/CustomerSaveAddress         { AddressId?, Label, Name, MobileNo, House, Area, Landmark?, City, StateId (or State name), Pincode, IsDefault }
 *                                         (StreetAddress may replace House + Area; on invalid input `errors` maps field -> message)
 *   POST /api/CustomerDeleteAddress       { AddressId }
 *   POST /api/CustomerSetDefaultAddress   { AddressId }
 *
 * The OTP is sent by SMS with the DLT-registered "Verification" template (src/lib/sms.js, SMS_API_URL in .env) and is
 * then valid for 2 minutes, as the template text says. It is also emailed when an address is known. Without an SMS
 * gateway it is only emailed and stays valid 10 minutes. Outside production, a code that did not go out by SMS is
 * returned in the response (`Otp`) so it can be shown on screen.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const express = require('express');
const { geocodeLocation, validCoordPair } = require('../lib/deliveryPricing');
const { haversineKm } = require('../lib/deliveryDispatch');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const config = require('../config');
const { signToken, auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const GetIP = require('../lib/GetIP');
const mailer = require('../lib/mailer');
const sms = require('../lib/sms');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const orderInvoice = require('../lib/orderInvoice');
const DAL_RegistrationOrLogin = require('../lib/DAL_RegistrationOrLogin');
const UtilityClass = require('../lib/UtilityClass');
const { ensureShoppingCustomerForMember, markMemberAsCustomer } = require('../lib/member/shoppingAccount');
const { makeMemberShareCode } = require('../lib/sharePoints');

const router = express.Router();
// same call shape as the db.tx() helpers, bound to db_shopping
const shop = {
  query: (sql, p) => db.query('shopping', sql, p),
  queryOne: (sql, p) => db.queryOne('shopping', sql, p),
  scalar: (sql, p) => db.scalar('shopping', sql, p),
};

// SMS OTPs must expire when the DLT template says they do (2 minutes); email-only OTPs keep 10 minutes.
const OTP_VALID_MINUTES = sms.isConfigured() ? sms.OTP_VALID_MINUTES : 10;
const OTP_RESEND_SECONDS = 30;
const PROCESS = { signup: 'CUSTOMER_SIGNUP', login: 'CUSTOMER_LOGIN' };
const DID = parseInt(config.app.DID, 10) || 1;
const DEFAULT_CID = 96; // India: legacy default country id for customer registration
const SHOW_OTP_IN_RESPONSE = config.env !== 'production';
const DEFAULT_CUSTOMER_OTP = '1234';
const USE_DEFAULT_CUSTOMER_OTP = String(process.env.CUSTOMER_DEFAULT_OTP || 'true').toLowerCase() !== 'false';
// Without an SMS gateway the sign-up OTP can only be emailed, so sign-up then needs an email address.
// Default: disabled when default OTP 1234 is active. CUSTOMER_SIGNUP_EMAIL_REQUIRED=true|false overrides.
const EMAIL_REQUIRED_FOR_SIGNUP = !USE_DEFAULT_CUSTOMER_OTP && String(process.env.CUSTOMER_SIGNUP_EMAIL_REQUIRED || String(!sms.isConfigured())).toLowerCase() !== 'false';
// mobile -> email the sign-up OTP was sent to (OTP lifetime). Single-instance memory, like the partner activation OTPs.
const signupEmails = new Map();
function rememberSignupEmail(mobile, email) {
  const now = Date.now();
  for (const [k, v] of signupEmails) if (v.expires < now) signupEmails.delete(k);
  signupEmails.set(mobile, { email, expires: now + OTP_VALID_MINUTES * 60 * 1000 });
}
function signupEmailFor(mobile) {
  const v = signupEmails.get(mobile);
  return v && v.expires > Date.now() ? v.email : null;
}

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const fail = (res, message, code = 200) => res.status(code).json({ status: 'false', message });
const isMobile = (v) => /^\d{10}$/.test(v);
/* Profile rules. The website form (src/utils/profileValidation.ts) applies the same rules. */
const EMAIL_PROVIDERS = {
  gmail: ['gmail.com'],
  googlemail: ['googlemail.com'],
  yahoo: ['yahoo.com', 'yahoo.co.in', 'yahoo.in'],
  outlook: ['outlook.com', 'outlook.in'],
  hotmail: ['hotmail.com'],
  live: ['live.com', 'live.in'],
  rediffmail: ['rediffmail.com'],
  icloud: ['icloud.com'],
};

function validateFullName(v) {
  if (!v) return 'Please enter your name.';
  if (v.length < 2 || v.length > 100) return 'Name must be 2 to 100 characters.';
  if (!/^[A-Za-z][A-Za-z .'-]*$/.test(v)) return 'Name can only contain letters, spaces, dots, apostrophes and hyphens.';
  return undefined;
}

/** `email` is already trimmed and lower-cased. Empty is allowed (email is optional). */
function validateEmail(email) {
  if (!email) return undefined;
  if (email.length > 50) return 'Email address must be 50 characters or fewer.';
  const m = /^([a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*)@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))$/.exec(email);
  if (!m) return 'Please enter a valid email address, like name@example.com.';
  const domain = m[2];
  const known = EMAIL_PROVIDERS[domain.split('.')[0]];
  if (known && !known.includes(domain)) return `Please check the email domain. Did you mean ${m[1]}@${known[0]}?`;
  return undefined;
}

// Disabled rate limiter during testing:
// const limiter = (max) => rateLimit({
//   windowMs: 10 * 60 * 1000,
//   limit: max,
//   standardHeaders: 'draft-7',
//   legacyHeaders: false,
//   validate: { trustProxy: false }, // app sets trust proxy for legacy GetIP
//   handler: (req, res) => fail(res, 'Too many attempts. Please wait a few minutes and try again.', 429),
// });
const limiter = () => (_req, _res, next) => next();
const sendLimiter = limiter(10);
const verifyLimiter = limiter(20);

// Public signup helper. Only return the display name needed to confirm the
// intended sponsor; do not expose private member data on the storefront.
router.post('/api/CustomerSponsorLookup', verifyLimiter, asyncHandler(async (req, res) => {
  const sponsorId = str(req.p.SponsorId || req.p.ReferralCode);
  if (!/^[a-zA-Z0-9_-]{3,30}$/.test(sponsorId)) {
    return res.json({ valid: false, message: 'Enter a valid Sponsor ID.' });
  }

  const rows = await db.proc('affiliate', 'usp_scalerdata', { Mode: 3, Identity: sponsorId });
  const sponsor = rows && rows[0];
  if (!sponsor) return res.json({ valid: false, message: 'Sponsor ID not found.' });

  const firstName = str(sponsor.fname ?? sponsor.FNAME);
  const lastName = str(sponsor.lname ?? sponsor.LNAME);
  const name = `${firstName} ${lastName}`.trim() || sponsorId;
  return res.json({ valid: true, sponsorId, name });
}));

/** Random numeric code of `length` digits that does not start with 0 and is unused in `column`. */
async function uniqueNumber(t, column, length) {
  for (let i = 0; i < 20; i++) {
    const n = String(crypto.randomInt(10 ** (length - 1), 10 ** length));
    const taken = await t.scalar(`select 1 from dbo.tbl_customerlogin where ${column} = @n limit 1`, { n });
    if (!taken) return n;
  }
  throw new Error(`Could not generate a unique ${column}`);
}

async function findCustomerByMobile(q, mobile) {
  return q.queryOne(
    'select clid, loginid, username, fname, lname, phone, emailid, referalcode, doc, active from dbo.tbl_customerlogin where phone = @mobile and did = @did order by clid limit 1',
    { mobile, did: DID });
}

/** Marks the matching active, unexpired OTP as used. Returns true when it matched. */
async function consumeOtp(t, mobile, mode, otp) {
  if (USE_DEFAULT_CUSTOMER_OTP && otp === DEFAULT_CUSTOMER_OTP) {
    await t.exec('update dbo.tbl_customers_otp set active = 0 where mobileno = @mobile and process = @process and active = 1',
      { mobile, process: PROCESS[mode] });
    return true;
  }
  const row = await t.queryOne(
    `update dbo.tbl_customers_otp set active = 0
      where tcoid = (select tcoid from dbo.tbl_customers_otp
                      where mobileno = @mobile and process = @process and active = 1
                        and createddate > localtimestamp - make_interval(mins => @mins)
                      order by tcoid desc limit 1)
        and otp = @otp
      returning tcoid`,
    { mobile, process: PROCESS[mode], mins: OTP_VALID_MINUTES, otp });
  return !!row;
}

/* ---------------------------------------------------------------- refresh tokens */

const REFRESH_DAYS = config.jwt.refreshExpiresDays;
let refreshTableReady = null;
/** Extension table (the legacy tbl_customerloginhistory is not altered). Created once per process. */
function ensureRefreshTable() {
  if (!refreshTableReady) {
    refreshTableReady = shop.query(`
      create table if not exists dbo.commerza_customer_refresh_tokens (
        clhid bigint primary key,
        clid bigint not null,
        token_hash char(64) not null,
        expires_at timestamp not null,
        created_at timestamp not null default localtimestamp,
        rotated_at timestamp
      );
      create index if not exists ix_commerza_customer_refresh_tokens_clid on dbo.commerza_customer_refresh_tokens (clid);`)
      .catch((e) => {
        if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
        refreshTableReady = null;
        throw e;
      });
  }
  return refreshTableReady;
}

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
/** Refresh token = "<lsid>.<random>": the lsid finds the session row, the random part is checked against its hash. */
function newRefreshToken(lsid) {
  const token = `${lsid}.${crypto.randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256(token) };
}
function parseRefreshToken(v) {
  const m = /^(\d{1,18})\.[A-Za-z0-9_-]{43}$/.exec(v);
  return m ? { lsid: Number(m[1]), hash: sha256(v) } : null;
}

/** Access token for a storefront session; `expiresIn` (seconds) tells the client when it will need refreshing. */
function issueAccessToken(c, lsid) {
  const memberRegno = Number(c.member_regno);
  const hasMember = Number.isInteger(memberRegno) && memberRegno > 0;
  const token = signToken(
    hasMember
      ? { plid: memberRegno, clid: c.clid, userName: str(c.phone || c.username), loginId: str(c.loginid), userType: 'member', isCustomer: true, lsid }
      : { plid: c.clid, clid: c.clid, userName: str(c.phone), userType: 'customer', isCustomer: true, lsid },
    { expiresIn: config.jwt.customerExpiresIn }
  );
  const { exp, iat } = jwt.decode(token);
  return { token, expiresIn: exp - iat };
}

/**
 * Starts a login session: one tbl_customerloginhistory row with status = 1 plus its refresh token.
 * Returns { lsid, refreshToken } (lsid = the clhid, carried in the access token).
 * Other sessions are left active so the customer can stay signed in on several devices; status = 0 means logged out.
 */
async function recordLogin(t, clid, ip) {
  await t.exec('update dbo.tbl_customerlogin set lastlogin = current_date where clid = @clid', { clid });
  const lsid = await t.scalar(
    'insert into dbo.tbl_customerloginhistory (plid, date, ipaddress, status, regno) values (@clid, localtimestamp, @ip, 1, @regno) returning clhid',
    { clid, regno: clid, ip: ip.slice(0, 150) });
  const refresh = newRefreshToken(lsid);
  await t.exec(
    `insert into dbo.commerza_customer_refresh_tokens (clhid, clid, token_hash, expires_at)
     values (@lsid, @clid, @hash, localtimestamp + make_interval(days => @days))`,
    { lsid, clid, hash: refresh.hash, days: REFRESH_DAYS });
  return { lsid, refreshToken: refresh.token };
}

/** Pass the session from recordLogin() to issue tokens; profile responses only use `.user`. */
const GENDER_TO_CODE = { male: 1, female: 2, other: 3, prefer_not_to_say: 4 };
const CODE_TO_GENDER = { 1: 'male', 2: 'female', 3: 'other', 4: 'prefer_not_to_say' };
const ALLOWED_TITLES = new Set(['Mr.', 'Ms.', 'Mrs.', 'Dr.']);

function validateDob(dob) {
  if (!dob) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return 'Please enter a valid date of birth.';
  const [y, m, d] = dob.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return 'Please enter a valid calendar date.';
  }
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (dt.getTime() > todayUtc) return 'Date of birth cannot be in the future.';
  if (now.getUTCFullYear() - y > 120) return 'Please enter a valid year of birth.';
  return undefined;
}

function customerResponse(c, session, member) {
  const name = [str(c.fname), str(c.lname)].filter(Boolean).join(' ');
  const dobStr = c.dob
    ? (c.dob instanceof Date ? c.dob.toISOString().slice(0, 10) : String(c.dob).slice(0, 10))
    : undefined;
  const memberRegno = Number(member?.regno || c.member_regno);
  const user = {
    id: String(c.clid),
    memberId: Number.isInteger(memberRegno) && memberRegno > 0 ? String(memberRegno) : undefined,
    isCustomer: true,
    title: str(c.title) || undefined,
    name: name || 'Member',
    phone: str(c.phone),
    email: str(c.emailid) || undefined,
    dob: dobStr,
    gender: CODE_TO_GENDER[Number(c.gender)] || undefined,
    city: str(c.cityname) || undefined,
    loginId: str(member?.loginid || c.loginid),
    referralCode: str(c.referalcode),
    shareCode: Number.isInteger(memberRegno) && memberRegno > 0 ? makeMemberShareCode(memberRegno) : undefined,
    createdAt: c.doc ? new Date(c.doc).toISOString() : undefined,
    walletBalance: Number(c.wallet_balance || 0),
  };
  if (!session) return { user };
  return { user, ...issueAccessToken(c, session.lsid), refreshToken: session.refreshToken };
}
const customerWalletBalance = async (clid) => Number(await shop.scalar(
  'SELECT COALESCE(SUM(availablebalance), 0)::numeric(18,2) FROM dbo.tbl_customerwallet WHERE clid = @clid', { clid }) || 0);

// public
router.post('/api/CustomerSendOTP', sendLimiter, asyncHandler(async (req, res) => {
  const mobile = str(req.p.MobileNo);
  const mode = str(req.p.Mode).toLowerCase();
  if (!PROCESS[mode]) return fail(res, "Mode must be 'signup' or 'login'.");
  if (!isMobile(mobile)) return fail(res, 'Please enter a valid 10-digit mobile number.');

  const existing = await findCustomerByMobile(shop, mobile);
  if (mode === 'signup' && existing) return fail(res, 'This mobile number is already registered. Please sign in.');
  if (mode === 'login' && !existing) return fail(res, 'No account found for this mobile number. Please sign up first.');
  if (mode === 'login' && existing.active !== 1) return fail(res, 'This account is inactive. Please contact support.');
  // Without SMS a new customer gets the code by email, so the email is required to sign up.
  const signupEmail = mode === 'signup' ? str(req.p.EmailId).toLowerCase() : '';
  if (mode === 'signup' && EMAIL_REQUIRED_FOR_SIGNUP) {
    if (!signupEmail) return fail(res, 'Please enter your email address. We will send your OTP there.');
    const emailError = validateEmail(signupEmail);
    if (emailError) return fail(res, emailError);
  }
  // Checked again on CustomerSignUp; done here too so nobody types an OTP only to hear the email is taken.
  if (mode === 'signup' && signupEmail
    && await shop.scalar('select 1 from dbo.tbl_customerlogin where lower(emailid) = @email and did = @did limit 1', { email: signupEmail, did: DID })) {
    return fail(res, 'This email address is already registered. Please sign in.');
  }

  const recent = await shop.scalar(
    `select 1 from dbo.tbl_customers_otp where mobileno = @mobile and process = @process
       and createddate > localtimestamp - make_interval(secs => @secs) limit 1`,
    { mobile, process: PROCESS[mode], secs: OTP_RESEND_SECONDS });
  if (recent) return fail(res, `Please wait ${OTP_RESEND_SECONDS} seconds before requesting another OTP.`);

  const otp = USE_DEFAULT_CUSTOMER_OTP ? DEFAULT_CUSTOMER_OTP : String(crypto.randomInt(1000, 10000));
  await db.tx('shopping', async (t) => {
    await t.exec('update dbo.tbl_customers_otp set active = 0 where mobileno = @mobile and process = @process and active = 1',
      { mobile, process: PROCESS[mode] });
    await t.exec('insert into dbo.tbl_customers_otp (mobileno, otp, process, createddate, active) values (@mobile, @otp, @process, localtimestamp, 1)',
      { mobile, otp, process: PROCESS[mode] });
  });

  if (USE_DEFAULT_CUSTOMER_OTP) {
    if (mode === 'signup') rememberSignupEmail(mobile, signupEmail);
    return res.json({
      status: 'true',
      message: `Use default OTP ${DEFAULT_CUSTOMER_OTP} to continue.`,
      smsSent: false,
      emailed: false,
      expiresInMinutes: OTP_VALID_MINUTES,
      Otp: DEFAULT_CUSTOMER_OTP,
    });
  }

  // SMS (DLT OTP template) to the mobile number, plus email (Gmail, src/lib/mailer.js) when an address is known:
  // login -> the email on file, signup -> EmailId when given.
  let smsSent = false;
  if (sms.isConfigured()) {
    try {
      await sms.sendOtpSms(mobile, otp);
      smsSent = true;
    } catch (e) {
      console.error('[customer-auth] OTP SMS failed:', e.message);
    }
  }
  const email = mode === 'login' ? str(existing.emailid).toLowerCase() : signupEmail;
  let emailed = false;
  if (email && !validateEmail(email) && mailer.isConfigured()) {
    try {
      await mailer.sendOtpEmail({ to: email, otp, name: mode === 'login' ? str(existing.fname) : str(req.p.FullName || req.p.Name), purpose: mode, validMinutes: OTP_VALID_MINUTES });
      emailed = true;
    } catch (e) {
      console.error('[customer-auth] OTP email failed:', e.message);
      if (!smsSent && mode === 'signup' && EMAIL_REQUIRED_FOR_SIGNUP && !SHOW_OTP_IN_RESPONSE) {
        return fail(res, 'We could not send the email right now. Please check the address and try again.', 502);
      }
    }
  }
  if (!smsSent && !emailed && !SHOW_OTP_IN_RESPONSE) {
    return fail(res, 'We could not send the OTP right now. Please try again in a minute.', 502);
  }
  if (mode === 'signup') rememberSignupEmail(mobile, signupEmail);
  const sentTo = [smsSent || !emailed ? `+91 ${mobile}` : '', emailed ? email : ''].filter(Boolean).join(' and ');
  const body = {
    status: 'true',
    message: `OTP sent to ${sentTo}. It is valid for ${OTP_VALID_MINUTES} minutes.`,
    smsSent,
    emailed,
    expiresInMinutes: OTP_VALID_MINUTES,
  };
  if (SHOW_OTP_IN_RESPONSE && !smsSent) body.Otp = otp;
  return res.json(body);
}));

// public: registers a Member in affiliate DB, sets is_customer = true, and links/creates tbl_customerlogin
router.post('/api/CustomerSignUp', verifyLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const fullName = str(req.p.FullName).replace(/\s+/g, ' ');
  const mobile = str(req.p.MobileNo);
  const email = str(req.p.EmailId).toLowerCase();
  const password = String(req.p.Password || '');
  const confirmPassword = String(req.p.ConfirmPassword || '');
  const sponsorId = str(req.p.SponsorId || req.p.ReferralCode);
  const side = str(req.p.Team || req.p.Side || '1');
  const countryId = parseInt(str(req.p.CountryId), 10) || DEFAULT_CID;
  const stateId = parseInt(str(req.p.StateId), 10) || 0;
  const stateName = str(req.p.StateName);
  const cityId = parseInt(str(req.p.CityId), 10) || 0;
  const cityName = str(req.p.CityName);
  const pincode = str(req.p.Pincode);

  if (!fullName) return fail(res, 'Please enter your full name.');
  if (!mobile) return fail(res, 'Please enter your mobile number.');
  if (!password || password.length > 64) {
    return fail(res, 'Please enter a valid password.');
  }
  if (confirmPassword && confirmPassword !== password) {
    return fail(res, 'Passwords do not match.');
  }

  const ip = await GetIP.GetLocalIP(req);
  await ensureRefreshTable();
  const [fname, ...rest] = fullName.split(' ');
  const lname = rest.join(' ');
  const encPassword = await UtilityClass.Encryptword(password);

  const regResult = await DAL_RegistrationOrLogin.Registration(
    sponsorId, email, encPassword, '', '', '', ip, mobile, 'storefront',
    countryId, stateId, cityName.slice(0, 100), fname.slice(0, 100), side, 1, '', 0, '', '', cityId, lname.slice(0, 100),
    stateName.slice(0, 100), pincode.slice(0, 20), '', '', '', '', 0, 0
  );
  const parts = str(regResult).split('^');
  if (parts[0].toLowerCase() !== 'success' || parts.length < 3) {
    return fail(res, parts[0] || 'Could not create account. Please try again.');
  }

  const regno = Number(parts[1]);
  const memberLoginId = str(parts[2]);
  await markMemberAsCustomer(regno);
  require('../lib/generationTree').placeMemberInGenerationTree(regno).catch((e) =>
    console.error('[generationTree] place on signup failed:', e?.message)
  );
  const linked = await ensureShoppingCustomerForMember(regno, { ip });
  if (!linked) return fail(res, 'Could not link member customer profile.');

  const result = await db.tx('shopping', async (t) => {
    const customer = await loadCustomer(t, linked.clid);
    const session = await recordLogin(t, linked.clid, ip);
    return { customer, session };
  });

  if (email && mailer.isConfigured()) {
    require('../lib/orderEmails').sendCustomerWelcomeEmail({
      email,
      name: fullName,
      phone: mobile,
      loginId: memberLoginId || result.customer.loginid,
      referralCode: result.customer.referalcode,
    });
  }
  result.customer.wallet_balance = await customerWalletBalance(result.customer.clid);
  return res.json({
    status: 'true',
    message: 'Account created successfully.',
    ...customerResponse(result.customer, result.session, { regno, loginid: memberLoginId }),
  });
}));

// public: signs in using Member credentials (LoginID / Username / Mobile / Email + Password), sets is_customer = true
router.post('/api/CustomerSignIn', verifyLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const loginId = str(req.p.LoginID || req.p.MobileNo);
  const password = String(req.p.Password || '');
  if (!loginId) return fail(res, 'Please enter your Member ID, mobile number, or email.');
  if (!password) return fail(res, 'Please enter your password.');

  const ip = await GetIP.GetLocalIP(req);
  const encPassword = await UtilityClass.Encryptword(password);
  const objLogin = await DAL_RegistrationOrLogin.Login_Check(loginId, encPassword, ip);
  if (!objLogin || !objLogin.Plid) {
    return fail(res, 'Invalid login ID or password.');
  }

  const regno = Number(objLogin.Plid);
  await markMemberAsCustomer(regno);
  const linked = await ensureShoppingCustomerForMember(regno, { ip });
  if (!linked) return fail(res, 'Could not link member customer profile.');

  await ensureRefreshTable();
  const result = await db.tx('shopping', async (t) => {
    const customer = await loadCustomer(t, linked.clid);
    if (!customer) return { error: 'Account not found. Please contact support.' };
    if (customer.active !== 1) return { error: 'This account is inactive. Please contact support.' };
    const session = await recordLogin(t, customer.clid, ip);
    return { customer, session };
  });

  if (result.error) return fail(res, result.error);
  result.customer.wallet_balance = await customerWalletBalance(result.customer.clid);
  return res.json({
    status: 'true',
    message: 'Signed in successfully.',
    ...customerResponse(result.customer, result.session, { regno, loginid: objLogin.LoginID }),
  });
}));

const refreshLimiter = limiter(60);

// public: trades a refresh token for a new access token + refresh token (rotation)
router.post('/api/CustomerRefreshToken', refreshLimiter, asyncHandler(async (req, res) => {
  const parsed = parseRefreshToken(str(req.p.RefreshToken));
  const reject = (message) => res.status(401).json({ status: 'false', message, code: 'REFRESH_INVALID' });
  if (!parsed) return reject('Invalid refresh token. Please sign in again.');
  await ensureRefreshTable();

  const result = await db.tx('shopping', async (t) => {
    const session = await t.queryOne(
      `select r.clid, h.status, (r.expires_at > localtimestamp) as live, c.active, c.clid as cid, c.phone, c.username, c.loginid, c.member_regno
         from dbo.commerza_customer_refresh_tokens r
         join dbo.tbl_customerloginhistory h on h.clhid = r.clhid and h.plid = r.clid
         join dbo.tbl_customerlogin c on c.clid = r.clid
        where r.clhid = @lsid and r.token_hash = @hash`,
      parsed);
    if (!session) return { error: 'Invalid refresh token. Please sign in again.' };
    if (session.status !== 1) return { error: 'Session has been logged out. Please sign in again.' };
    if (!session.live) return { error: 'Your session has expired. Please sign in again.' };
    if (session.active !== 1) return { error: 'This account is inactive. Please contact support.' };

    // rotate; the hash condition makes a concurrent second use of the same token fail instead of forking the session
    const next = newRefreshToken(parsed.lsid);
    const rotated = await t.exec(
      `update dbo.commerza_customer_refresh_tokens
          set token_hash = @next, rotated_at = localtimestamp, expires_at = localtimestamp + make_interval(days => @days)
        where clhid = @lsid and token_hash = @hash`,
      { ...parsed, next: next.hash, days: REFRESH_DAYS });
    if (rotated !== 1) return { error: 'Invalid refresh token. Please sign in again.' };
    return {
      customer: {
        clid: session.cid,
        phone: session.phone,
        username: session.username,
        loginid: session.loginid,
        member_regno: session.member_regno,
      },
      refreshToken: next.token,
    };
  });

  if (result.error) return reject(result.error);
  return res.json({
    status: 'true', message: 'Token refreshed.',
    ...issueAccessToken(result.customer, parsed.lsid), refreshToken: result.refreshToken,
  });
}));

/* ---------------------------------------------------------------- signed-in customer: profile */

const customerAuth = [auth, requireType('customer', 'member')];
const clidOf = (req) => {
  const clid = Number(req.user && req.user.clid);
  if (!Number.isInteger(clid) || clid <= 0) throw Object.assign(new Error('Invalid customer token'), { status: 401 });
  return clid;
};
const memberPlidOf = (req) => {
  if (req.user && req.user.userType === 'member') {
    const plid = Number(req.user.plid);
    if (Number.isInteger(plid) && plid > 0) return plid;
  }
  return null;
};
const CUSTOMER_COLUMNS = 'clid, loginid, username, title, fname, lname, phone, emailid, dob, gender, cityname, referalcode, doc, active, member_regno';

// auth (customer): ends this token's session. Older tokens without `lsid` are not tracked, so there is nothing to end.
router.post('/api/CustomerLogout', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const lsid = Number(req.user.lsid);
  if (Number.isInteger(lsid)) {
    await shop.query('update dbo.tbl_customerloginhistory set status = 0 where clhid = @lsid and plid = @clid', { lsid, clid });
    await ensureRefreshTable();
    await shop.query('delete from dbo.commerza_customer_refresh_tokens where clhid = @lsid and clid = @clid', { lsid, clid });
  }
  return res.json({ status: 'true', message: 'Signed out.' });
}));

// auth (customer): ends every session of the customer, including this one.
router.post('/api/CustomerLogoutAll', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const rows = await shop.query(
    'update dbo.tbl_customerloginhistory set status = 0 where plid = @clid and status = 1 returning clhid', { clid });
  await ensureRefreshTable();
  await shop.query('delete from dbo.commerza_customer_refresh_tokens where clid = @clid', { clid });
  return res.json({ status: 'true', message: `Signed out of ${rows.length} session(s) on all devices.`, sessions: rows.length });
}));

// auth (customer): soft-deletes the customer account without removing DB rows.
// Blocks future logins with the old password while allowing re-registration with the same mobile/email.
router.post('/api/CustomerDeleteAccount', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const customer = await loadCustomer(shop, clid);
  const memberRegno = Number(customer?.member_regno || memberPlidOf(req) || 0);

  await ensureRefreshTable();
  await db.tx('shopping', async (t) => {
    await t.exec('update dbo.tbl_customerlogin set active = 0 where clid = @clid', { clid });
    await t.exec('update dbo.tbl_customerloginhistory set status = 0 where plid = @clid and status = 1', { clid });
    await t.exec('delete from dbo.commerza_customer_refresh_tokens where clid = @clid', { clid });
  });

  if (Number.isInteger(memberRegno) && memberRegno > 0) {
    await db.exec(
      'affiliate',
      'update dbo.member_login set status = false where regno = @regno',
      { regno: memberRegno }
    );
  }

  return res.json({
    status: 'true',
    message: 'Account deleted. You can register again anytime.',
  });
}));

async function loadCustomer(q, clid) {
  return q.queryOne(`select ${CUSTOMER_COLUMNS} from dbo.tbl_customerlogin where clid = @clid and did = @did limit 1`, { clid, did: DID });
}

// auth (customer)
router.post('/api/CustomerProfile', customerAuth, asyncHandler(async (req, res) => {
  const customer = await loadCustomer(shop, clidOf(req));
  if (!customer || customer.active !== 1) return fail(res, 'Account not found or inactive. Please sign in again.', 401);
  const linkedMemberRegno = memberPlidOf(req) || Number(customer.member_regno || 0);
  const custBal = await customerWalletBalance(customer.clid);
  const incomeBal = linkedMemberRegno > 0
    ? Number(await db.scalar('affiliate',
      'SELECT COALESCE(availablecommissionwallet, 0) FROM dbo.member_performance WHERE regno = @regno LIMIT 1',
      { regno: linkedMemberRegno }) || 0)
    : 0;
  customer.wallet_balance = linkedMemberRegno > 0 ? incomeBal : custBal;
  return res.json({ status: 'true', message: 'success', user: customerResponse(customer).user });
}));

// Public referral QR lookup. The signed payload is an opaque member identifier; return only
// fields needed to confirm who will receive the referral, never credentials or private KYC data.
router.get('/api/storefront/referrals/:code', asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const code = str(req.params.code);
  const match = /^CMZ-M-(\d+)-([A-Za-z0-9_-]+)$/.exec(code);
  if (!match || match[2].length !== 22) return fail(res, 'This ZzOON referral QR is invalid.', 404);
  const regno = Number(match[1]);
  const expected = crypto.createHmac('sha256', config.jwt.secret).update(`member-referral:${regno}`).digest('base64url').slice(0, 22);
  if (!crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(expected))) return fail(res, 'This ZzOON referral QR is invalid.', 404);
  const member = await db.queryOne('affiliate',
    `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
            TRIM(CONCAT(COALESCE(fname, ''), ' ', COALESCE(lname, ''))) AS full_name
       FROM dbo.member_master WHERE regno = @regno AND COALESCE(status, true) = true LIMIT 1`, { regno });
  if (!member) return fail(res, 'This member referral is no longer available.', 404);
  res.json({ status: 'true', referralCode: code, member: { id: Number(member.regno), loginId: member.loginid, name: member.full_name || member.username } });
}));

// Authenticated customer wallet view: pending and earned cashback from Shop QR requests & referral bills.
router.post('/api/CustomerCashback', customerAuth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensureRefreshTable();
  await require('./partnerCashback').ensureCashbackSchema();
  const clid = clidOf(req);
  const bills = await shop.queryOne(
    `SELECT COALESCE(SUM(cashback_amount) FILTER (WHERE status = 'pending'), 0)::numeric(12,2) AS pending,
            COALESCE(SUM(cashback_amount) FILTER (WHERE status = 'approved'), 0)::numeric(12,2) AS credited
       FROM dbo.commerza_member_bill_requests WHERE clid = @clid`, { clid });
  const shopBills = await shop.queryOne(
    `SELECT COALESCE(SUM(self_net) FILTER (WHERE lower(status) = 'pending'), 0)::numeric(12,2) AS pending,
            COALESCE(SUM(self_net) FILTER (WHERE lower(status) = 'approved'), 0)::numeric(12,2) AS credited
       FROM dbo.commerza_qr_cashback_requests WHERE customer_clid = @clid`, { clid });
  const walletBalance = await shop.scalar('SELECT COALESCE(SUM(availablebalance), 0)::numeric(18,2) FROM dbo.tbl_customerwallet WHERE clid = @clid', { clid });
  const linkedMemberRegno = memberPlidOf(req) || Number(await shop.scalar(
    'SELECT COALESCE(member_regno, 0) FROM dbo.tbl_customerlogin WHERE clid = @clid LIMIT 1', { clid }) || 0);
  const incomeWalletBalance = linkedMemberRegno > 0
    ? Number(await db.scalar('affiliate',
      'SELECT COALESCE(availablecommissionwallet, 0) FROM dbo.member_performance WHERE regno = @regno LIMIT 1',
      { regno: linkedMemberRegno }) || 0)
    : 0;
  const isMember = linkedMemberRegno > 0;
  res.json({
    status: 'true',
    cashback: {
      pending: Number((Number(bills?.pending || 0) + Number(shopBills?.pending || 0)).toFixed(2)),
      credited: Number((Number(bills?.credited || 0) + Number(shopBills?.credited || 0)).toFixed(2)),
      walletBalance: Number(walletBalance || 0),
      incomeWalletBalance,
      isMember,
      activeWalletBalance: isMember ? incomeWalletBalance : Number(walletBalance || 0),
    },
  });
}));

// auth (customer)
router.post('/api/CustomerUpdateProfile', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const fullName = str(req.p.FullName).replace(/\s+/g, ' ');
  const email = str(req.p.EmailId).toLowerCase();
  const title = str(req.p.Title);
  const dob = str(req.p.Dob);
  const gender = str(req.p.Gender).toLowerCase();
  const city = str(req.p.City).replace(/\s+/g, ' ');
  const errors = {};
  const nameError = validateFullName(fullName);
  const emailError = validateEmail(email);
  const dobError = validateDob(dob);
  if (nameError) errors.name = nameError;
  if (emailError) errors.email = emailError;
  if (dobError) errors.dob = dobError;
  if (title && !ALLOWED_TITLES.has(title)) errors.title = 'Please choose a valid title.';
  if (gender && !GENDER_TO_CODE[gender]) errors.gender = 'Please choose a valid gender option.';
  if (city.length > 100) errors.city = 'City must be 100 characters or fewer.';
  const firstError = Object.values(errors)[0];
  if (firstError) return res.json({ status: 'false', message: firstError, errors });
  const [fname, ...rest] = fullName.split(' ');
  const genderCode = gender ? GENDER_TO_CODE[gender] : null;

  const result = await db.tx('shopping', async (t) => {
    if (email && await t.scalar(
      'select 1 from dbo.tbl_customerlogin where lower(emailid) = @email and did = @did and clid <> @clid limit 1',
      { email, did: DID, clid })) {
      const message = 'This email address is already used by another account.';
      return { error: message, errors: { email: message } };
    }
    const customer = await t.queryOne(
      `update dbo.tbl_customerlogin
          set title = @title,
              fname = @fname,
              lname = @lname,
              emailid = @email,
              dob = @dob,
              gender = @gender,
              cityname = @city
        where clid = @clid and did = @did and active = 1 returning ${CUSTOMER_COLUMNS}`,
      {
        title: title || null,
        fname: fname.slice(0, 100),
        lname: rest.join(' ').slice(0, 100),
        email: email || null,
        dob: dob || null,
        gender: genderCode,
        city: city ? city.slice(0, 100) : null,
        clid,
        did: DID,
      });
    return customer ? { customer } : { error: 'Account not found or inactive. Please sign in again.' };
  });
  if (result.error) return res.json({ status: 'false', message: result.error, ...(result.errors ? { errors: result.errors } : {}) });
  if (result.customer.member_regno) {
    await db.exec(
      'affiliate',
      'update dbo.member_master set fname = @fname, lname = @lname, emailid = coalesce(@email, emailid) where regno = @regno',
      { fname: fname.slice(0, 100), lname: rest.join(' ').slice(0, 100), email: email || null, regno: Number(result.customer.member_regno) }
    ).catch(() => { });
  }
  result.customer.wallet_balance = await customerWalletBalance(result.customer.clid);
  return res.json({ status: 'true', message: 'Profile updated.', user: customerResponse(result.customer).user });
}));

// auth (customer): live orders placed by this customer in dbo.commerza_orders
router.post('/api/CustomerOrderList', customerAuth, asyncHandler(async (req, res) => {
  await require('../lib/sharePoints').ensureOrderCpSchema();
  const clid = clidOf(req);
  const customer = await loadCustomer(shop, clid);
  if (!customer || customer.active !== 1) return fail(res, 'Account not found or inactive. Please sign in again.', 401);
  const phone10 = str(customer.phone).replace(/\D/g, '').slice(-10);

  const rows = await shop.query(
    `SELECT o.id, o.order_number,
            COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) AS parent_order_number,
            COALESCE(o.is_multi_store, FALSE) AS is_multi_store,
            COALESCE(o.dispatch_tier, 0) AS dispatch_tier,
            o.pickup_verified_at,
            o.pmid, o.customer_name, o.customer_phone, o.customer_email,
            o.delivery_address, o.delivery_pincode, o.delivery_method, o.delivery_fee, o.order_source,
            o.subtotal, o.total_amount, o.payment_status, o.fulfillment_status,
            COALESCE(o.return_status, 'none') AS return_status,
            o.items_json, o.delivery_breakdown_json, o.assigned_delivery_name, o.assigned_delivery_phone,
            o.created_at, o.updated_at, o.invoice_number,
            (SELECT MAX(h.release_at) FROM dbo.commerza_order_cp_holds h WHERE h.order_id = o.id) AS cp_return_window_end,
            pm.companyname AS shop_name,
            s.awb_code, s.courier_name, s.tracking_url, s.status AS shipment_status
       FROM dbo.commerza_orders o
       LEFT JOIN dbo.portal_master pm ON pm.pmid = o.pmid
       LEFT JOIN LATERAL (
         SELECT awb_code, courier_name, tracking_url, status
         FROM dbo.commerza_shipments sh
         WHERE sh.order_id = o.id
         ORDER BY sh.id DESC
         LIMIT 1
       ) s ON TRUE
      WHERE o.customer_clid = @clid
         OR (@phone10 <> '' AND right(regexp_replace(COALESCE(o.customer_phone, ''), '\\D', '', 'g'), 10) = @phone10)
      ORDER BY o.id DESC
      LIMIT 100`,
    { clid, phone10 }
  );

  const data = rows.map((r) => {
    let rawItems = [];
    if (Array.isArray(r.items_json)) rawItems = r.items_json;
    else if (typeof r.items_json === 'string' && r.items_json.trim()) {
      try { rawItems = JSON.parse(r.items_json); } catch { rawItems = []; }
    }
    return {
      id: String(r.id),
      orderId: String(r.order_number),
      parentOrderNumber: String(r.parent_order_number || r.order_number),
      isMultiStore: Boolean(r.is_multi_store),
      dispatchTier: Number(r.dispatch_tier || 0),
      pickupVerifiedAt: r.pickup_verified_at || null,
      shopName: str(r.shop_name) || 'ZzOON Shop',
      customerName: str(r.customer_name),
      email: str(r.customer_email),
      phone: str(r.customer_phone),
      address: str(r.delivery_address),
      pincode: str(r.delivery_pincode),
      deliveryMethod: str(r.delivery_method) || 'local',
      orderSource: str(r.order_source) || 'customer',
      paymentStatus: str(r.payment_status) || 'cod_pending',
      status: str(r.fulfillment_status) || 'pending',
      returnStatus: str(r.return_status) || 'none',
      cpReturnWindowEnd: r.cp_return_window_end ? new Date(r.cp_return_window_end).toISOString() : undefined,
      subtotal: Number(r.subtotal || 0),
      shipping: Number(r.delivery_fee || 0),
      total: Number(r.total_amount || 0),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
      awbCode: str(r.awb_code) || undefined,
      courierName: str(r.courier_name) || undefined,
      trackingUrl: str(r.tracking_url) || undefined,
      invoiceNumber: str(r.invoice_number) || undefined,
      // GST invoice: once the shop has accepted the order (POST /api/CustomerOrderInvoice).
      invoiceAvailable: !orderInvoice.invoiceAllowed({ fulfillment_status: r.fulfillment_status }),
      items: rawItems.map((it, idx) => ({
        id: String(it.sprid || it.id || idx + 1),
        name: str(it.title || it.name || 'Item'),
        price: Number(it.price || 0),
        quantity: Number(it.qty || it.quantity || 1),
      })),
    };
  });

  return res.json({ status: 'true', data });
}));

// A customer can request a return while a share-link CP hold is inside its product replacement window.
router.post('/api/customer/orders/:id/return-request', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  await require('../lib/sharePoints').ensureOrderCpSchema();
  const id = parseInt(req.params.id, 10);
  const order = await shop.queryOne(
    `SELECT id, fulfillment_status, return_status FROM dbo.commerza_orders
     WHERE id = @id AND customer_clid = @clid`, { id, clid }
  );
  if (!order) return fail(res, 'Order not found for this customer.', 404);
  if (String(order.fulfillment_status || '').toLowerCase() !== 'delivered') {
    return fail(res, 'A return can only be requested after delivery.');
  }
  if (String(order.return_status || 'none').toLowerCase() === 'approved') {
    return fail(res, 'This order return has already been approved.');
  }
  const windowEnd = await shop.scalar(
    `SELECT MAX(release_at) FROM dbo.commerza_order_cp_holds WHERE order_id = @id`, { id }
  );
  if (!windowEnd || new Date(windowEnd).getTime() < Date.now()) {
    return fail(res, 'The product return/replacement period has ended.');
  }
  const reason = str(req.body?.reason).slice(0, 1000);
  await shop.query(
    `UPDATE dbo.commerza_orders
     SET return_status = 'requested', return_requested_at = NOW(), return_reason = @reason, updated_at = NOW()
     WHERE id = @id AND customer_clid = @clid`, { id, clid, reason }
  );
  res.json({ status: 'true', message: 'Return request sent to the shop. Related CP will remain on hold until the shop reviews it.' });
}));

// auth (customer): GST tax invoice of one of the customer's own orders ({ OrderId }: commerza_orders.id).
// Returns { invoice, html }; the website opens html as a printable page.
router.post('/api/CustomerOrderInvoice', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const customer = await loadCustomer(shop, clid);
  if (!customer || customer.active !== 1) return fail(res, 'Account not found or inactive. Please sign in again.', 401);
  await ensureCommerzaSchema();
  const phone10 = str(customer.phone).replace(/\D/g, '').slice(-10);
  const out = await orderInvoice.invoiceForOrder(
    parseInt(req.body?.OrderId ?? req.body?.orderId, 10) || 0,
    `customer_clid = @clid OR (@phone10 <> '' AND right(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = @phone10)`,
    { clid, phone10 }
  );
  if (out.error) return fail(res, out.error, out.status);
  return res.json({ status: 'true', invoice: out.invoice, html: out.html });
}));

/* -------------------------------------------------------------- signed-in customer: addresses */
// public: country + state list for the address form
//   POST /api/CustomerAddressMeta  {}  ->  { country: { id, name, isdCode }, states: [{ id, name, code }] }

const ADDRESS_LABELS = ['Home', 'Office', 'Work', 'Other'];

/** The delivery country (dbo.country, cid = DEFAULT_CID) and its active states (dbo.state). */
async function loadCountry(q) {
  return q.queryOne('select cid, countryname, isdcode from dbo.country where cid = @cid and cactive = true limit 1', { cid: DEFAULT_CID });
}

/** Resolves the state by id (website form) or by name (checkout); null when it is not an active state of the country. */
async function resolveState(q, stateId, stateName) {
  const sid = Number(stateId);
  if (Number.isInteger(sid) && sid > 0) {
    return q.queryOne('select sid, statename from dbo.state where sid = @sid and cid = @cid and sactive = true limit 1', { sid, cid: DEFAULT_CID });
  }
  if (!stateName) return null;
  return q.queryOne('select sid, statename from dbo.state where lower(statename) = lower(@name) and cid = @cid and sactive = true limit 1',
    { name: stateName, cid: DEFAULT_CID });
}

/**
 * Column use (ims_customeraddress): shortaddress = full street line "House, Area" (what legacy order code reads),
 * villagename = area on its own (so the two can be edited separately), landmark = landmark, phoneno1 = 10-digit mobile.
 */
function toAddress(r) {
  const line1 = str(r.shortaddress);
  const area = str(r.villagename);
  const suffix = area ? ', ' + area : '';
  const house = suffix && line1.endsWith(suffix) ? line1.slice(0, -suffix.length) : line1;
  return {
    id: String(r.id),
    label: str(r.addresstype) || 'Home',
    name: str(r.name) || str(r.cname),
    phone: str(r.phoneno1),
    line1,
    house,
    area: house === line1 && suffix ? '' : area,
    landmark: str(r.landmark),
    city: str(r.cityname),
    district: str(r.districtname),
    state: str(r.statename),
    stateId: r.stateid ? String(r.stateid) : '',
    pincode: str(r.pincode),
    latitude: r.latitude != null ? Number(r.latitude) : null,
    longitude: r.longitude != null ? Number(r.longitude) : null,
    isDefault: r.isdefault === true,
  };
}

/** Same rules as the website form (src/utils/addressValidation.ts). Returns { address, errors }. */
function validateAddress(p) {
  const clean = (v) => str(v).replace(/\s+/g, ' ');
  let phone = str(p.MobileNo).replace(/[\s()-]/g, '');
  phone = phone.replace(/^(\+?91|0)(?=\d{10}$)/, '');
  const rawLabel = clean(p.Label).slice(0, 50);
  const presetLabel = ADDRESS_LABELS.find((l) => l.toLowerCase() === rawLabel.toLowerCase());
  const a = {
    label: presetLabel || rawLabel || 'Home',
    name: clean(p.Name),
    phone,
    house: clean(p.House),
    area: clean(p.Area),
    landmark: clean(p.Landmark),
    city: clean(p.City),
    district: clean(p.District),
    state: clean(p.State),
    stateId: str(p.StateId),
    pincode: str(p.Pincode),
    isDefault: String(p.IsDefault).toLowerCase() === 'true',
  };
  // Checkout sends a single street line instead of House + Area
  if (!a.house && !a.area && str(p.StreetAddress)) a.house = clean(p.StreetAddress);

  const e = {};
  if (!a.name) e.name = 'Please enter a name.';
  else if (a.name.length < 2 || a.name.length > 100) e.name = 'Name must be 2 to 100 characters.';
  else if (!/^[A-Za-z][A-Za-z .'-]*$/.test(a.name)) e.name = 'Name can only contain letters, spaces, dots, apostrophes and hyphens.';

  if (!a.phone) e.phone = 'Please enter a mobile number.';
  else if (!/^[6-9]\d{9}$/.test(a.phone)) e.phone = 'Please enter a valid 10-digit Indian mobile number.';

  if (!a.pincode) e.pincode = 'Please enter a PIN code.';
  else if (!/^[1-9]\d{5}$/.test(a.pincode)) e.pincode = 'Please enter a valid 6-digit PIN code.';

  if (!a.house) e.house = 'Please enter flat, house no., building or company.';
  else if (a.house.length > 150) e.house = 'Must be 150 characters or fewer.';

  if (str(p.StreetAddress) && !str(p.House) && !str(p.Area)) {
    // single-line address from checkout: area is optional
  } else if (!a.area) e.area = 'Please enter area, street, sector or village.';
  else if (a.area.length > 100) e.area = 'Must be 100 characters or fewer.';

  if (a.landmark.length > 100) e.landmark = 'Must be 100 characters or fewer.';

  if (!a.city) e.city = 'Please enter a town or city.';
  else if (a.city.length > 100 || !/^[A-Za-z][A-Za-z .'-]*$/.test(a.city)) e.city = 'Please enter a valid town or city name.';

  if (a.district.length > 100) e.district = 'District must be 100 characters or fewer.';

  // checked against dbo.state by the caller (resolveState)
  if (!a.state && !a.stateId) e.state = 'Please select a state.';

  a.line1 = [a.house, a.area].filter(Boolean).join(', ');
  return { address: a, errors: e };
}

function addressOwnerScope(clid, plid) {
  if (plid) {
    return {
      where: `((tousertype = 'Member' and touserid = @plid) or (tousertype = 'Customer' and touserid = @clid))`,
      primaryType: 'Member',
      primaryId: plid,
    };
  }
  return {
    where: `(tousertype = 'Customer' and touserid = @clid)`,
    primaryType: 'Customer',
    primaryId: clid,
  };
}

let addressCoordsReady = null;
function ensureAddressCoordColumns() {
  if (!addressCoordsReady) {
    addressCoordsReady = shop.query(
      `ALTER TABLE dbo.ims_customeraddress
         ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION,
         ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;`
    ).catch(() => { addressCoordsReady = null; });
  }
  return addressCoordsReady;
}

async function listAddresses(q, clid, plid = null) {
  await ensureAddressCoordColumns();
  const scope = addressOwnerScope(clid, plid);
  const rows = await q.query(
    `select id, addresstype, name, cname, phoneno1, shortaddress, villagename, landmark, cityname, districtname, stateid, statename, pincode, latitude, longitude, isdefault
       from dbo.ims_customeraddress where ${scope.where}
      order by isdefault desc, id`, { clid, plid });
  return rows.map(toAddress);
}

/** Makes `addressId` the only default; when null, keeps the current default or promotes the oldest address. */
async function normaliseDefault(t, clid, addressId, plid = null) {
  const scope = addressOwnerScope(clid, plid);
  if (addressId) {
    await t.exec(`update dbo.ims_customeraddress set isdefault = (id = @id) where ${scope.where}`,
      { id: addressId, clid, plid });
    return;
  }
  const hasDefault = await t.scalar(
    `select 1 from dbo.ims_customeraddress where ${scope.where} and isdefault = true limit 1`, { clid, plid });
  if (!hasDefault) {
    await t.exec(
      `update dbo.ims_customeraddress set isdefault = true where id = (select min(id) from dbo.ims_customeraddress
        where ${scope.where})`, { clid, plid });
  }
}

const addressIdOf = (v) => {
  const id = Number(str(v));
  return Number.isInteger(id) && id > 0 ? id : null;
};

// public
router.post('/api/CustomerAddressMeta', asyncHandler(async (req, res) => {
  const country = await loadCountry(shop);
  if (!country) return fail(res, 'Delivery country is not configured (dbo.country). Run database/seed_country_state.sql.');
  const states = await shop.query(
    'select sid, statename, scode from dbo.state where cid = @cid and sactive = true order by statename', { cid: country.cid });
  return res.json({
    status: 'true',
    message: 'success',
    country: { id: String(country.cid), name: str(country.countryname), isdCode: str(country.isdcode) || '+91' },
    states: states.map((s) => ({ id: String(s.sid), name: str(s.statename), code: str(s.scode) })),
  });
}));

// auth (customer / member)
router.post('/api/CustomerAddressList', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const plid = memberPlidOf(req);
  if (plid) {
    await shop.query(
      `update dbo.ims_customeraddress set tousertype = 'Member', touserid = @plid where tousertype = 'Customer' and touserid = @clid`,
      { plid, clid }
    ).catch(() => { });
  }
  return res.json({ status: 'true', message: 'success', data: await listAddresses(shop, clid, plid) });
}));

// auth (customer / member)
router.post('/api/CustomerSaveAddress', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const plid = memberPlidOf(req);
  const scope = addressOwnerScope(clid, plid);
  const p = req.p;
  const addressId = str(p.AddressId) ? addressIdOf(p.AddressId) : null;
  if (str(p.AddressId) && !addressId) return fail(res, 'Invalid address.');
  const { address: a, errors } = validateAddress(p);
  const country = await loadCountry(shop);
  if (!country) return fail(res, 'Delivery country is not configured. Please contact support.');
  if (!errors.state) {
    const state = await resolveState(shop, a.stateId, a.state);
    if (!state) errors.state = 'Please select a state from the list.';
    else { a.stateId = state.sid; a.state = str(state.statename); }
  }
  const firstError = Object.values(errors)[0];
  if (firstError) return res.json({ status: 'false', message: firstError, errors });

  const hasRawCoords = (p.Latitude !== '' && p.Latitude !== null && p.Latitude !== undefined)
    || (p.Longitude !== '' && p.Longitude !== null && p.Longitude !== undefined);
  let lat = null;
  let lng = null;
  if (hasRawCoords) {
    const valid = validCoordPair(p.Latitude, p.Longitude);
    if (!valid) {
      return res.json({
        status: 'false',
        message: 'Selected map coordinates are invalid.',
        errors: { pincode: 'Selected map coordinates are invalid. Please pick the location on the map again.' },
      });
    }
    lat = valid.latitude;
    lng = valid.longitude;
    const pinGeo = await geocodeLocation({ pincode: a.pincode, city: a.city, state: a.state });
    if (pinGeo) {
      const distKm = haversineKm(lat, lng, pinGeo.latitude, pinGeo.longitude);
      if (distKm > 35) {
        const msg = `Selected map location is ${distKm} km away from pincode ${a.pincode}. Please move the map pin to pincode ${a.pincode} or update the pincode.`;
        return res.json({
          status: 'false',
          message: msg,
          errors: { pincode: msg },
        });
      }
    }
  }
  await ensureAddressCoordColumns();
  const result = await db.tx('shopping', async (t) => {
    const params = {
      label: a.label, name: a.name, cname: a.name, phone: a.phone, line1: a.line1, area: a.area || null,
      landmark: a.landmark || null, city: a.city, district: a.district || null, stateid: a.stateId, state: a.state, pincode: a.pincode, clid, plid,
      lat, lng,
      cid: country.cid, countryname: str(country.countryname),
      primaryType: scope.primaryType, primaryId: scope.primaryId,
    };
    let id = addressId;
    if (id) {
      const updated = await t.queryOne(
        `update dbo.ims_customeraddress set addresstype = @label, name = @name, cname = @cname, phoneno1 = @phone,
            shortaddress = @line1, villagename = @area, landmark = @landmark, cityname = @city, districtname = @district,
            stateid = @stateid, statename = @state, countryid = @cid, countryname = @countryname, pincode = @pincode,
            latitude = COALESCE(@lat, latitude), longitude = COALESCE(@lng, longitude),
            tousertype = @primaryType, touserid = @primaryId
          where id = @id and ${scope.where} returning id`,
        { ...params, id });
      if (!updated) return { error: 'Address not found.' };
    } else {
      const inserted = await t.queryOne(
        `insert into dbo.ims_customeraddress
           (addresstype, name, cname, phoneno1, shortaddress, villagename, landmark, cityname, districtname, stateid, statename, pincode,
            latitude, longitude, countryid, countryname, isactive, isdefault, isverified, createddate, addressguid, tousertype, touserid)
         values (@label, @name, @cname, @phone, @line1, @area, @landmark, @city, @district, @stateid, @state, @pincode,
            @lat, @lng, @cid, @countryname, true, false, false, localtimestamp, gen_random_uuid(), @primaryType, @primaryId)
         returning id`,
        params);
      id = inserted.id;
    }
    await normaliseDefault(t, clid, a.isDefault ? id : null, plid);
    return { id, list: await listAddresses(t, clid, plid) };
  });
  if (result.error) return fail(res, result.error);
  return res.json({ status: 'true', message: 'Address saved.', addressId: String(result.id), data: result.list });
}));

// auth (customer / member)
router.post('/api/CustomerDeleteAddress', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const plid = memberPlidOf(req);
  const scope = addressOwnerScope(clid, plid);
  const id = addressIdOf(req.p.AddressId);
  if (!id) return fail(res, 'Invalid address.');
  const result = await db.tx('shopping', async (t) => {
    const n = await t.exec(`delete from dbo.ims_customeraddress where id = @id and ${scope.where}`, { id, clid, plid });
    if (!n) return { error: 'Address not found.' };
    await normaliseDefault(t, clid, null, plid);
    return { list: await listAddresses(t, clid, plid) };
  });
  if (result.error) return fail(res, result.error);
  return res.json({ status: 'true', message: 'Address removed.', data: result.list });
}));

// auth (customer / member)
router.post('/api/CustomerSetDefaultAddress', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const plid = memberPlidOf(req);
  const scope = addressOwnerScope(clid, plid);
  const id = addressIdOf(req.p.AddressId);
  if (!id) return fail(res, 'Invalid address.');
  const result = await db.tx('shopping', async (t) => {
    const owned = await t.scalar(`select 1 from dbo.ims_customeraddress where id = @id and ${scope.where}`, { id, clid, plid });
    if (!owned) return { error: 'Address not found.' };
    await normaliseDefault(t, clid, id, plid);
    return { list: await listAddresses(t, clid, plid) };
  });
  if (result.error) return fail(res, result.error);
  return res.json({ status: 'true', message: 'Default address updated.', data: result.list });
}));

// Save customer's latest current GPS/selected location (for accurate local delivery ETA & nearby discovery)
let currentLocColumnsReady = null;
function ensureCurrentLocationColumns() {
  if (!currentLocColumnsReady) {
    currentLocColumnsReady = db.query(
      'shopping',
      `ALTER TABLE dbo.tbl_customerlogin
         ADD COLUMN IF NOT EXISTS last_latitude DOUBLE PRECISION,
         ADD COLUMN IF NOT EXISTS last_longitude DOUBLE PRECISION,
         ADD COLUMN IF NOT EXISTS last_pincode VARCHAR(10),
         ADD COLUMN IF NOT EXISTS last_city VARCHAR(120),
         ADD COLUMN IF NOT EXISTS last_location_updated_at TIMESTAMPTZ;`
    ).catch(() => { currentLocColumnsReady = null; });
  }
  return currentLocColumnsReady;
}

router.post('/api/customer/current-location', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  if (!clid) return fail(res, 'Customer session required.');
  const lat = Number(req.body?.latitude);
  const lng = Number(req.body?.longitude);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const pincode = String(req.body?.pincode || '').replace(/\D/g, '').slice(0, 6);
  const city = String(req.body?.city || '').trim().slice(0, 120);
  if (!hasCoords && pincode.length !== 6) {
    return fail(res, 'latitude/longitude or 6-digit pincode is required.');
  }
  await ensureCurrentLocationColumns();
  await db.exec(
    'shopping',
    `UPDATE dbo.tbl_customerlogin
        SET last_latitude = COALESCE(@lat, last_latitude),
            last_longitude = COALESCE(@lng, last_longitude),
            last_pincode = CASE WHEN @pin <> '' THEN @pin ELSE last_pincode END,
            last_city = CASE WHEN @city <> '' THEN @city ELSE last_city END,
            last_location_updated_at = NOW()
      WHERE clid = @clid`,
    { lat: hasCoords ? lat : null, lng: hasCoords ? lng : null, pin: pincode, city, clid }
  );
  return res.json({ status: 'true', message: 'Current location saved.' });
}));

// Register / refresh customer device FCM token for free push notifications
router.post('/api/customer/fcm-token', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  const fcmToken = String(req.body?.fcmToken || req.body?.token || '').trim();
  if (!clid) return fail(res, 'Customer session required.');
  if (!fcmToken) return fail(res, 'fcmToken is required.');
  const fcmPush = require('../lib/fcmPush');
  await fcmPush.ensureFcmColumns();
  await db.exec('shopping', 'UPDATE dbo.tbl_customerlogin SET fcm_token = @tok WHERE clid = @clid', { tok: fcmToken, clid });
  return res.json({ status: 'true', message: 'FCM token saved.' });
}));

// List customer in-app notifications (cashback, order updates, etc.)
router.get('/api/customer/notifications', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  if (!clid) return fail(res, 'Customer session required.');
  const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 40)));
  const fcmPush = require('../lib/fcmPush');
  await fcmPush.ensureFcmColumns();
  const [rows, unreadCount] = await Promise.all([
    db.query(
      'shopping',
      `SELECT id, type, title, body, data_json AS data, is_read AS "isRead", created_at AS "createdAt"
       FROM dbo.commerza_customer_notifications
       WHERE customer_clid = @clid
       ORDER BY created_at DESC, id DESC
       LIMIT @limit`,
      { clid, limit }
    ),
    db.scalar(
      'shopping',
      `SELECT COUNT(*)::int FROM dbo.commerza_customer_notifications
       WHERE customer_clid = @clid AND is_read = FALSE`,
      { clid }
    ),
  ]);
  return res.json({ status: 'true', unreadCount: Number(unreadCount || 0), data: rows });
}));

// Mark one or all customer notifications as read
router.post('/api/customer/notifications/read', customerAuth, asyncHandler(async (req, res) => {
  const clid = clidOf(req);
  if (!clid) return fail(res, 'Customer session required.');
  const id = Number(req.body?.id || 0);
  const fcmPush = require('../lib/fcmPush');
  await fcmPush.ensureFcmColumns();
  if (id > 0) {
    await db.exec(
      'shopping',
      `UPDATE dbo.commerza_customer_notifications SET is_read = TRUE WHERE id = @id AND customer_clid = @clid`,
      { id, clid }
    );
  } else {
    await db.exec(
      'shopping',
      `UPDATE dbo.commerza_customer_notifications SET is_read = TRUE WHERE customer_clid = @clid AND is_read = FALSE`,
      { clid }
    );
  }
  return res.json({ status: 'true', message: 'Notifications marked as read.' });
}));

module.exports = router;
