'use strict';
/**
 * Share cashback points (CP).
 *
 * A seller sets `cashback_points` on each variant (commerza_product_meta, default 0). The share icon in the partner
 * Product List copies the product's storefront link with the seller's code (?sref=CMZ-SP-<pmid>-<signature>). When
 * someone orders that product through the link, the seller who added it earns cashback_points x quantity: recorded as
 * pending when the order is placed, credited once the order is delivered and paid (same rule as the member referral
 * cashback). A seller's code counts only on that seller's own products.
 */
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const { hasActivePaidPackage } = require('./memberAccount');

const DB = 'shopping';
const MAX_POINTS = 1000000;
/** 1 cashback point is worth Rs 1 when converted. */
const CP_TO_RUPEE = 1;
const CONVERT_DESTINATIONS = ['ewallet', 'commission'];

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Reads the optional "cashback points" a seller enters on a variant. Empty means 0 (or `emptyAs` when updating, so
 * the stored value is kept). Anything given must be a number from 0 up to 1,000,000 with at most 2 decimals.
 */
function parseCashbackPoints(raw, { emptyAs = 0, label = 'Cashback points' } = {}) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return emptyAs;
  if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') throw httpError(`${label} must be a number`);
  const text = String(raw).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw httpError(`${label} must be a number of 0 or more (up to 2 decimals)`);
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n > MAX_POINTS) throw httpError(`${label} cannot be more than ${MAX_POINTS}`);
  return n;
}

/** Cashback points per unit cannot be more than the variant's MRP. */
function assertCashbackWithinMrp(points, mrp, label = 'Cashback points') {
  const m = Number(mrp);
  if (Number.isFinite(m) && Number(points) > m) throw httpError(`${label} cannot be more than the MRP (${m})`);
}

const sign = (pmid) => crypto.createHmac('sha256', config.jwt.secret)
  .update(`partner-share:${pmid}`).digest('base64url').slice(0, 22);

const signMember = (regno) => crypto.createHmac('sha256', config.jwt.secret)
  .update(`member-share:${regno}`).digest('base64url').slice(0, 22);

/** The share code a seller's product links carry (their own products only). */
function makePartnerShareCode(pmid) {
  const n = Number(pmid);
  if (!Number.isInteger(n) || n <= 0) return '';
  return `CMZ-SP-${n}-${sign(n)}`;
}

/** The share code any member's affiliate product links carry (valid on any shop's cashback product). */
function makeMemberShareCode(regno) {
  const n = Number(regno);
  if (!Number.isInteger(n) || n <= 0) return '';
  return `CMZ-SM-${n}-${signMember(n)}`;
}

/** Parses a valid share code into { kind: 'partner' | 'member', id }, or null for anything forged or malformed. */
function parseShareCode(code) {
  const match = /^CMZ-S([PM])-(\d+)-([A-Za-z0-9_-]{22})$/.exec(String(code || '').trim());
  if (!match) return null;
  const kind = match[1] === 'M' ? 'member' : 'partner';
  const id = Number(match[2]);
  const expected = Buffer.from(kind === 'member' ? signMember(id) : sign(id));
  const given = Buffer.from(match[3]);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return { kind, id };
}

/** Storefront address used in share links (SHOPPING_SITE_URL / STOREFRONT_URL, else https://commerzaa.com). */
function storefrontBaseUrl() {
  const configured = String(process.env.STOREFRONT_URL || config.app?.ShoppingSite || '').trim().replace(/\/+$/, '');
  return configured || 'https://commerzaa.com';
}

function productShareUrl(sprid, code) {
  const url = `${storefrontBaseUrl()}/product/${encodeURIComponent(String(sprid))}`;
  return code ? `${url}?sref=${encodeURIComponent(code)}` : url;
}

/**
 * Valid share codes from the cart, keyed by sprid ({ sprid|id, shareRef }) → { kind, id }.
 * Partner codes count only on that seller's own products; member codes count on any shop's product.
 */
