'use strict';
const db = require('../db');

/**
 * Referral commission on package purchases (Partner / Seller, Town Franchise and Prime Seller packages).
 *
 * Every package carries referral_commission_type ('percent' | 'amount') and referral_commission_value. They are
 * required when the package is created and cannot be changed afterwards, so what a referrer earns for a package
 * never changes under existing customers. (A package created before this existed can have it set once.)
 *
 * Not to be confused with commerza_franchise_packages.commission_rate, the franchise's share of freight on orders.
 */

const COMMISSION_TYPES = ['percent', 'amount'];

/** Reads and checks the commission from a create body: { type, value } or { error }. */
function readReferralCommission(body) {
  const type = String(body?.referralCommissionType ?? '').trim().toLowerCase();
  const raw = body?.referralCommissionValue;
  if (!COMMISSION_TYPES.includes(type)) return { error: 'Select the referral commission type: percentage or amount' };
  if (raw === undefined || raw === null || String(raw).trim() === '') return { error: 'Referral commission is required' };
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return { error: 'Referral commission must be 0 or more' };
  if (type === 'percent' && value > 100) return { error: 'Referral commission cannot be more than 100%' };
  if (type === 'amount' && value > 10000000) return { error: 'Referral commission amount is too large' };
  return { type, value: Math.round(value * 100) / 100 };
}

/**
 * For an update: the commission to store, or an error. Once a package has a commission it is locked; sending
 * the same values back is fine. A package without one (created before this existed) may get it set once.
 * Returns { type, value } to write, {} to leave as is, or { error }.
 */
function referralCommissionUpdate(current, body) {
  const sent = body && (body.referralCommissionType !== undefined || body.referralCommissionValue !== undefined);
  if (!sent) return {};
  const next = readReferralCommission(body);
  if (next.error) return next;
  if (current.referral_commission_type) {
    const same = current.referral_commission_type === next.type
      && Number(current.referral_commission_value) === next.value;
    return same ? {} : { error: 'Referral commission cannot be changed after the package is created' };
  }
  return next;
}

/** Calculates commission from the regular list-price basis, capped at the amount actually collected. */
function commissionAmount(type, value, amountPaid, commissionBaseAmount = amountPaid) {
  const paid = Math.max(0, Number(amountPaid) || 0);
  const base = Math.max(0, Number(commissionBaseAmount) || 0);
  const v = Math.max(0, Number(value) || 0);
  const raw = type === 'percent' ? (base * v) / 100 : type === 'amount' ? v : 0;
  return Math.round(Math.min(raw, paid) * 100) / 100;
}

// ---- Paying the commission ----------------------------------------------------------------------------------
//
// Who is paid, for one purchase:
//   1. A partner who joined through a shop referral code (portal_login.intro_plid): the referring shop, into its
//      partner income wallet (commerza_partner_wallet_tx, category 'referral_bonus'), same DB as the purchase.
//   2. Anyone else: the buyer's sponsor member (affiliate member_master.introregno), into the member income
//      wallet (member_performance.availablecommissionwallet), with a 'Direct Referral' row in directincomes, the
//      same way usp_allsubscriptionmaster pays a direct referral bonus. Shown and withdrawable on the member portal.
//
// dbo.commerza_referral_commissions holds one row per purchase (UNIQUE source + purchase_id), so a purchase is
// never paid twice. The member wallet is in another database: its credit is keyed by directincomes.opid, so
// re-running after a crash between the two databases cannot credit twice either.

const SOURCES = { partner: 'Partner package', town_franchise: 'Town Franchise package', prime_seller: 'Prime Seller package' };
/** Short source codes for directincomes.opid (varchar 30). */
const OPID_CODES = { partner: 'PT', town_franchise: 'TF', prime_seller: 'PS' };

/**
 * Member regno behind a partner (pmid). A member can have several shops (one per business type) and only the first
 * one's login id is the affiliate id, so the shop link table is read first; then portal_login.loginid ->
 * affiliate member_master (older shops). 0 when none.
 */
async function memberRegnoForPartner(pmid) {
  const linked = await db.scalar('shopping', 'SELECT member_regno FROM dbo.commerza_partner_business_type WHERE pmid = @pmid', { pmid })
    .catch(() => null);
  if (Number(linked) > 0) return Number(linked);
  const pl = await db.queryOne('shopping', 'SELECT loginid, username FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1', { pmid });
  const ids = [pl?.loginid, pl?.username].map((v) => String(v || '').trim()).filter(Boolean);
  if (!ids.length) return 0;
  const mm = await db.queryOne(
    'affiliate',
    `SELECT regno FROM member_master
     WHERE lower(COALESCE(loginid, '')) = ANY(@ids) OR lower(COALESCE(username, '')) = ANY(@ids)
        OR ('CO' || regno::text) = ANY(@upper)
     ORDER BY regno LIMIT 1`,
    { ids: ids.map((v) => v.toLowerCase()), upper: ids.map((v) => v.toUpperCase()) }
  ).catch(() => null);
  return Number(mm?.regno || 0);
}

