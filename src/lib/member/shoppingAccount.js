'use strict';
/**
 * The shopping customer account (db_shopping TBL_CUSTOMERLOGIN) of a member (db_affiliate MEMBER_MASTER).
 *
 * Legacy matched the two only by identical user name. Members who signed up with an e-mail as user name, but shop with
 * their mobile number as user name, were never linked. The account is found by, in order:
 *   1. the same user name (legacy rule),
 *   2. the member's mobile number (TBL_CUSTOMERLOGIN.PHONE, or a user name equal to it),
 *   3. the member's e-mail (TBL_CUSTOMERLOGIN.EMAILID / CPER_EMAILID),
 * and a step only counts when it matches exactly one account, so a shared number or address never links someone else's
 * account.
 */
const { queryOne, query } = require('../../db');

/** @returns {Promise<{ clid: number, loginid: string } | null>} */
async function findShoppingCustomer(plid) {
  const m = await queryOne('affiliate', 'select username, mobile, emailid from member_master where regno = @plid limit 1', { plid: Number(plid) });
  if (!m) return null;
  const username = String(m.username || '').trim();
  const mobile = String(m.mobile || '').trim();
  const email = String(m.emailid || '').trim().toLowerCase();

  const attempts = [];
  if (username) attempts.push(['select clid, loginid from dbo.tbl_customerlogin where username = @v', username]);
  if (mobile) attempts.push(['select clid, loginid from dbo.tbl_customerlogin where phone = @v or username = @v', mobile]);
  if (email) attempts.push(['select clid, loginid from dbo.tbl_customerlogin where lower(emailid) = @v or lower(cper_emailid) = @v', email]);

  for (const [sql, v] of attempts) {
    const rows = await query('shopping', `${sql} limit 2`, { v });
    if (rows.length === 1) return { clid: Number(rows[0].clid), loginid: String(rows[0].loginid || '') };
  }
  return null;
}

module.exports = { findShoppingCustomer };