async function shareRefsFromItems(items) {
  const bySprid = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const sprid = parseInt(it?.sprid || it?.id || 0, 10) || 0;
    const parsed = parseShareCode(it?.shareRef);
    if (sprid && parsed && !bySprid.has(sprid)) bySprid.set(sprid, parsed);
  }
  if (bySprid.size === 0) return bySprid;
  const owners = await db.query(DB,
    `SELECT sp.sprid, mp.companyid FROM dbo.ims_subproduct sp JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
      WHERE sp.sprid = ANY(@sprids::bigint[])`, { sprids: [...bySprid.keys()] });
  const ownerBySprid = new Map(owners.map((r) => [Number(r.sprid), Number(r.companyid)]));
  for (const [sprid, ref] of bySprid) {
    if (!ownerBySprid.has(sprid)) {
      bySprid.delete(sprid);
    } else if (ref.kind === 'partner' && ownerBySprid.get(sprid) !== ref.id) {
      bySprid.delete(sprid);
    }
  }
  return bySprid;
}

/**
 * Records pending share points for one placed order. `items` are the order's stored items ({ sprid, quantity, name }).
 * Returns the total points recorded.
 */
async function recordOrderSharePoints({ orderId, buyerClid, items, sharersBySprid }) {
  if (!orderId || !sharersBySprid || sharersBySprid.size === 0) return 0;
  const lines = (items || []).filter((it) => sharersBySprid.has(Number(it.sprid)));
  if (lines.length === 0) return 0;
  const sprids = lines.map((it) => Number(it.sprid));
  const [metaRows, affRows, priceRows] = await Promise.all([
    db.query(DB, 'SELECT sprid, cashback_points FROM dbo.commerza_product_meta WHERE sprid = ANY(@sprids::bigint[])', { sprids }),
    db.query(
      DB,
      `SELECT DISTINCT ON (sprid) sprid, bonus_type, bonus_value,
              COALESCE(member_share_percent, 50) AS member_share_percent,
              COALESCE(generation_share_percent, 0) AS generation_share_percent
       FROM dbo.affiliate_bonus_on_product
       WHERE sprid = ANY(@sprids::bigint[]) AND UPPER(TRIM(COALESCE(status, ''))) = 'A' AND COALESCE(is_active, false) = true
       ORDER BY sprid, abpid DESC`,
      { sprids }
    ),
    db.query(DB, 'SELECT sprid, COALESCE(actualprice, sellmrp, 0) AS unit_price FROM dbo.ims_subproduct WHERE sprid = ANY(@sprids::bigint[])', { sprids }),
  ]);
  const cpBySprid = new Map(metaRows.map((r) => [Number(r.sprid), Number(r.cashback_points || 0)]));
  const affBySprid = new Map(affRows.map((r) => [Number(r.sprid), r]));
  const priceBySprid = new Map(priceRows.map((r) => [Number(r.sprid), Number(r.unit_price || 0)]));

  let total = 0;
  for (const it of lines) {
    const sprid = Number(it.sprid);
    const qty = Math.max(1, parseInt(it.quantity || it.qty || 1, 10) || 1);
    const aff = affBySprid.get(sprid);
    let sellerOfferedTotal = 0;
    let memberPoints = 0;
    let genPool = 0;
    let perUnit = 0;

    if (aff) {
      const unitPrice = Number(it.price || it.unitPrice || priceBySprid.get(sprid) || 0);
      const bVal = Number(aff.bonus_value || 0);
      const offeredPerUnit = String(aff.bonus_type || '').toUpperCase() === 'P'
        ? (unitPrice * bVal) / 100
        : bVal;
      const pct = Math.max(0, Math.min(100, Number(aff.member_share_percent ?? 50)));
      const genPct = Math.max(0, Math.min(100 - pct, Number(aff.generation_share_percent ?? 0)));
      sellerOfferedTotal = Number((offeredPerUnit * qty).toFixed(2));
      memberPoints = Number(((sellerOfferedTotal * pct) / 100).toFixed(2));
      genPool = Number(((sellerOfferedTotal * genPct) / 100).toFixed(2));
      perUnit = Number((memberPoints / qty).toFixed(2));
    } else {
      perUnit = cpBySprid.get(sprid) || 0;
      memberPoints = Number((perUnit * qty).toFixed(2));
      sellerOfferedTotal = memberPoints;
    }

    if (memberPoints <= 0 && sellerOfferedTotal <= 0) continue;
    const adminShare = Number(Math.max(0, sellerOfferedTotal - memberPoints - genPool).toFixed(2));
    const ref = sharersBySprid.get(sprid);
    await db.exec(DB,
      `INSERT INTO dbo.commerza_share_points
         (sharer_pmid, sharer_regno, buyer_clid, order_id, sprid, product_title, quantity, points_per_unit, points, seller_offered_amount, admin_share_amount, generation_pool_amount, status)
       VALUES (@pmid, @regno, @buyer, @orderId, @sprid, @title, @qty, @perUnit, @points, @sellerOffered, @adminShare, @genPool, 'pending')
       ON CONFLICT (order_id, sprid) DO NOTHING`,
      {
        pmid: ref.kind === 'partner' ? ref.id : null,
        regno: ref.kind === 'member' ? ref.id : null,
        buyer: buyerClid || null, orderId, sprid,
        title: String(it.name || it.title || '').slice(0, 300), qty, perUnit, points: memberPoints,
        sellerOffered: sellerOfferedTotal, adminShare, genPool,
      });
    total += memberPoints;
  }
  return Number(total.toFixed(2));
}