/** The shop that referred a partner through its referral code, or 0. */
async function referringShop(runner, pmid) {
  const row = await runner.queryOne(
    `SELECT r.pmid FROM portal_login b JOIN portal_login r ON r.plid = b.intro_plid
     WHERE b.pmid = @pmid ORDER BY b.plid ASC LIMIT 1`,
    { pmid }
  );
  const ref = Number(row?.pmid || 0);
  return ref && ref !== Number(pmid) ? ref : 0;
}

const shoppingRunner = {
  queryOne: (sql, p) => db.queryOne('shopping', sql, p),
  exec: (sql, p) => db.exec('shopping', sql, p),
};

/** Claims the ledger row for a purchase. Returns its id, or null when this purchase was already handled. */
async function claim(runner, entry) {
  const row = await runner.queryOne(
    `INSERT INTO dbo.commerza_referral_commissions
       (source, purchase_id, buyer_pmid, buyer_regno, package_id, package_name, amount_paid,
         commission_base_amount, commission_type, commission_value, commission_amount,
         referrer_kind, referrer_pmid, referrer_regno, status, note)
     VALUES (@source, @purchaseId, @buyerPmid, @buyerRegno, @packageId, @packageName, @amountPaid,
         @commissionBaseAmount, @type, @value, @amount, @kind, @refPmid, @refRegno, @status, @note)
     ON CONFLICT (source, purchase_id) DO NOTHING
     RETURNING id`,
    {
      source: entry.source, purchaseId: entry.purchaseId, buyerPmid: entry.buyerPmid || null,
      buyerRegno: entry.buyerRegno || null, packageId: entry.packageId || null, packageName: entry.packageName || '',
      amountPaid: entry.amountPaid, commissionBaseAmount: entry.commissionBaseAmount,
      type: entry.type || null, value: entry.value ?? null, amount: entry.amount,
      kind: entry.kind || null, refPmid: entry.refPmid || null, refRegno: entry.refRegno || null,
      status: entry.status, note: entry.note || '',
    }
  );
  return row ? Number(row.id) : null;
}

/** Credits a sponsor member's income wallet once per opid (affiliate DB, one transaction). */
async function creditMemberWallet({ opid, buyerRegno, sponsorRegno, amountPaid, commission, packageName }) {
  return db.tx('affiliate', async (t) => {
    await t.exec("SELECT pg_advisory_xact_lock(hashtext('directincomes_diid'))");
    if (await t.scalar('SELECT 1 FROM directincomes WHERE opid = @opid LIMIT 1', { opid })) return 'already';
    const buyer = await t.queryOne(
      "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS login FROM member_master WHERE regno = @r",
      { r: buyerRegno }
    );
    const sponsor = await t.queryOne(
      "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS login FROM member_master WHERE regno = @r",
      { r: sponsorRegno }
    );
    const updated = await t.exec(
      `UPDATE member_performance
       SET referralincome = COALESCE(referralincome, 0) + @c,
           availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @c,
           totalincome = COALESCE(totalincome, 0) + @c,
           currentincome = COALESCE(currentincome, 0) + @c
       WHERE regno = @r`,
      { r: sponsorRegno, c: commission }
    );
    if (!updated) {
      await t.exec(
        `INSERT INTO member_performance (regno, referralincome, availablecommissionwallet, totalincome, currentincome)
         VALUES (@r, @c, @c, @c, @c)`,
        { r: sponsorRegno, c: commission }
      );
    }
    const diid = Number(await t.scalar('SELECT COALESCE(MAX(diid), 0) + 1 FROM directincomes'));
    await t.exec(
      `INSERT INTO directincomes
         (diid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip,
          kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, incometype)
       VALUES
         (@diid, @opid, @from, @to, @amt, @c, 1, 'Direct Referral', NOW(), @remark, 0, true, true, false,
          @amt, @per, 0, 0, 0, 0, 1, 1)`,
      {
        // directincomes limits: opid/fromid/toid varchar(30), remark varchar(75)
        diid, opid, from: String(buyer?.login || '').slice(0, 30), to: String(sponsor?.login || '').slice(0, 30),
        amt: amountPaid, c: commission,
        per: amountPaid > 0 ? Math.round((commission / amountPaid) * 10000) / 100 : 0,
        remark: `Referral commission: ${packageName}`.slice(0, 75),
      }
    );
    return 'credited';
  });
}

/**
 * Pays the referral commission for one package purchase. Never throws: a purchase is complete whether or not the
 * commission could be paid; the outcome is in dbo.commerza_referral_commissions (status credited / no_referrer /
 * zero / failed). Pass `t` (a shopping-DB transaction) to pay a referring shop inside the purchase transaction.
 *
 * @param {object} p  source: 'partner' | 'town_franchise' | 'prime_seller'; purchaseId; buyerPmid (partners) or
 *                    buyerRegno (members); package: { id, name, referral_commission_type, referral_commission_value };
 *                    amountPaid: collected amount; commissionBaseAmount: list price (or list-price upgrade difference).
 */
