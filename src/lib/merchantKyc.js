'use strict';
/**
 * Real KYC status of partner shops, for admin lists: 'APPROVED' | 'REJECTED' | 'PENDING' | 'NOT_SUBMITTED'.
 *
 * A shop's KYC is its member's KYC (member_master / tbl_member_kyc_details in the affiliate database); the shop's own
 * commerza_shop_details.kyc_all_status is 'PENDING' by default and usually never changes. This is the same rule the
 * partner panel uses to allow adding products (kycStatusOf in modules/partnerApi.js), done for many shops at once.
 */
const db = require('../db');

const low = (v) => String(v || '').trim().toLowerCase();
const txt = (v) => String(v || '').trim();

/** Map of pmid -> status for the given shop ids. */
async function shopKycStatuses(pmids) {
  const ids = [...new Set((pmids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map();
  if (!ids.length) return out;

  const shops = await db.query('shopping',
    `SELECT m.pmid, d.kyc_all_status, d.pan_number, bt.member_regno, pl.loginid, pl.emailid, pl.phone
     FROM portal_master m
     LEFT JOIN commerza_shop_details d ON d.pmid = m.pmid
     LEFT JOIN commerza_partner_business_type bt ON bt.pmid = m.pmid
     LEFT JOIN LATERAL (SELECT loginid, emailid, phone FROM portal_login WHERE pmid = m.pmid ORDER BY plid ASC LIMIT 1) pl ON true
     WHERE m.pmid = ANY(@ids::bigint[])`, { ids });

  const uniq = (list) => [...new Set(list.filter(Boolean))];
  const regnos = uniq(shops.map((s) => Number(s.member_regno) || 0));
  const logins = uniq(shops.map((s) => low(s.loginid)));
  const emails = uniq(shops.map((s) => low(s.emailid)));
  const phones = uniq(shops.map((s) => txt(s.phone)));

  const members = await db.query('affiliate',
    `SELECT regno, loginid, emailid, mobile, kycstatus, panno, kycidnumber FROM dbo.member_master
     WHERE regno = ANY(@regnos::bigint[]) OR lower(COALESCE(loginid, '')) = ANY(@logins::text[])
        OR lower(COALESCE(emailid, '')) = ANY(@emails::text[]) OR COALESCE(mobile, '') = ANY(@phones::text[])`,
    { regnos, logins, emails, phones });
  const details = members.length
    ? await db.query('affiliate', 'SELECT regno, allstatus FROM dbo.tbl_member_kyc_details WHERE regno = ANY(@r::bigint[])',
      { r: members.map((m) => Number(m.regno)) })
    : [];

  const index = (key) => {
    const map = new Map();
    for (const m of members) { const k = key(m); if (k && !map.has(k)) map.set(k, m); }
    return map;
  };
  const byRegno = index((m) => Number(m.regno));
  const byLogin = index((m) => low(m.loginid));
  const byEmail = index((m) => low(m.emailid));
  const byPhone = index((m) => txt(m.mobile));
  const detailOf = new Map(details.map((d) => [Number(d.regno), d]));

  for (const s of shops) {
    const mm = byRegno.get(Number(s.member_regno)) || byLogin.get(low(s.loginid)) || byEmail.get(low(s.emailid)) || byPhone.get(txt(s.phone)) || null;
    const kycRow = mm ? detailOf.get(Number(mm.regno)) || null : null;
    const allSt = Number(kycRow?.allstatus || 0);
    let status = 'NOT_SUBMITTED';
    if (mm?.kycstatus === true || allSt === 1 || s.kyc_all_status === 'APPROVED') status = 'APPROVED';
    else if (allSt === 2 || allSt === 3 || s.kyc_all_status === 'REJECTED') status = 'REJECTED';
    else if (kycRow || (txt(mm?.panno) && txt(mm?.kycidnumber))) status = 'PENDING';
    else if (s.kyc_all_status === 'PENDING' && txt(s.pan_number)) status = 'PENDING';
    out.set(Number(s.pmid), status);
  }
  return out;
}

module.exports = { shopKycStatuses };
