'use strict';
/**
 * Routes the OTP messages of the legacy (ported C#) code through the DLT-registered OTP template (src/lib/sms.js).
 *
 * The legacy flows (withdrawals, password changes, top-ups, admin settings, mobile verification, ...) build free text
 * such as "Dear X your otp is:4821" and call SendSMSWithAPI / SendMsgOnMobile / ... in the namespace UtilityClass
 * libraries, which post it to gateway URLs stored in the database. Carriers drop that text because it does not match
 * any DLT template. Once SMS_API_URL is set, this bridge wraps those functions:
 *   - text that contains an OTP  -> the code is sent with the registered OTP template, via sms.sendOtpSms
 *   - any other text (notices)   -> unchanged: the legacy function runs as before (it needs its own DLT template)
 * The return value keeps the legacy shape ('SMS Sent Successfully' / 'SMS Sending Fail', or 1 / 0).
 *
 * SMS_FORCE_GATEWAY=false turns the bridge off. Loaded once from src/app.js, before any route module.
 */
const sms = require('./sms');

const ENABLED = String(process.env.SMS_FORCE_GATEWAY || 'true').toLowerCase() !== 'false';
const WRAPPED = Symbol('smsLegacyBridge');

const LIBS = ['./UtilityClass', './admin/UtilityClass', './member/UtilityClass', './franchise/UtilityClass',
  './merchant/UtilityClass', './portal/UtilityClass', './gateway/UtilityClass'];
// legacy senders whose (mobile, message, ...) arguments come first; *OnMobile / *ToMobile return 1 / 0, the others text
const STRING_RESULT = ['SendSMSWithAPI', 'SendSMSWithAPIz', 'SendSMSWithAPINew', 'SendSMSWithAPIG', 'SendSMSWithAPIRegistration'];
const NUMBER_RESULT = ['SendMsgOnMobile', 'SendSMSOnMobile', 'SendMsgToMobile'];

function wrap(lib, name, numeric) {
  const original = lib[name];
  if (typeof original !== 'function' || original[WRAPPED]) return false;
  const ok = numeric ? 1 : 'SMS Sent Successfully';
  const bad = numeric ? 0 : 'SMS Sending Fail';
  const wrapped = async function bridgedSms(mobile, message, ...rest) {
    const otp = sms.isConfigured() ? sms.extractOtp(message) : null;
    if (!otp) return original.call(this, mobile, message, ...rest);
    try {
      await sms.sendOtpSms(mobile, otp);
      return ok;
    } catch (e) {
      console.error(`[sms] legacy ${name} OTP send failed:`, e.message);
      return bad;
    }
  };
  wrapped[WRAPPED] = true;
  lib[name] = wrapped;
  return true;
}

function install() {
  if (!ENABLED) return 0;
  let count = 0;
  for (const path of LIBS) {
    let lib;
    try {
      lib = require(path);
    } catch (e) {
      console.error(`[sms] could not load ${path} for the OTP bridge:`, e.message);
      continue;
    }
    for (const n of STRING_RESULT) if (wrap(lib, n, false)) count += 1;
    for (const n of NUMBER_RESULT) if (wrap(lib, n, true)) count += 1;
  }
  return count;
}

module.exports = { install, extractOtp: sms.extractOtp };