async function payReferralCommission(p, t = null) {
  const runner = t || shoppingRunner;
  const pkg = p.package || {};
  const type = pkg.referral_commission_type || null;
  const value = pkg.referral_commission_value == null ? null : Number(pkg.referral_commission_value);
  const amountPaid = Math.round(Math.max(0, Number(p.amountPaid) || 0) * 100) / 100;
  const commissionBaseAmount = Math.round(Math.max(0, Number(p.commissionBaseAmount ?? p.amountPaid) || 0) * 100) / 100;
  const amount = type ? commissionAmount(type, value, amountPaid, commissionBaseAmount) : 0;
  const base = {
    source: p.source, purchaseId: p.purchaseId, buyerPmid: p.buyerPmid, buyerRegno: p.buyerRegno,
    packageId: pkg.id, packageName: pkg.name, amountPaid, commissionBaseAmount, type, value, amount,
  };
  try {
    // 1. Referred by a shop: pay the shop in the shopping DB (inside the purchase transaction when given).
    const refPmid = p.buyerPmid ? await referringShop(runner, p.buyerPmid) : 0;
    if (refPmid) {
      if (!(amount > 0)) return await claim(runner, { ...base, kind: 'partner', refPmid, status: 'zero', note: type ? '' : 'Package has no referral commission' });
      const id = await claim(runner, { ...base, kind: 'partner', refPmid, status: 'credited' });
      if (id) {
        await runner.exec(
          `INSERT INTO commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, source_pmid, description, status)
           VALUES (@refPmid, 'income', 'credit', 'referral_bonus', @amount, @srcPmid, @desc, 'completed')`,
          { refPmid, amount, srcPmid: p.buyerPmid, desc: `Referral commission for ${pkg.name} (Shop #${p.buyerPmid})` }
        );
        await runner.exec('UPDATE dbo.commerza_referral_commissions SET credited_at = NOW() WHERE id = @id', { id });
      }
      return id;
    }

    // 2. Otherwise the buyer's sponsor member. Member wallet is in the affiliate DB: never inside `t`.
    if (t) return null; // caller pays the member path after its transaction commits
    const buyerRegno = Number(p.buyerRegno || 0) || (p.buyerPmid ? await memberRegnoForPartner(p.buyerPmid) : 0);
    // Sponsor: member_master.introregno, else the older sponserid (sponsor's loginid), as the old
    // USP_ALLSUBSCRIPTIONMASTER resolved it.
    const sponsor = buyerRegno
      ? await db.queryOne(
        'affiliate',
        `SELECT COALESCE(NULLIF(mm.introregno, 0), sp.regno, 0) AS sponsor
         FROM member_master mm
         LEFT JOIN member_master sp ON COALESCE(mm.introregno, 0) = 0 AND COALESCE(mm.sponserid, '') <> ''
                                   AND lower(sp.loginid) = lower(mm.sponserid)
         WHERE mm.regno = @r LIMIT 1`,
        { r: buyerRegno }
      )
      : null;
    const sponsorRegno = Number(sponsor?.sponsor || 0);
    const entry = { ...base, buyerRegno: buyerRegno || null, kind: 'member', refRegno: sponsorRegno || null };
    if (!sponsorRegno || sponsorRegno === buyerRegno) {
      return await claim(runner, { ...entry, status: 'no_referrer', note: buyerRegno ? 'Buyer has no sponsor' : 'Buyer is not linked to a member' });
    }
    if (!(amount > 0)) return await claim(runner, { ...entry, status: 'zero', note: type ? '' : 'Package has no referral commission' });
    let id = await claim(runner, { ...entry, status: 'pending' });
    if (!id) {
      const existing = await runner.queryOne(
        'SELECT id, status FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @purchaseId',
        { source: p.source, purchaseId: p.purchaseId }
      );
      if (!existing || !['pending', 'failed'].includes(String(existing.status))) return null;
      id = Number(existing.id);
      await runner.exec(
        `UPDATE dbo.commerza_referral_commissions
         SET amount_paid = @amountPaid, commission_base_amount = @commissionBaseAmount,
             commission_type = @type, commission_value = @value, commission_amount = @amount
         WHERE id = @id AND status IN ('pending', 'failed')`,
        { id, amountPaid, commissionBaseAmount, type, value, amount }
      );
    }
    try {
      await creditMemberWallet({
        opid: `CMZ-${OPID_CODES[p.source] || 'XX'}-${p.purchaseId}`, buyerRegno, sponsorRegno, amountPaid, commission: amount,
        packageName: `${pkg.name} (${SOURCES[p.source] || p.source})`,
      });
      await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'credited', credited_at = NOW() WHERE id = @id", { id });
    } catch (e) {
      await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'failed', note = @note WHERE id = @id", { id, note: String(e.message || e).slice(0, 300) }).catch(() => {});
      console.error('[referral-commission] member credit failed', p.source, p.purchaseId, e.message);
    }
    return id;
  } catch (e) {
    console.error('[referral-commission]', p.source, p.purchaseId, e.message);
    if (t) throw e; // inside the purchase transaction: let it roll back rather than half-write
    return null;
  }
}

module.exports = {
  COMMISSION_TYPES, readReferralCommission, referralCommissionUpdate, commissionAmount, payReferralCommission,
};