/**
 * Credits an order's pending share points once it is delivered and paid; reverses them if it was cancelled.
 * For member sharers (`sharer_regno`), automatically credits 1 CP = ₹1 to their affiliate commission wallet.
 * Safe to call more than once.
 */
async function settleOrderSharePoints(orderId) {
  const order = await db.queryOne(DB,
    'SELECT id, payment_status, fulfillment_status FROM dbo.commerza_orders WHERE id = @id', { id: orderId });
  if (!order) return;
  const fulfilment = String(order.fulfillment_status || '').toLowerCase();
  const payment = String(order.payment_status || '').toLowerCase();
  if (fulfilment === 'cancelled') {
    await db.exec(DB,
      "UPDATE dbo.commerza_share_points SET status = 'reversed' WHERE order_id = @id AND status = 'pending'", { id: order.id });
    return;
  }
  if (fulfilment !== 'delivered' || !['paid', 'cod_paid'].includes(payment)) return;
  const creditedRows = await db.query(DB,
    `UPDATE dbo.commerza_share_points SET status = 'credited', credited_at = NOW()
      WHERE order_id = @id AND status = 'pending'
      RETURNING id, sharer_regno, points, seller_offered_amount, generation_pool_amount, product_title`,
    { id: order.id });

  for (const row of creditedRows) {
    const regno = Number(row.sharer_regno || 0);
    const amt = Number(row.points || 0);
    if (regno && amt > 0) {
      await db.tx('affiliate', async (t) => {
        const n = await t.exec(
          `UPDATE dbo.member_performance
              SET referralincome = COALESCE(referralincome, 0) + @amt,
                  availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @amt,
                  totalincome = COALESCE(totalincome, 0) + @amt,
                  currentincome = COALESCE(currentincome, 0) + @amt
            WHERE regno = @r`,
          { r: regno, amt }
        );
        if (!n) {
          await t.exec(
            `INSERT INTO dbo.member_performance
               (regno, referralincome, availablecommissionwallet, totalincome, currentincome)
             VALUES (@r, @amt, @amt, @amt, @amt)`,
            { r: regno, amt }
          );
        }
      }).catch((e) => console.error('[share-points] member wallet credit failed', regno, e.message));
    }

    // 10-Level Generation Income along the 10-Wide Generation Tree above the sharer (pool / 10 per level)
    const genPool = Number(row.generation_pool_amount || 0);
    const sellerOffered = Number(row.seller_offered_amount || 0);
    if (regno && genPool > 0) {
      try {
        const perLevel = Math.round((genPool / 10) * 100) / 100;
        const parents = perLevel > 0 ? await require('./generationTree').getGenerationUplineParents(regno, 10) : [];
        let paidTotal = 0;
        const opid = `PS-${row.id}`;
        const commPer = sellerOffered > 0 ? Math.round((perLevel / sellerOffered) * 10000) / 100 : 0;

        const skippedFree = [];
        for (const parent of parents) {
          const parentEligible = await hasActivePaidPackage(parent.regno);
          if (!parentEligible.eligible) {
            skippedFree.push(`L${parent.level}(CG${parent.regno})`);
            continue;
          }
          await db.tx('affiliate', async (t) => {
            await t.exec("SELECT pg_advisory_xact_lock(hashtext('level_income_liid'))");
            if (await t.scalar('SELECT 1 FROM dbo.level_income WHERE opid = @opid AND level = @level LIMIT 1', { opid, level: parent.level })) return;
            const sharer = await t.queryOne(
              "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS login FROM member_master WHERE regno = @r",
              { r: regno }
            );
            const pMem = await t.queryOne(
              "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS login FROM member_master WHERE regno = @r",
              { r: parent.regno }
            );
            const updated = await t.exec(
              `UPDATE member_performance
               SET levelincome = COALESCE(levelincome, 0) + @c,
                   availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @c,
                   totalincome = COALESCE(totalincome, 0) + @c,
                   currentincome = COALESCE(currentincome, 0) + @c
               WHERE regno = @r`,
              { r: parent.regno, c: perLevel }
            );
            if (!updated) {
              await t.exec(
                `INSERT INTO member_performance (regno, levelincome, availablecommissionwallet, totalincome, currentincome)
                 VALUES (@r, @c, @c, @c, @c)`,
                { r: parent.regno, c: perLevel }
              );
            }
            const liid = Number(await t.scalar('SELECT COALESCE(MAX(liid), 0) + 1 FROM dbo.level_income'));
            await t.exec(
              `INSERT INTO dbo.level_income
                 (liid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip,
                  kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, tds_section_id, levelincometype, ishold, kid)
               VALUES
                 (@liid, @opid, @from, @to, @amt, @c, @level, 'Product Share Generation', NOW(), @remark, 0, true, true, false,
                  @amt, @per, 0, 0, 0, 0, 1, 0, 1, 0, 0)`,
              {
                liid, opid,
                from: String(sharer?.login || '').slice(0, 30),
                to: String(pMem?.login || '').slice(0, 30),
                amt: sellerOffered, c: perLevel, level: parent.level, per: commPer,
                remark: `Share Gen L${parent.level}: ${row.product_title}`.slice(0, 75),
              }
            );
          });
          await db.exec(
            DB,
            `INSERT INTO dbo.commerza_share_generation_payouts
               (share_point_id, order_id, level, sharer_regno, recipient_regno, kind, amount, status, note)
             VALUES (@spId, @orderId, @level, @sharer, @rec, 'generation', @amt, 'credited', @note)
             ON CONFLICT (share_point_id, level) DO NOTHING`,
            {
              spId: row.id, orderId: order.id, level: parent.level,
              sharer: regno, rec: parent.regno, amt: perLevel,
              note: `Product Share Gen Level ${parent.level} (1/10 of pool)`,
            }
          );
          paidTotal = Number((paidTotal + perLevel).toFixed(2));
        }

        const remainder = Number(Math.max(0, genPool - paidTotal).toFixed(2));
        if (remainder > 0) {
          await db.exec(
            DB,
            `INSERT INTO dbo.commerza_share_generation_payouts
               (share_point_id, order_id, level, sharer_regno, recipient_regno, kind, amount, status, note)
             VALUES (@spId, @orderId, 99, @sharer, NULL, 'admin_pool', @amt, 'credited', @note)
             ON CONFLICT (share_point_id, level) DO NOTHING`,
            {
              spId: row.id, orderId: order.id, sharer: regno, amt: remainder,
              note: `Unallocated share generation (${parents.length}/10 parents paid${skippedFree.length ? `; Free members skipped to Admin: ${skippedFree.join(', ')}` : ''})`,
            }
          );
        }
        await db.exec(
          DB,
          `UPDATE dbo.commerza_share_points
           SET generation_paid_amount = @paid, generation_admin_remainder = @rem
           WHERE id = @id`,
          { id: row.id, paid: paidTotal, rem: remainder }
        );
      } catch (e) {
        console.error('[share-points] generation payout failed for share_point_id', row.id, e?.message);
      }
    }
  }
}

