'use strict';
/**
 * Member transaction password check (MEMBER_LOGIN.TPASSWORD).
 *
 * TPASSWORD holds the Encryptword value of the password, as UTF-8 bytes (the format member sign-up and
 * database/seed_member_demo.sql write; see database/member_login_procs.sql). At sign-up it is the login password.
 * The legacy member panel collected a transaction password on money actions but never checked it.
 */
const { queryOne } = require('../../db');
const { Encryptword } = require('../../utils/crypto');

/** @returns {Promise<{ ok: boolean, message: string }>} */
async function checkTransactionPassword(regno, password) {
  const entered = password === undefined || password === null ? '' : String(password);
  if (entered.trim() === '') return { ok: false, message: 'Please enter your transaction password.' };
  const row = await queryOne('affiliate',
    'select cmz_member_password_text(tpassword) as tpw from member_login where regno = @regno and coalesce(status::int, 0) = 1 limit 1',
    { regno: Number(regno) });
  if (!row || row.tpw === null || row.tpw === undefined || row.tpw === '') {
    return { ok: false, message: 'No transaction password is set for this account. Please contact support.' };
  }
  return Encryptword(entered) === row.tpw
    ? { ok: true, message: '' }
    : { ok: false, message: 'Invalid transaction password.' };
}

module.exports = { checkTransactionPassword };
