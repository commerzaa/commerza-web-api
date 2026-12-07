'use strict';
/**
 * Central SMS service (India, DLT registered). Every OTP SMS from every Commerzaa site goes out through here.
 *
 * DLT (TRAI) rules: an SMS is delivered only when it is sent with a registered header (sender ID) and its text matches
 * a registered template exactly, with only the {#var#} parts changed. So OTPs are never sent as free text: they are
 * always built from the OTP template below, whatever wording the calling code had.
 *
 *   Header (sender ID)  COMZAA                provider: Draft4SMS (text.draft4sms.com), Transactional route
 *   Templates (sendTemplate key, DLT template ID, text):
 *     OTP           1277178981544925271  {#number#} This is your Commerzaa verification OTP. It is valid for 2 minutes.
 *     DELIVERY_OTP  1277179014337190608  Your Commerzaa delivery OTP is {#number#} . Please share it with the delivery
 *                                        partner only after receiving your order Thanks
 *     DELIVERED     1277179014491557269  Your Commerzaa order {#alphanumeric#} has been delivered successfully. Thank
 *                                        you for shopping with Commerzaa.
 *   A new message needs its template approved on DLT and added to the provider panel first, then to TEMPLATES below.
 *
 * .env (see .env.example):
 *   SMS_API_URL      the provider's send URL, with placeholders (values are URL-encoded):
 *                      {mobile}      10-digit number          {mobile91}  91 + 10 digits
 *                      {message}     the full SMS text        {otp}       the code alone
 *                      {sender}      SMS_SENDER_ID            {templateid} DLT template ID
 *                      {entityid}    SMS_DLT_ENTITY_ID (Principal Entity ID)
 *   SMS_API_METHOD   GET (default) or POST
 *   SMS_API_BODY     POST body with the same placeholders. Starts with { -> sent as JSON (values JSON-escaped),
 *                    otherwise as application/x-www-form-urlencoded (values URL-encoded)
 *   SMS_API_HEADERS  extra headers as JSON, e.g. {"authorization":"<api key>"}
 *   SMS_API_SUCCESS  optional text the provider's response must contain for the send to count as successful
 *   SMS_SENDER_ID, SMS_DLT_ENTITY_ID, SMS_OTP_TEMPLATE_ID, SMS_OTP_TEMPLATE  (defaults: the registered values above)
 *
 * Exports:
 *   isConfigured(): boolean
 *   OTP_VALID_MINUTES                      2: the validity the template text promises; OTPs sent by SMS must expire then
 *   normaliseMobile(v): '9876543210' | ''  accepts +91 / 91 / 0 prefixes, spaces and dashes
 *   otpMessage(otp): string                the exact template text for this code
 *   sendOtpSms(mobile, otp): Promise<{ ok: true, response }>   throws on failure
 *   sendTemplate(mobile, key, values): Promise<...>   key from TEMPLATES, values fill the {#var#} parts in order
 *   sendSms(mobile, message, { templateId, otp }): Promise<...>  low level; message must match a DLT template
 *   extractOtp(text): string | null        the code inside a legacy free-text OTP message (src/lib/smsLegacyBridge.js)
 */
const axios = require('axios');

const env = process.env;
const API_URL = String(env.SMS_API_URL || '').trim();
const API_METHOD = String(env.SMS_API_METHOD || 'GET').trim().toUpperCase();
const API_BODY = String(env.SMS_API_BODY || '').trim();
const API_SUCCESS = String(env.SMS_API_SUCCESS || '').trim();
const SENDER_ID = String(env.SMS_SENDER_ID || 'COMZAA').trim();
const ENTITY_ID = String(env.SMS_DLT_ENTITY_ID || '').trim();
const OTP_TEMPLATE_ID = String(env.SMS_OTP_TEMPLATE_ID || '1277178981544925271').trim();
const DEFAULT_OTP_TEMPLATE = '{#number#} This is your Commerzaa verification OTP. It is valid for 2 minutes.';
// an unquoted value in .env is cut at the first # (dotenv comment), which would leave no {#number#}: fall back then
const OTP_TEMPLATE = String(env.SMS_OTP_TEMPLATE || '').includes('{#number#}') ? String(env.SMS_OTP_TEMPLATE).trim() : DEFAULT_OTP_TEMPLATE;
const OTP_VALID_MINUTES = 2;

let API_HEADERS = {};
try {
  API_HEADERS = env.SMS_API_HEADERS ? JSON.parse(env.SMS_API_HEADERS) : {};
} catch {
  console.error('[sms] SMS_API_HEADERS is not valid JSON; ignored.');
}

// SMS_ENABLED=false switches all SMS sending off (OTP login then works like before: dummy OTP in the response outside production)
const ENABLED = String(env.SMS_ENABLED || 'true').trim().toLowerCase() !== 'false';

function isConfigured() {
  return ENABLED && Boolean(API_URL);
}