/** A seller's share points (sales of their products through their own links): credited, pending, recent history. */
async function partnerSharePoints(pmid, { limit = 50 } = {}) {
  const id = Number(pmid);
  const where = 'sp.sharer_pmid = @id';
  const totals = await db.queryOne(DB,
    `SELECT COALESCE(SUM(sp.points) FILTER (WHERE sp.status = 'credited'), 0)::numeric(14,2) AS credited,
            COALESCE(SUM(sp.points) FILTER (WHERE sp.status = 'pending' AND o.fulfillment_status <> 'cancelled'), 0)::numeric(14,2) AS pending
       FROM dbo.commerza_share_points sp
       JOIN dbo.commerza_orders o ON o.id = sp.order_id
      WHERE ${where}`, { id });
  const rows = await db.query(DB,
    `SELECT sp.id, sp.order_id, o.order_number, o.customer_name, o.customer_phone, sp.sprid, sp.product_title, sp.quantity, sp.points_per_unit,
            sp.points,
            CASE WHEN sp.status = 'pending' AND o.fulfillment_status = 'cancelled' THEN 'reversed' ELSE sp.status END AS status,
            sp.created_at, sp.credited_at, o.updated_at AS order_updated_at
       FROM dbo.commerza_share_points sp
       JOIN dbo.commerza_orders o ON o.id = sp.order_id
      WHERE ${where}
      ORDER BY sp.id DESC
      LIMIT @limit`, { id, limit: Math.min(500, Math.max(1, Number(limit) || 50)) });
  const used = await db.queryOne(DB,
    `SELECT COALESCE(SUM(points) FILTER (WHERE status <> 'failed'), 0)::numeric(14,2) AS used
       FROM dbo.commerza_share_point_conversions WHERE sharer_pmid = @id`, { id });
  const conversions = await db.query(DB,
    `SELECT id, points, amount, destination, status, created_at, completed_at
       FROM dbo.commerza_share_point_conversions WHERE sharer_pmid = @id ORDER BY id DESC LIMIT 100`, { id });
  const credited = Number(totals?.credited || 0);
  const converted = Number(used?.used || 0);
  return {
    // credited = all CP ever credited; balance = what can still be converted
    credited,
    converted,
    balance: Number(Math.max(0, credited - converted).toFixed(2)),
    rupeePerPoint: CP_TO_RUPEE,
    pending: Number(totals?.pending || 0),
    conversions: conversions.map((c) => ({
      id: c.id,
      points: Number(c.points),
      amount: Number(c.amount),
      destination: c.destination,
      status: c.status,
      createdAt: c.created_at,
      completedAt: c.completed_at,
    })),
    history: rows.map((r) => ({
      id: r.id,
      orderNumber: r.order_number,
      buyerName: r.customer_name || '',
      buyerPhone: r.customer_phone || '',
      sprid: Number(r.sprid),
      productTitle: r.product_title,
      quantity: Number(r.quantity),
      pointsPerUnit: Number(r.points_per_unit),
      points: Number(r.points),
      status: r.status,
      createdAt: r.created_at,
      creditedAt: r.credited_at,
      orderUpdatedAt: r.order_updated_at,
    })),
  };
}

