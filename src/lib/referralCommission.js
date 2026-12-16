'use strict';
const db = require('../db');
const { ensureShoppingCustomerForMember } = require('./member/shoppingAccount');
const { processBinaryPairMatching } = require('./binaryPairMatching');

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

/** Reads an optional commission/cashback pair from a body: { type, value } or { error }. */
function readOptionalCommission(body, typeKey, valueKey, label) {
  const rawType = body?.[typeKey];
  const rawVal = body?.[valueKey];
  const hasType = rawType !== undefined && rawType !== null && String(rawType).trim() !== '';
  const hasVal = rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== '';
  if (!hasType && !hasVal) return { type: null, value: null };
  const type = String(rawType ?? '').trim().toLowerCase();
  if (!COMMISSION_TYPES.includes(type)) return { error: `Select the ${label} type: percentage or amount` };
  if (!hasVal) return { error: `${label} value is required` };
  const value = Number(rawVal);
  if (!Number.isFinite(value) || value < 0) return { error: `${label} must be 0 or more` };
  if (type === 'percent' && value > 100) return { error: `${label} cannot be more than 100%` };
  if (type === 'amount' && value > 10000000) return { error: `${label} amount is too large` };
  return { type, value: Math.round(value * 100) / 100 };
}

/** Reads Direct, Generation, and Buyer Cashback fields from a create/update body. */
function readPackageCommissions(body) {
  const direct = readReferralCommission(body);
  if (direct.error) return direct;
  const generation = readOptionalCommission(body, 'generationCommissionType', 'generationCommissionValue', 'Generation commission');
  if (generation.error) return generation;
  const cashback = readOptionalCommission(body, 'buyerCashbackType', 'buyerCashbackValue', 'Buyer cashback');
  if (cashback.error) return cashback;
  return {
    type: direct.type,
    value: direct.value,
    generationType: generation.type,
    generationValue: generation.value,
    cashbackType: cashback.type,
    cashbackValue: cashback.value,
  };
}

/**
 * For an update: the commission to store, or an error. Once a package has a referral commission it is locked;
 * sending the same values back is fine. Generation commission and buyer cashback can be updated anytime.
 */
