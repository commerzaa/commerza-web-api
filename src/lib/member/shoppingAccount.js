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
const crypto = require('crypto');
const { queryOne, query, exec, tx } = require('../../db');
const config = require('../../config');

const DID = parseInt(config.app.DID, 10) || 1;
const DEFAULT_CID = 96;

/** @returns {Promise<{ clid: number, loginid: string } | null>} */
async function findShoppingCustomer(plid) {
  const regno = Number(plid);
  if (!Number.isInteger(regno) || regno <= 0) return null;

  // 1. Direct member_regno link
  const direct = await queryOne('shopping', 'select clid, loginid from dbo.tbl_customerlogin where member_regno = @regno order by clid limit 1', { regno });
  if (direct) return { clid: Number(direct.clid), loginid: String(direct.loginid || '') };

  const m = await queryOne('affiliate', 'select username, mobile, emailid from member_master where regno = @plid limit 1', { plid: regno });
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
    if (rows.length === 1) {
      const clid = Number(rows[0].clid);
      await exec('shopping', 'update dbo.tbl_customerlogin set member_regno = @regno where clid = @clid and member_regno is null', { regno, clid }).catch(() => {});
      return { clid, loginid: String(rows[0].loginid || '') };
    }
  }
  return null;
}

/** Marks a member in affiliate.dbo.member_master as an active storefront customer. */
async function markMemberAsCustomer(plid) {
  const regno = Number(plid);
  if (!Number.isInteger(regno) || regno <= 0) return;
  await exec(
    'affiliate',
    'UPDATE dbo.member_master SET is_customer = true, customer_since = COALESCE(customer_since, NOW()) WHERE regno = @regno',
    { regno }
  );
}

async function uniqueCustomerCode(t, column, length) {
  for (let i = 0; i < 20; i++) {
    const n = String(crypto.randomInt(10 ** (length - 1), 10 ** length));
    const taken = await t.scalar(`select 1 from dbo.tbl_customerlogin where ${column} = @n limit 1`, { n });
    if (!taken) return n;
  }
  throw new Error(`Could not generate a unique ${column}`);
}

/**
 * Finds or creates the 1:1 shopping.dbo.tbl_customerlogin row for a member (`regno`).
 * Keeps existing shopping tables (addresses, orders, wallet, cashback) linked to the member.
 */
async function ensureShoppingCustomerForMember(plid, opts = {}) {
  const regno = Number(plid);
  if (!Number.isInteger(regno) || regno <= 0) return null;

  const existing = await findShoppingCustomer(regno);
  if (existing) return existing;

  const m = await queryOne(
    'affiliate',
    'select regno, loginid, username, fname, lname, mobile, emailid, cid from dbo.member_master where regno = @regno limit 1',
    { regno }
  );
  if (!m) return null;

  const ip = String(opts.ip || '').slice(0, 100);
  const fname = String(m.fname || m.username || m.loginid || 'Member').trim().slice(0, 100);
  const lname = String(m.lname || '').trim().slice(0, 100);
  const phone = String(m.mobile || '').trim().slice(0, 30);
  const email = String(m.emailid || '').trim().toLowerCase() || null;
  const username = String(m.username || m.loginid || phone || `m${regno}`).trim().slice(0, 100);
  const cid = Number(m.cid) || DEFAULT_CID;

  return tx('shopping', async (t) => {
    await t.exec('select pg_advisory_xact_lock(hashtext(@key))', { key: `member-customer-link:${regno}` });
    const recheck = await t.queryOne('select clid, loginid from dbo.tbl_customerlogin where member_regno = @regno order by clid limit 1', { regno });
    if (recheck) return { clid: Number(recheck.clid), loginid: String(recheck.loginid || '') };

    const loginid = await uniqueCustomerCode(t, 'loginid', 8);
    const referalcode = await uniqueCustomerCode(t, 'referalcode', 6);
    const row = await t.queryOne(
      `insert into dbo.tbl_customerlogin
         (loginid, userid, username, password, fname, lname, phone, emailid, active, isactive, doc,
          cid, currencysymbol, currency, ipaddress, did, referalcode, pmid, defaultlandingurl, usersource, member_regno)
       values
         (@loginid, @userid, @username, null, @fname, @lname, @phone, @email, 1, true, localtimestamp,
          @cid, 'Rs', 'INR', @ip, @did, @referalcode, 0, 1, 1, @regno)
       returning clid, loginid`,
      { loginid, userid: loginid, username, fname, lname, phone, email, cid, ip, did: DID, referalcode, regno }
    );
    await t.exec('update dbo.tbl_customerlogin set regno = clid where clid = @clid', { clid: row.clid });
    return { clid: Number(row.clid), loginid: String(row.loginid || '') };
  });
}

module.exports = { findShoppingCustomer, markMemberAsCustomer, ensureShoppingCustomerForMember };