/**
 * Converts a seller's available share CP into money (1 CP = Rs 1) in the wallet of the member linked to the shop:
 *   ewallet    -> member E-Wallet (member_performance.available_fund), usable for packages and transfers
 *   commission -> member Commission Wallet, which the member can withdraw to a verified bank account
 * The CP is reserved first (shopping DB, locked per seller), then the wallet is credited (affiliate DB); if the credit
 * fails the reservation is marked failed so the CP becomes available again.
 */
async function convertSharePoints({ pmid, regno, points, destination }) {
  const sellerId = Number(pmid);
  const memberRegno = Number(regno);
  if (!(memberRegno > 0)) throw httpError('No member account is linked to this shop, so CP cannot be converted.');
  if (!CONVERT_DESTINATIONS.includes(destination)) throw httpError('Choose where to convert: E-Wallet or Commission Wallet.');
  const text = String(points ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text) || !(Number(text) > 0)) throw httpError('Enter the CP to convert: a number more than 0 (up to 2 decimals).');
  const pts = Number(text);
  const amount = Number((pts * CP_TO_RUPEE).toFixed(2));

  const conversion = await db.tx(DB, async (t) => {
    await t.query("SELECT pg_advisory_xact_lock(hashtext('share_points_convert'), @id::int)", { id: sellerId });
    const row = await t.queryOne(
      `SELECT (SELECT COALESCE(SUM(points), 0) FROM dbo.commerza_share_points WHERE sharer_pmid = @id AND status = 'credited')
            - (SELECT COALESCE(SUM(points), 0) FROM dbo.commerza_share_point_conversions WHERE sharer_pmid = @id AND status <> 'failed')
            AS available`, { id: sellerId });
    const available = Number(Number(row?.available || 0).toFixed(2));
    if (pts > available) throw httpError(`You have only ${available} CP available to convert.`);
    return t.queryOne(
      `INSERT INTO dbo.commerza_share_point_conversions (sharer_pmid, member_regno, points, amount, destination)
       VALUES (@id, @regno, @pts, @amount, @dest) RETURNING id`,
      { id: sellerId, regno: memberRegno, pts, amount, dest: destination });
  });

  try {
    // required here to keep module load order simple (cashbackSplit is not needed by the rest of this file)
    const { creditMemberIncomeWallet, insertMoneyStatement } = require('./cashbackSplit');
    await db.tx('affiliate', async (tAff) => {
      const member = await tAff.queryOne('SELECT regno, loginid FROM dbo.member_master WHERE regno = @r LIMIT 1', { r: memberRegno });
      if (!member) throw httpError('The linked member account was not found.');
      const remarks = `Share CP converted: ${pts} CP = Rs ${amount.toFixed(2)} (conversion #${conversion.id})`;
      if (destination === 'commission') {
        const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
          regno: memberRegno, loginid: member.loginid, gross: amount, adminCharge: 0, tds: 0, net: amount,
        });
        await insertMoneyStatement(tAff, { regno: memberRegno, crAmount: amount, oldBal, balance: newBal, remarks, refNo: `SCP-${conversion.id}` });
      } else {
        const n = await tAff.exec(
          `UPDATE dbo.member_performance
              SET available_fund = COALESCE(available_fund, 0) + @amt, credited_fund = COALESCE(credited_fund, 0) + @amt
            WHERE regno = @r`, { r: memberRegno, amt: amount });
        if (!n) {
          await tAff.exec(
            'INSERT INTO dbo.member_performance (regno, loginid, available_fund, credited_fund) VALUES (@r, @l, @amt, @amt)',
            { r: memberRegno, l: member.loginid || '', amt: amount });
        }
      }
    });
  } catch (e) {
    await db.exec(DB,
      "UPDATE dbo.commerza_share_point_conversions SET status = 'failed', error = @err WHERE id = @cid",
      { cid: conversion.id, err: String(e.message || e).slice(0, 500) }).catch(() => {});
    throw e.status ? e : httpError('Could not credit the wallet. Your CP was not used; please try again.', 500);
  }
  await db.exec(DB,
    "UPDATE dbo.commerza_share_point_conversions SET status = 'completed', completed_at = NOW() WHERE id = @cid",
    { cid: conversion.id });
  return { id: conversion.id, points: pts, amount, destination };
}

module.exports = {
  convertSharePoints,
  parseCashbackPoints,
  assertCashbackWithinMrp,
  makePartnerShareCode,
  makeMemberShareCode,
  parseShareCode,
  storefrontBaseUrl,
  productShareUrl,
  shareRefsFromItems,
  recordOrderSharePoints,
  settleOrderSharePoints,
  partnerSharePoints,
};