function referralCommissionUpdate(current, body) {
  const out = {};
  const sentDirect = body && (body.referralCommissionType !== undefined || body.referralCommissionValue !== undefined);
  if (sentDirect) {
    const next = readReferralCommission(body);
    if (next.error) return next;
    if (current.referral_commission_type) {
      const same = current.referral_commission_type === next.type
        && Number(current.referral_commission_value) === next.value;
      if (!same) return { error: 'Referral commission cannot be changed after the package is created' };
    } else {
      out.type = next.type;
      out.value = next.value;
    }
  }
  const sentGen = body && (body.generationCommissionType !== undefined || body.generationCommissionValue !== undefined);
  if (sentGen) {
    const gen = readOptionalCommission(body, 'generationCommissionType', 'generationCommissionValue', 'Generation commission');
    if (gen.error) return gen;
    out.generationType = gen.type;
    out.generationValue = gen.value;
  }
  const sentCb = body && (body.buyerCashbackType !== undefined || body.buyerCashbackValue !== undefined);
  if (sentCb) {
    const cb = readOptionalCommission(body, 'buyerCashbackType', 'buyerCashbackValue', 'Buyer cashback');
    if (cb.error) return cb;
    out.cashbackType = cb.type;
    out.cashbackValue = cb.value;
  }
  return out;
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

/** Claims a ledger row for a purchase + level. Returns its id, or null when already handled. */
async function claim(runner, entry) {
  const level = Number.isInteger(entry.level) ? entry.level : 0;
  const row = await runner.queryOne(
    `INSERT INTO dbo.commerza_referral_commissions
       (source, purchase_id, level, buyer_pmid, buyer_regno, package_id, package_name, amount_paid,
         commission_base_amount, commission_type, commission_value, commission_amount,
         referrer_kind, referrer_pmid, referrer_regno, status, note)
     VALUES (@source, @purchaseId, @level, @buyerPmid, @buyerRegno, @packageId, @packageName, @amountPaid,
         @commissionBaseAmount, @type, @value, @amount, @kind, @refPmid, @refRegno, @status, @note)
     ON CONFLICT (source, purchase_id, level) DO NOTHING
     RETURNING id`,
    {
      source: entry.source, purchaseId: entry.purchaseId, level, buyerPmid: entry.buyerPmid || null,
      buyerRegno: entry.buyerRegno || null, packageId: entry.packageId || null, packageName: entry.packageName || '',
      amountPaid: entry.amountPaid, commissionBaseAmount: entry.commissionBaseAmount,
      type: entry.type || null, value: entry.value ?? null, amount: entry.amount,
      kind: entry.kind || null, refPmid: entry.refPmid || null, refRegno: entry.refRegno || null,
      status: entry.status, note: entry.note || '',
    }
  );
  return row ? Number(row.id) : null;
}

/** Credits a direct member's income wallet once per opid (affiliate DB, one transaction). */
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
       SET directincome = COALESCE(directincome, 0) + @c,
           referralincome = COALESCE(referralincome, 0) + @c,
           availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @c,
           totalincome = COALESCE(totalincome, 0) + @c,
           currentincome = COALESCE(currentincome, 0) + @c
       WHERE regno = @r`,
      { r: sponsorRegno, c: commission }
    );
    if (!updated) {
      await t.exec(
        `INSERT INTO member_performance (regno, directincome, referralincome, availablecommissionwallet, totalincome, currentincome)
         VALUES (@r, @c, @c, @c, @c, @c)`,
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

/** Credits one generation level (1..10) to a parent member's levelincome + availablecommissionwallet. */
async function creditMemberGenerationLevel({ opid, buyerRegno, parentRegno, level, amountPaid, commission, commPer, packageName }) {
  return db.tx('affiliate', async (t) => {
    await t.exec("SELECT pg_advisory_xact_lock(hashtext('level_income_liid'))");
    if (await t.scalar('SELECT 1 FROM dbo.level_income WHERE opid = @opid AND level = @level LIMIT 1', { opid, level })) return 'already';
    const buyer = await t.queryOne(
      "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS login FROM member_master WHERE regno = @r",
      { r: buyerRegno }
    );
    const parent = await t.queryOne(
      "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS login FROM member_master WHERE regno = @r",
      { r: parentRegno }
    );
    const updated = await t.exec(
      `UPDATE member_performance
       SET levelincome = COALESCE(levelincome, 0) + @c,
           availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @c,
           totalincome = COALESCE(totalincome, 0) + @c,
           currentincome = COALESCE(currentincome, 0) + @c
       WHERE regno = @r`,
      { r: parentRegno, c: commission }
    );
    if (!updated) {
      await t.exec(
        `INSERT INTO member_performance (regno, levelincome, availablecommissionwallet, totalincome, currentincome)
         VALUES (@r, @c, @c, @c, @c)`,
        { r: parentRegno, c: commission }
      );
    }
    const liid = Number(await t.scalar('SELECT COALESCE(MAX(liid), 0) + 1 FROM dbo.level_income'));
    await t.exec(
      `INSERT INTO dbo.level_income
         (liid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip,
          kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, tds_section_id, levelincometype, ishold, kid)
       VALUES
         (@liid, @opid, @from, @to, @amt, @c, @level, 'Package Generation', NOW(), @remark, 0, true, true, false,
          @amt, @per, 0, 0, 0, 0, 1, 0, 1, 0, 0)`,
      {
        liid,
        opid: String(opid).slice(0, 30),
        from: String(buyer?.login || '').slice(0, 30),
        to: String(parent?.login || '').slice(0, 30),
        amt: amountPaid,
        c: commission,
        level,
        per: commPer,
        remark: `Pkg Gen L${level}: ${packageName}`.slice(0, 75),
      }
    );
    return 'credited';
  });
}

/** Walks up to maxLevels (10) parents above buyerRegno via introregno / sponserid. */
async function findUplineParents(buyerRegno, maxLevels = 10) {
  const parents = [];
  const visited = new Set([Number(buyerRegno)]);
  let current = Number(buyerRegno);
  for (let level = 1; level <= maxLevels; level += 1) {
    if (!current) break;
    const row = await db.queryOne(
      'affiliate',
      `SELECT COALESCE(NULLIF(mm.introregno, 0), sp.regno, 0) AS parent_regno
       FROM member_master mm
       LEFT JOIN member_master sp ON COALESCE(mm.introregno, 0) = 0 AND COALESCE(mm.sponserid, '') <> ''
                                 AND lower(sp.loginid) = lower(mm.sponserid)
       WHERE mm.regno = @r LIMIT 1`,
      { r: current }
    );
    const parentRegno = Number(row?.parent_regno || 0);
    if (!parentRegno || visited.has(parentRegno)) break;
    visited.add(parentRegno);
    parents.push({ level, regno: parentRegno });
    current = parentRegno;
  }
  return parents;
}

/** Credits buyer self cashback / share to their linked shopping customer wallet (idempotent by traceno). */
async function creditBuyerSelfCashback({ trace, buyerRegno, cashbackAmount, packageName, remark }) {
  const customer = await ensureShoppingCustomerForMember(buyerRegno);
  if (!customer?.clid) return 'no_customer';
  return db.tx('shopping', async (t) => {
    if (await t.scalar('SELECT 1 FROM dbo.tbl_customerwallet_statements WHERE traceno = @trace LIMIT 1', { trace })) {
      return 'already';
    }
    const wallet = await t.queryOne(
      'SELECT availablebalance, totalbalance FROM dbo.tbl_customerwallet WHERE clid = @clid FOR UPDATE',
      { clid: customer.clid }
    );
    const oldBalance = Number(wallet?.availablebalance || 0);
    const newBalance = Math.round((oldBalance + cashbackAmount) * 100) / 100;
    if (wallet) {
      await t.exec(
        `UPDATE dbo.tbl_customerwallet
         SET totalbalance = COALESCE(totalbalance, 0) + @amt,
             availablebalance = COALESCE(availablebalance, 0) + @amt,
             updateddate = NOW()
         WHERE clid = @clid`,
        { clid: customer.clid, amt: cashbackAmount }
      );
    } else {
      await t.exec(
        `INSERT INTO dbo.tbl_customerwallet (clid, loginid, addmoney, transfertobank, totalbalance, availablebalance, updateddate, active)
         VALUES (@clid, @loginid, 0, 0, @bal, @bal, NOW(), 1)`,
        { clid: customer.clid, loginid: customer.loginid || String(customer.clid), bal: newBalance }
      );
    }
    await t.exec(
      `INSERT INTO dbo.tbl_customerwallet_statements
         (clid, processdate, crdrtype, cramt, dramt, old_balance, balance, remarks, traceno, status)
       VALUES (@clid, NOW(), 'CR', @amt, 0, @oldBal, @newBal, @remark, @trace, 1)`,
      {
        clid: customer.clid,
        amt: cashbackAmount,
        oldBal: oldBalance,
        newBal: newBalance,
        remark: (remark || `Package cashback: ${packageName}`).slice(0, 500),
        trace,
      }
    );
    return 'credited';
  });
}

/**
 * Pays Direct Income (level 0), 10-Level Generation Income (levels 1..10 + Admin Pool level 99),
 * and Buyer Self Cashback (level -1) for one package purchase. Never throws.
 */
async function payReferralCommission(p, t = null) {
  const runner = t || shoppingRunner;
  const pkg = p.package || {};
  const type = pkg.referral_commission_type || null;
  const value = pkg.referral_commission_value == null ? null : Number(pkg.referral_commission_value);
  const genType = pkg.generation_commission_type || null;
  const genValue = pkg.generation_commission_value == null ? null : Number(pkg.generation_commission_value);
  const cbType = pkg.buyer_cashback_type || null;
  const cbValue = pkg.buyer_cashback_value == null ? null : Number(pkg.buyer_cashback_value);

  const amountPaid = Math.round(Math.max(0, Number(p.amountPaid) || 0) * 100) / 100;
  const commissionBaseAmount = Math.round(Math.max(0, Number(p.commissionBaseAmount ?? p.amountPaid) || 0) * 100) / 100;
  const amount = type ? commissionAmount(type, value, amountPaid, commissionBaseAmount) : 0;
  const genTotal = genType ? commissionAmount(genType, genValue, amountPaid, commissionBaseAmount) : 0;
  const cbAmount = cbType ? commissionAmount(cbType, cbValue, amountPaid, commissionBaseAmount) : 0;

  const base = {
    source: p.source, purchaseId: p.purchaseId, buyerPmid: p.buyerPmid, buyerRegno: p.buyerRegno,
    packageId: pkg.id, packageName: pkg.name, amountPaid, commissionBaseAmount, type, value, amount,
  };
  try {
    // 1. Direct Income (level 0) — referring shop inside `t` if applicable
    const refPmid = p.buyerPmid ? await referringShop(runner, p.buyerPmid) : 0;
    if (refPmid && t) {
      if (!(amount > 0)) return await claim(runner, { ...base, level: 0, kind: 'partner', refPmid, status: 'zero', note: type ? '' : 'Package has no referral commission' });
      const id = await claim(runner, { ...base, level: 0, kind: 'partner', refPmid, status: 'credited' });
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

    if (t) return null; // member/generation/cashback payouts run after `t` commits

    const buyerRegno = Number(p.buyerRegno || 0) || (p.buyerPmid ? await memberRegnoForPartner(p.buyerPmid) : 0);
    const opid = `CMZ-${OPID_CODES[p.source] || 'XX'}-${p.purchaseId}`;
    const pkgLabel = `${pkg.name} (${SOURCES[p.source] || p.source})`;

    // 1b. Direct Income (level 0): explicit directMemberRegno overrides sponsor
    let directId = null;
    if (!refPmid) {
      let directRegno = Number(p.directMemberRegno || 0);
      if (!directRegno && buyerRegno) {
        const sponsor = await db.queryOne(
          'affiliate',
          `SELECT COALESCE(NULLIF(mm.introregno, 0), sp.regno, 0) AS sponsor
           FROM member_master mm
           LEFT JOIN member_master sp ON COALESCE(mm.introregno, 0) = 0 AND COALESCE(mm.sponserid, '') <> ''
                                     AND lower(sp.loginid) = lower(mm.sponserid)
           WHERE mm.regno = @r LIMIT 1`,
          { r: buyerRegno }
        );
        directRegno = Number(sponsor?.sponsor || 0);
      }
      const entry = { ...base, level: 0, buyerRegno: buyerRegno || null, kind: 'member', refRegno: directRegno || null };
      if (!(amount > 0)) {
        directId = await claim(runner, { ...entry, status: 'zero', note: type ? '' : 'Package has no referral commission' });
      } else if (!directRegno || directRegno === buyerRegno) {
        if (buyerRegno) {
          const adminHalf = Math.round((amount / 2) * 100) / 100;
          const buyerHalf = Math.round((amount - adminHalf) * 100) / 100;
          directId = await claim(runner, {
            ...entry,
            amount: adminHalf,
            kind: 'admin_pool',
            refRegno: null,
            status: 'credited',
            note: 'No referral — 50% direct commission to Company/Admin',
          });
          if (directId) {
            await runner.exec('UPDATE dbo.commerza_referral_commissions SET credited_at = NOW() WHERE id = @id', { id: directId });
          }
          if (buyerHalf > 0) {
            const buyerShareId = await claim(runner, {
              ...entry,
              level: -2,
              amount: buyerHalf,
              kind: 'buyer_no_ref_share',
              refRegno: buyerRegno,
              status: 'pending',
              note: 'No referral — 50% direct commission to Buyer',
            });
            if (buyerShareId) {
              try {
                const st = await creditBuyerSelfCashback({
                  trace: `PKGNOREF-${OPID_CODES[p.source] || 'XX'}-${p.purchaseId}`,
                  buyerRegno,
                  cashbackAmount: buyerHalf,
                  packageName: pkgLabel,
                  remark: `No-referral 50% direct share: ${pkgLabel}`,
                });
                if (st === 'credited' || st === 'already') {
                  await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'credited', credited_at = NOW() WHERE id = @id", { id: buyerShareId });
                } else {
                  await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'failed', note = 'Buyer has no linked shopping wallet' WHERE id = @id", { id: buyerShareId });
                }
              } catch (e) {
                await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'failed', note = @note WHERE id = @id", { id: buyerShareId, note: String(e.message || e).slice(0, 300) }).catch(() => {});
              }
            }
          }
        } else {
          directId = await claim(runner, {
            ...entry,
            kind: 'admin_pool',
            refRegno: null,
            status: 'credited',
            note: 'Buyer not linked to a member — full direct commission to Company/Admin',
          });
          if (directId) {
            await runner.exec('UPDATE dbo.commerza_referral_commissions SET credited_at = NOW() WHERE id = @id', { id: directId });
          }
        }
      } else {
        directId = await claim(runner, { ...entry, status: 'pending' });
        if (!directId) {
          const existing = await runner.queryOne(
            'SELECT id, status FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @purchaseId AND level = 0',
            { source: p.source, purchaseId: p.purchaseId }
          );
          if (existing && ['pending', 'failed'].includes(String(existing.status))) {
            directId = Number(existing.id);
            await runner.exec(
              `UPDATE dbo.commerza_referral_commissions
               SET amount_paid = @amountPaid, commission_base_amount = @commissionBaseAmount,
                   commission_type = @type, commission_value = @value, commission_amount = @amount, referrer_regno = @refRegno
               WHERE id = @id AND status IN ('pending', 'failed')`,
              { id: directId, amountPaid, commissionBaseAmount, type, value, amount, refRegno: directRegno }
            );
          }
        }
        if (directId) {
          try {
            await creditMemberWallet({
              opid, buyerRegno, sponsorRegno: directRegno, amountPaid, commission: amount, packageName: pkgLabel,
            });
            await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'credited', credited_at = NOW() WHERE id = @id", { id: directId });
          } catch (e) {
            await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'failed', note = @note WHERE id = @id", { id: directId, note: String(e.message || e).slice(0, 300) }).catch(() => {});
            console.error('[referral-commission] direct credit failed', p.source, p.purchaseId, e.message);
          }
        }
      }
    }

    // 2. Generation Income (levels 1..10: pool / 10 per parent, remainder -> level 99 admin_pool)
    if (genTotal > 0 && buyerRegno) {
      const perLevelAmount = Math.round((genTotal / 10) * 100) / 100;
      const perLevelPer = amountPaid > 0 ? Math.round((perLevelAmount / amountPaid) * 10000) / 100 : 0;
      const parents = await findUplineParents(buyerRegno, 10);
      let distributedAmount = 0;

      if (perLevelAmount > 0) {
        for (const parent of parents) {
          const genEntry = {
            ...base,
            level: parent.level,
            buyerRegno,
            type: genType,
            value: genValue,
            amount: perLevelAmount,
            kind: 'generation',
            refRegno: parent.regno,
            status: 'pending',
            note: `Generation Level ${parent.level} (1/10 of pool)`,
          };
          let genId = await claim(runner, genEntry);
          if (!genId) {
            const existing = await runner.queryOne(
              'SELECT id, status FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @purchaseId AND level = @level',
              { source: p.source, purchaseId: p.purchaseId, level: parent.level }
            );
            if (existing && ['pending', 'failed'].includes(String(existing.status))) genId = Number(existing.id);
          }
          if (genId) {
            try {
              await creditMemberGenerationLevel({
                opid,
                buyerRegno,
                parentRegno: parent.regno,
                level: parent.level,
                amountPaid,
                commission: perLevelAmount,
                commPer: perLevelPer,
                packageName: pkgLabel,
              });
              await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'credited', credited_at = NOW() WHERE id = @id", { id: genId });
              distributedAmount = Math.round((distributedAmount + perLevelAmount) * 100) / 100;
            } catch (e) {
              await runner.exec("UPDATE dbo.commerza_referral_commissions SET status = 'failed', note = @note WHERE id = @id", { id: genId, note: String(e.message || e).slice(0, 300) }).catch(() => {});
              console.error('[referral-commission] generation credit failed', p.source, p.purchaseId, parent.level, e.message);
            }
          } else {
            // Already credited on an earlier run; count towards distributed total
            const prev = await runner.queryOne(
              "SELECT commission_amount FROM dbo.commerza_referral_commissions WHERE source = @source AND purchase_id = @purchaseId AND level = @level AND status = 'credited'",
              { source: p.source, purchaseId: p.purchaseId, level: parent.level }
            );
            if (prev) distributedAmount = Math.round((distributedAmount + Number(prev.commission_amount || 0)) * 100) / 100;
          }
        }
      }

      const remainderAmount = Math.round(Math.max(0, genTotal - distributedAmount) * 100) / 100;
      if (remainderAmount > 0) {
        const poolId = await claim(runner, {
          ...base,
          level: 99,
          buyerRegno,
          type: genType,
          value: genValue,
          amount: remainderAmount,
          kind: 'admin_pool',
          refRegno: null,
          status: 'credited',
          note: `Unallocated generation pool (${parents.length}/10 parents paid)`,
        });
        if (poolId) {
          await runner.exec('UPDATE dbo.commerza_referral_commissions SET credited_at = NOW() WHERE id = @id', { id: poolId });
        }
      }
    }

    // 3. Binary Pair Matching (₹200 per 1:1 L/R pair when package >= ₹1,000; upline needs no paid package)
    if (buyerRegno) {
      await processBinaryPairMatching({
        source: p.source,
        purchaseId: p.purchaseId,
        buyerRegno,
        packageId: pkg.id,
        packageName: pkg.name,
        amountPaid,
      });
    }

    return directId;
  } catch (e) {
    console.error('[referral-commission]', p.source, p.purchaseId, e.message);
    if (t) throw e;
    return null;
  }
}

/** Returns full commission breakdown rows (with member loginid & name) for a package purchase. */
async function getPackageCommissionBreakdown(source, purchaseId) {
  const rows = await db.query(
    'shopping',
    `SELECT id, source, purchase_id, level, buyer_regno, package_name, amount_paid, commission_base_amount,
            commission_type, commission_value, commission_amount, referrer_kind, referrer_pmid, referrer_regno,
            status, note, credited_at, created_at
     FROM dbo.commerza_referral_commissions
     WHERE source = @source AND purchase_id = @purchaseId
     ORDER BY CASE WHEN level = -1 THEN 0 WHEN level = -2 THEN 1 WHEN level = 0 THEN 2 WHEN level BETWEEN 1 AND 10 THEN 10 + level ELSE 99 END ASC`,
    { source, purchaseId }
  );
  const regnos = [...new Set(rows.map((r) => Number(r.referrer_regno || 0)).filter((n) => n > 0))];
  const memberMap = new Map();
  if (regnos.length) {
    const members = await db.query(
      'affiliate',
      `SELECT regno, loginid, COALESCE(NULLIF(fname, ''), NULLIF(username, ''), loginid) AS name
       FROM member_master WHERE regno = ANY(@regnos)`,
      { regnos }
    );
    for (const m of members) memberMap.set(Number(m.regno), m);
  }
  return rows.map((r) => {
    const m = r.referrer_regno ? memberMap.get(Number(r.referrer_regno)) : null;
    return {
      ...r,
      level: Number(r.level),
      commission_amount: Number(r.commission_amount || 0),
      commission_value: r.commission_value == null ? null : Number(r.commission_value),
      amount_paid: Number(r.amount_paid || 0),
      referrer_loginid: m?.loginid || null,
      referrer_name: m?.name || null,
    };
  });
}

module.exports = {
  COMMISSION_TYPES,
  readReferralCommission,
  readOptionalCommission,
  readPackageCommissions,
  referralCommissionUpdate,
  commissionAmount,
  payReferralCommission,
  getPackageCommissionBreakdown,
};