function normaliseMobile(v) {
  let d = String(v === undefined || v === null ? '' : v).replace(/[\s\-()]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : '';
}

function otpMessage(otp) {
  return OTP_TEMPLATE.replace('{#number#}', String(otp));
}

// Registered DLT templates. The text must stay exactly as approved (spaces and punctuation included).
const TEMPLATES = {
  OTP: { id: OTP_TEMPLATE_ID, text: OTP_TEMPLATE },
  DELIVERY_OTP: {
    id: '1277179014337190608',
    text: 'Your Commerzaa delivery OTP is {#number#} . Please share it with the delivery partner only after receiving your order Thanks',
  },
  DELIVERED: {
    id: '1277179014491557269',
    text: 'Your Commerzaa order {#alphanumeric#} has been delivered successfully. Thank you for shopping with Commerzaa.',
  },
};

const mask = (mobile) => `${mobile.slice(0, 2)}******${mobile.slice(-2)}`;

/** Replaces {name} placeholders; `encode` escapes each value for where it lands (URL, form or JSON). */
function fill(template, values, encode) {
  return template.replace(/\{(\w+)\}/g, (all, key) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(values, k) ? encode(values[k]) : all;
  });
}
const jsonEscape = (v) => JSON.stringify(String(v)).slice(1, -1);

async function sendSms(mobileInput, message, { templateId = '', otp = '' } = {}) {
  if (!isConfigured()) throw new Error('SMS is not configured: set SMS_API_URL in .env');
  const mobile = normaliseMobile(mobileInput);
  if (!mobile) throw new Error('Invalid mobile number');
  const values = {
    mobile, mobile91: `91${mobile}`, message, otp, sender: SENDER_ID, templateid: templateId, entityid: ENTITY_ID,
  };
  const url = fill(API_URL, values, encodeURIComponent);
  const request = {
    method: API_METHOD,
    url,
    headers: { ...API_HEADERS },
    timeout: 15000,
    family: 4, // like the mailer: IPv6 attempts hang on networks without working IPv6
    responseType: 'text',
    transformResponse: [(d) => d],
    validateStatus: () => true,
  };
  if (API_METHOD !== 'GET' && API_BODY) {
    if (API_BODY.startsWith('{')) {
      request.data = fill(API_BODY, values, jsonEscape);
      request.headers['content-type'] = request.headers['content-type'] || 'application/json';
    } else {
      request.data = fill(API_BODY, values, encodeURIComponent);
      request.headers['content-type'] = request.headers['content-type'] || 'application/x-www-form-urlencoded';
    }
  }

  const res = await axios(request);
  const text = String(res.data === undefined || res.data === null ? '' : res.data);
  const ok = res.status >= 200 && res.status < 300 && (!API_SUCCESS || text.toLowerCase().includes(API_SUCCESS.toLowerCase()));
  if (!ok) {
    console.error(`[sms] send to ${mask(mobile)} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    throw new Error('SMS provider rejected the message');
  }
  return { ok: true, response: text.slice(0, 500) };
}

function sendOtpSms(mobile, otp) {
  const code = String(otp || '').trim();
  if (!/^\d{4,8}$/.test(code)) return Promise.reject(new Error('OTP must be 4 to 8 digits'));
  return sendSms(mobile, otpMessage(code), { templateId: OTP_TEMPLATE_ID, otp: code });
}

/** Sends a registered template; `values` replace its {#...#} variables in order. */
function sendTemplate(mobile, key, values = []) {
  const t = TEMPLATES[key];
  if (!t) return Promise.reject(new Error(`Unknown SMS template ${key}`));
  let i = 0;
  const message = t.text.replace(/\{#\w+#\}/g, () => {
    const v = values[i];
    i += 1;
    return String(v === undefined || v === null ? '' : v).slice(0, 30); // DLT variables hold at most 30 characters
  });
  return sendSms(mobile, message, { templateId: t.id, otp: key.endsWith('OTP') ? String(values[0] || '') : '' });
}

/**
 * Finds the code in a legacy OTP text such as "Dear X,Use this One Time Password 123456 Verify your Mobile..." or
 * "Dear X your otp is:4821". Only texts that clearly talk about an OTP / verification code count; null otherwise.
 */
function extractOtp(text) {
  const t = String(text || '');
  if (!/\b(otp|one\s*time\s*password|verification\s*code|verify|vcode)\b/i.test(t)) return null;
  const after = t.match(/(?:otp|one\s*time\s*password|verification\s*code|code)\D{0,40}?\b(\d{4,8})\b/i);
  if (after) return after[1];
  const before = t.match(/\b(\d{4,8})\b\D{0,40}?(?:is\s+your|otp|one\s*time\s*password)/i);
  return before ? before[1] : null;
}

module.exports = {
  isConfigured, OTP_VALID_MINUTES, TEMPLATES, normaliseMobile, otpMessage, sendSms, sendOtpSms, sendTemplate, extractOtp,
  SENDER_ID, OTP_TEMPLATE_ID,
};
