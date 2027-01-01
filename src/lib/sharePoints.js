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
let orderCpSchemaReady = null;

async function ensureOrderCpSchema() {
  if (!orderCpSchemaReady) {
    orderCpSchemaReady = (async () => {
      await require('./commerzaSchema').ensureCommerzaSchema();
      await require('../modules/partnerCashback').ensureCashbackSchema();
      await db.query(DB, `
        ALTER TABLE dbo.commerza_orders
          ADD COLUMN IF NOT EXISTS return_status VARCHAR(20) NOT NULL DEFAULT 'none',
          ADD COLUMN IF NOT EXISTS return_requested_at TIMESTAMP,
          ADD COLUMN IF NOT EXISTS return_reason TEXT NOT NULL DEFAULT '';
        CREATE TABLE IF NOT EXISTS dbo.commerza_order_cp_holds (
          id BIGSERIAL PRIMARY KEY,
          order_id INTEGER NOT NULL REFERENCES dbo.commerza_orders(id) ON DELETE CASCADE,
          share_point_id INTEGER NOT NULL REFERENCES dbo.commerza_share_points(id) ON DELETE CASCADE,
          pmid BIGINT NOT NULL,
          sprid BIGINT NOT NULL,
          beneficiary_regno BIGINT NOT NULL,
          buyer_clid BIGINT,
          buyer_member_regno BIGINT,
          cp_points NUMERIC(12,2) NOT NULL CHECK (cp_points >= 0),
          replacement_days INTEGER NOT NULL DEFAULT 7,
          distribution_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          status VARCHAR(20) NOT NULL DEFAULT 'held',
          delivered_at TIMESTAMP,
          release_at TIMESTAMP,
          processing_at TIMESTAMP,
          credited_at TIMESTAMP,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          UNIQUE (share_point_id)
        );
        ALTER TABLE dbo.commerza_order_cp_holds ADD COLUMN IF NOT EXISTS buyer_clid BIGINT;
        ALTER TABLE dbo.commerza_order_cp_holds ADD COLUMN IF NOT EXISTS buyer_member_regno BIGINT;
        ALTER TABLE dbo.commerza_order_cp_holds ADD COLUMN IF NOT EXISTS distribution_json JSONB NOT NULL DEFAULT '{}'::jsonb;
        ALTER TABLE dbo.commerza_order_cp_holds ADD COLUMN IF NOT EXISTS processing_at TIMESTAMP;
        CREATE INDEX IF NOT EXISTS ix_commerza_order_cp_holds_due
          ON dbo.commerza_order_cp_holds (status, release_at);
        CREATE TABLE IF NOT EXISTS dbo.commerza_order_cp_distributions (
          hold_id BIGINT PRIMARY KEY REFERENCES dbo.commerza_order_cp_holds(id) ON DELETE CASCADE,
          buyer_gross NUMERIC(12,2) NOT NULL DEFAULT 0,
          buyer_net NUMERIC(12,2) NOT NULL DEFAULT 0,
          direct_gross NUMERIC(12,2) NOT NULL DEFAULT 0,
          direct_net NUMERIC(12,2) NOT NULL DEFAULT 0,
          generation_gross NUMERIC(12,2) NOT NULL DEFAULT 0,
          generation_paid NUMERIC(12,2) NOT NULL DEFAULT 0,
          admin_pool NUMERIC(12,2) NOT NULL DEFAULT 0,
          generation_levels_paid INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        ALTER TABLE dbo.commerza_share_point_conversions
          ADD COLUMN IF NOT EXISTS order_cp_hold_id BIGINT;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_share_point_conversion_order_hold
          ON dbo.commerza_share_point_conversions (order_cp_hold_id)
          WHERE order_cp_hold_id IS NOT NULL;
      `);
    })().catch((e) => { orderCpSchemaReady = null; throw e; });
  }
  return orderCpSchemaReady;
}

/** Reserve all share-link CP for a shop order before the shop accepts it. */
async function reserveOrderSharePoints(orderId, pmid) {
  await ensureOrderCpSchema();
  return db.tx(DB, async (t) => {
    const order = await t.queryOne(
      'SELECT id, pmid, fulfillment_status FROM dbo.commerza_orders WHERE id = @id AND pmid = @pmid FOR UPDATE',
      { id: orderId, pmid }
    );
    if (!order) return { error: 'ORDER_NOT_FOUND' };
    const existing = await t.queryOne(
      `SELECT status, COALESCE(SUM(cp_points), 0)::numeric(12,2) AS cp
       FROM dbo.commerza_order_cp_holds WHERE order_id = @id GROUP BY status LIMIT 1`,
      { id: orderId }
    );
    if (existing) return { requiredCp: Number(existing.cp || 0), alreadyReserved: true };

    const points = await t.query(
      `SELECT id, sprid, sharer_regno, sharer_pmid, buyer_clid, points, seller_offered_amount,
              abpid, COALESCE(sharer_percent, 50) AS sharer_percent,
              0::numeric(5,2) AS gen_percent,
              COALESCE(admin_percent, 50) AS admin_percent
       FROM dbo.commerza_share_points
       WHERE order_id = @id AND status = 'pending' AND (points > 0 OR seller_offered_amount > 0)
       ORDER BY id FOR UPDATE`,
      { id: orderId }
    );
    if (!points.length) return { requiredCp: 0, alreadyReserved: false };
    if (points.some((row) => !Number(row.buyer_clid || 0))) return { error: 'CP_CUSTOMER_REQUIRED' };

    const sprids = [...new Set(points.map((p) => Number(p.sprid)).filter((n) => n > 0))];
    const productRows = sprids.length ? await t.query(
      `SELECT sprid, GREATEST(0, COALESCE(replacementday, 7))::int AS replacement_days
       FROM dbo.ims_subproduct WHERE sprid = ANY(@sprids::bigint[])`,
      { sprids }
    ) : [];
    const daysBySprid = new Map(productRows.map((r) => [Number(r.sprid), Number(r.replacement_days || 0)]));
    const buyerClids = [...new Set(points.map((p) => Number(p.buyer_clid || 0)).filter((n) => n > 0))];
    const buyerRows = buyerClids.length ? await t.query(
      'SELECT clid, COALESCE(member_regno, 0)::bigint AS member_regno FROM dbo.tbl_customerlogin WHERE clid = ANY(@clids::bigint[])',
      { clids: buyerClids }
    ) : [];
    const buyerRegnoByClid = new Map(buyerRows.map((r) => [Number(r.clid), Number(r.member_regno || 0)]));
    const { memberRegnoForPartner } = require('./memberAccount');
    const beneficiaryByPmid = new Map();
    for (const row of points) {
      if (Number(row.sharer_regno || 0) > 0) continue;
      const sharerPmid = Number(row.sharer_pmid || 0);
      if (!sharerPmid) return { error: 'CP_RECIPIENT_MISSING' };
      if (!beneficiaryByPmid.has(sharerPmid)) {
        beneficiaryByPmid.set(sharerPmid, await memberRegnoForPartner(sharerPmid));
      }
      if (!Number(beneficiaryByPmid.get(sharerPmid) || 0)) return { error: 'CP_RECIPIENT_MISSING' };
    }
    const beneficiaryRegnos = [...new Set(points.map((row) => Number(
      row.sharer_regno || beneficiaryByPmid.get(Number(row.sharer_pmid || 0)) || 0
    )).filter((n) => n > 0))];
    const validBeneficiaries = beneficiaryRegnos.length ? await db.query(
      'affiliate',
      'SELECT regno FROM dbo.member_master WHERE regno = ANY(@regnos::bigint[])',
      { regnos: beneficiaryRegnos }
    ) : [];
    if (validBeneficiaries.length !== beneficiaryRegnos.length) return { error: 'CP_RECIPIENT_MISSING' };

    const requiredCp = Number(points.reduce((sum, row) => sum + Number(row.seller_offered_amount || row.points || 0), 0).toFixed(2));
    await t.exec(
      `INSERT INTO dbo.commerza_seller_cp_wallet (pmid, credit_cp, used_cp, available_cp, reserved_cp, updated_at)
       VALUES (@pmid, 0, 0, 0, 0, NOW()) ON CONFLICT (pmid) DO NOTHING`,
      { pmid }
    );
    const wallet = await t.queryOne(
      'SELECT available_cp FROM dbo.commerza_seller_cp_wallet WHERE pmid = @pmid FOR UPDATE',
      { pmid }
    );
    const availableCp = Number(wallet?.available_cp || 0);
    if (availableCp < requiredCp) return { error: 'CP_INSUFFICIENT', requiredCp, availableCp };

    await t.exec(
      `UPDATE dbo.commerza_seller_cp_wallet
       SET available_cp = available_cp - @cp, reserved_cp = reserved_cp + @cp, updated_at = NOW()
       WHERE pmid = @pmid`,
      { pmid, cp: requiredCp }
    );
    for (const row of points) {
      const beneficiaryRegno = Number(row.sharer_regno || beneficiaryByPmid.get(Number(row.sharer_pmid || 0)) || 0);
      const totalOffered = Number(row.seller_offered_amount || row.points || 0);
      const distJson = JSON.stringify({
        abpid: row.abpid ? Number(row.abpid) : null,
        sharerPercent: Number(row.sharer_percent ?? 50),
        genPercent: Number(row.gen_percent ?? 40),
        adminPercent: Number(row.admin_percent ?? 10),
        totalOffered,
      });
      await t.exec(
        `INSERT INTO dbo.commerza_order_cp_holds
           (order_id, share_point_id, pmid, sprid, beneficiary_regno, buyer_clid, buyer_member_regno, cp_points, replacement_days, distribution_json, status)
         VALUES (@orderId, @sharePointId, @pmid, @sprid, @regno, @buyerClid, @buyerRegno, @cp, @days, @distJson::jsonb, 'held')
         ON CONFLICT (share_point_id) DO NOTHING`,
        {
          orderId, sharePointId: Number(row.id), pmid, sprid: Number(row.sprid), regno: beneficiaryRegno,
          buyerClid: Number(row.buyer_clid || 0) || null,
          buyerRegno: buyerRegnoByClid.get(Number(row.buyer_clid || 0)) || null,
          cp: totalOffered, days: daysBySprid.get(Number(row.sprid)) ?? 7,
          distJson,
        }
      );
    }
    return { requiredCp, availableCp, alreadyReserved: false };
  });
}

/** Release held CP for an order that was cancelled/returned before payout. */
async function releaseOrderSharePoints(orderId) {
  await ensureOrderCpSchema();
  return db.tx(DB, async (t) => {
    const holds = await t.query(
      `SELECT id, pmid, cp_points FROM dbo.commerza_order_cp_holds
       WHERE order_id = @id AND status IN ('held','waiting') FOR UPDATE`,
      { id: orderId }
    );
    const byPmid = new Map();
    for (const h of holds) byPmid.set(Number(h.pmid), Number(((byPmid.get(Number(h.pmid)) || 0) + Number(h.cp_points || 0)).toFixed(2)));
    for (const [pmid, cp] of byPmid) {
      await t.exec(
        `UPDATE dbo.commerza_seller_cp_wallet
         SET available_cp = available_cp + @cp,
             reserved_cp = GREATEST(0, reserved_cp - @cp), updated_at = NOW()
         WHERE pmid = @pmid`,
        { pmid, cp }
      );
    }
    await t.exec(
      `UPDATE dbo.commerza_order_cp_holds SET status = 'released'
       WHERE order_id = @id AND status IN ('held','waiting')`, { id: orderId }
    );
    await t.exec(
      `UPDATE dbo.commerza_share_points SET status = 'reversed'
       WHERE order_id = @id AND status = 'pending'`, { id: orderId }
    );
    return { releasedCp: Number([...byPmid.values()].reduce((a, b) => a + b, 0).toFixed(2)) };
  });
}

/** Start the product's replacement/return clock when delivery completes. */
async function markOrderSharePointsDelivered(orderId) {
  await ensureOrderCpSchema();
  await db.exec(
    DB,
    `UPDATE dbo.commerza_order_cp_holds
     SET status = 'waiting', delivered_at = COALESCE(delivered_at, NOW()),
         release_at = COALESCE(release_at, NOW() + make_interval(days => (
           SELECT COALESCE(MAX(h2.replacement_days), 7) FROM dbo.commerza_order_cp_holds h2 WHERE h2.order_id = @id
         )))
     WHERE order_id = @id AND status = 'held'`,
    { id: orderId }
  );
}

async function creditOrderCpSplit(hold) {
  const { round2, deductAdminAndTds, creditMemberIncomeWallet, insertMoneyStatement } = require('./cashbackSplit');
  const { getGenerationUplineParents } = require('./generationTree');
  const regno = Number(hold.beneficiary_regno || 0);
  const clid = Number(hold.buyer_clid || 0);
  const buyerRegno = Number(hold.buyer_member_regno || 0);
  const totalCp = round2(Number(hold.cp_points || 0) * CP_TO_RUPEE);
  if (!clid) throw new Error('The buyer must have a signed-in customer account to receive the order CP share.');
  if (!regno || !(totalCp > 0)) throw new Error('The share-link referrer is not linked to a member account.');

  let dist = hold.distribution_json && typeof hold.distribution_json === 'object' ? hold.distribution_json : {};
  if (dist.sharerPercent === undefined) {
    const spRow = await db.queryOne(
      DB,
      'SELECT sharer_percent, gen_percent, admin_percent FROM dbo.commerza_share_points WHERE id = @id LIMIT 1',
      { id: Number(hold.share_point_id || 0) }
    );
    dist = {
      sharerPercent: Number(spRow?.sharer_percent ?? 50),
      genPercent: Number(spRow?.gen_percent ?? 40),
      adminPercent: Number(spRow?.admin_percent ?? 10),
    };
  }
  const sharerPct = Math.max(0, Math.min(100, Number(dist.sharerPercent ?? 50)));
  const genPct = 0;
  const sharerGross = round2((totalCp * sharerPct) / 100);
  const genPoolGross = 0;
  const adminBaseGross = round2(Math.max(0, totalCp - sharerGross));

  const trace = `ORDER-CP-${hold.id}`;
  const sharerPayout = deductAdminAndTds(sharerGross);
  let sharerCredited = false;
  if (sharerPayout.net > 0) {
    await db.tx('affiliate', async (tAff) => {
      const refNo = `${trace}-SHARER`;
      if (await tAff.scalar('SELECT 1 FROM dbo.money_statements WHERE traceno = @refNo LIMIT 1', { refNo })) return;
      const mem = await tAff.queryOne("SELECT COALESCE(NULLIF(loginid,''), NULLIF(username,''), 'CG'||regno::text) AS login FROM dbo.member_master WHERE regno = @r", { r: regno });
      const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
        regno, loginid: mem?.login || `CG${regno}`,
        gross: sharerPayout.gross, adminCharge: sharerPayout.adminCharge, tds: sharerPayout.tdsAmount, net: sharerPayout.net,
        extraColumn: 'referralincome',
      });
      await insertMoneyStatement(tAff, {
        regno, crAmount: sharerPayout.net, adminCharge: sharerPayout.adminCharge, tds: sharerPayout.tdsAmount,
        oldBal, balance: newBal,
        remarks: `Affiliate Product Share (${sharerPct}%) · Order #${hold.order_id}`,
        refNo, typeId: 40, transactionType: 2,
      });
      sharerCredited = true;
    });
  }

  const perLevelGross = round2(genPoolGross / 10);
  const parents = (buyerRegno > 0 && perLevelGross > 0)
    ? await getGenerationUplineParents(buyerRegno, 10, { includeSelf: false, eligibleOnly: true })
    : [];
  let allocatedGenGross = 0;
  let levelsPaid = 0;

  if (parents.length > 0 && perLevelGross > 0) {
    const levelPayout = deductAdminAndTds(perLevelGross);
    const opid = `CPH-${hold.id}`;
    const commPer = totalCp > 0 ? round2((perLevelGross / totalCp) * 100) : 0;
    for (const parent of parents) {
      if (levelPayout.net <= 0) continue;
      await db.tx('affiliate', async (tAff) => {
        const refNo = `${trace}-GEN-L${parent.level}`;
        if (await tAff.scalar('SELECT 1 FROM dbo.money_statements WHERE traceno = @refNo LIMIT 1', { refNo })) return;
        const pMem = await tAff.queryOne("SELECT COALESCE(NULLIF(loginid,''), NULLIF(username,''), 'CG'||regno::text) AS login FROM dbo.member_master WHERE regno = @r", { r: parent.regno });
        const bMem = await tAff.queryOne("SELECT COALESCE(NULLIF(loginid,''), NULLIF(username,''), 'CG'||regno::text) AS login FROM dbo.member_master WHERE regno = @r", { r: buyerRegno });
        const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
          regno: parent.regno, loginid: pMem?.login || `CG${parent.regno}`,
          gross: levelPayout.gross, adminCharge: levelPayout.adminCharge, tds: levelPayout.tdsAmount, net: levelPayout.net,
          extraColumn: 'levelincome',
        });
        await insertMoneyStatement(tAff, {
          regno: parent.regno, crAmount: levelPayout.net, adminCharge: levelPayout.adminCharge, tds: levelPayout.tdsAmount,
          oldBal, balance: newBal,
          remarks: `Affiliate Order Gen L${parent.level} · Order #${hold.order_id}`,
          refNo, typeId: 41, transactionType: 2,
        });
        await tAff.exec("SELECT pg_advisory_xact_lock(hashtext('level_income_liid'))");
        if (!(await tAff.scalar('SELECT 1 FROM dbo.level_income WHERE opid = @opid AND level = @level LIMIT 1', { opid, level: parent.level }))) {
          const liid = Number(await tAff.scalar('SELECT COALESCE(MAX(liid), 0) + 1 FROM dbo.level_income'));
          await tAff.exec(
            `INSERT INTO dbo.level_income
               (liid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip,
                kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, tds_section_id, levelincometype, ishold, kid)
             VALUES
               (@liid, @opid, @from, @to, @amt, @net, @level, 'Affiliate Order Generation', NOW(), @remark, 0, true, true, false,
                @amt, @per, @tds, 5, @adm, 5, 1, 0, 1, 0, 0)`,
            {
              liid, opid,
              from: String(bMem?.login || `CG${buyerRegno}`).slice(0, 30),
              to: String(pMem?.login || `CG${parent.regno}`).slice(0, 30),
              amt: totalCp, net: levelPayout.net, level: parent.level, per: commPer,
              tds: levelPayout.tdsAmount, adm: levelPayout.adminCharge,
              remark: `Affiliate Gen L${parent.level}: Order #${hold.order_id}`.slice(0, 75),
            }
          );
        }
      });
      allocatedGenGross = round2(allocatedGenGross + perLevelGross);
      levelsPaid += 1;
    }
  }

  const unallocatedGenGross = round2(Math.max(0, genPoolGross - allocatedGenGross));
  const adminPool = round2(adminBaseGross + unallocatedGenGross);

  return {
    buyerGross: 0, buyerNet: 0,
    directGross: sharerPayout.gross, directNet: sharerCredited ? sharerPayout.net : sharerPayout.net,
    generationGross: genPoolGross, generationPaid: allocatedGenGross,
    adminPool,
    generationLevelsPaid: levelsPaid,
  };
}

/** Convert due holds once. The money statement trace makes cross-database retries safe. */
async function processExpiredOrderSharePoints(orderId = null) {
  await ensureOrderCpSchema();
  // Backfill any order accepted before CP holds existed. A low balance leaves it pending here;
  // the next worker run retries after an admin-approved top-up.
  const unreserved = await db.query(
    DB,
    `SELECT o.id, o.pmid FROM dbo.commerza_orders o
     WHERE o.fulfillment_status = 'delivered' AND lower(o.payment_status) IN ('paid','cod_paid')
       AND (@orderId::int IS NULL OR o.id = @orderId)
       AND EXISTS (SELECT 1 FROM dbo.commerza_share_points sp WHERE sp.order_id = o.id AND sp.status = 'pending' AND (sp.points > 0 OR sp.seller_offered_amount > 0))
       AND NOT EXISTS (SELECT 1 FROM dbo.commerza_order_cp_holds h WHERE h.order_id = o.id)
     ORDER BY o.id LIMIT 100`,
    { orderId: orderId == null ? null : Number(orderId) }
  );
  for (const order of unreserved) {
    const result = await reserveOrderSharePoints(Number(order.id), Number(order.pmid));
    if (!result.error && Number(result.requiredCp || 0) > 0) await markOrderSharePointsDelivered(Number(order.id));
  }
  const candidates = await db.query(
    DB,
    `SELECT h.id FROM dbo.commerza_order_cp_holds h
     JOIN dbo.commerza_orders o ON o.id = h.order_id
     WHERE h.status = 'waiting' AND h.release_at <= NOW()
       AND o.fulfillment_status = 'delivered' AND lower(o.payment_status) IN ('paid','cod_paid')
       AND COALESCE(o.return_status, 'none') <> 'requested'
       AND (@orderId::int IS NULL OR h.order_id = @orderId)
     ORDER BY h.id LIMIT 100`,
    { orderId: orderId == null ? null : Number(orderId) }
  );
  await db.exec(DB,
    `UPDATE dbo.commerza_order_cp_holds SET status = 'waiting', processing_at = NULL
     WHERE status = 'processing' AND processing_at < NOW() - INTERVAL '30 minutes'`);
  for (const candidate of candidates) {
    const hold = await db.tx(DB, async (t) => {
      const row = await t.queryOne(
        `SELECT h.*, o.fulfillment_status, o.payment_status, o.return_status
         FROM dbo.commerza_order_cp_holds h JOIN dbo.commerza_orders o ON o.id = h.order_id
         WHERE h.id = @id FOR UPDATE OF h`,
        { id: candidate.id }
      );
      if (!row || row.status !== 'waiting' || !row.release_at || new Date(row.release_at) > new Date()
        || row.fulfillment_status !== 'delivered' || !['paid', 'cod_paid'].includes(String(row.payment_status || '').toLowerCase())
        || String(row.return_status || 'none').toLowerCase() === 'requested') return null;
      await t.exec("UPDATE dbo.commerza_order_cp_holds SET status = 'processing', processing_at = NOW() WHERE id = @id", { id: row.id });
      return row;
    });
    if (!hold) continue;
    try {
      const distribution = await creditOrderCpSplit(hold);
      await db.tx(DB, async (t) => {
        const current = await t.queryOne('SELECT * FROM dbo.commerza_order_cp_holds WHERE id = @id FOR UPDATE', { id: hold.id });
        if (!current || current.status !== 'processing') return;
        await t.exec(
          `INSERT INTO dbo.commerza_order_cp_distributions
             (hold_id, buyer_gross, buyer_net, direct_gross, direct_net, generation_gross, generation_paid, admin_pool, generation_levels_paid)
           VALUES (@id, @buyerGross, @buyerNet, @directGross, @directNet, @generationGross, @generationPaid, @adminPool, @levels)
           ON CONFLICT (hold_id) DO UPDATE SET
             buyer_gross = EXCLUDED.buyer_gross, buyer_net = EXCLUDED.buyer_net,
             direct_gross = EXCLUDED.direct_gross, direct_net = EXCLUDED.direct_net,
             generation_gross = EXCLUDED.generation_gross, generation_paid = EXCLUDED.generation_paid,
             admin_pool = EXCLUDED.admin_pool, generation_levels_paid = EXCLUDED.generation_levels_paid`,
          { id: Number(current.id), ...distribution }
        );
        await t.exec(
          `UPDATE dbo.commerza_seller_cp_wallet
           SET reserved_cp = GREATEST(0, reserved_cp - @cp), used_cp = used_cp + @cp, updated_at = NOW()
           WHERE pmid = @pmid`,
          { pmid: Number(current.pmid), cp: Number(current.cp_points) }
        );
        await t.exec(
          `UPDATE dbo.commerza_share_points SET status = 'credited', credited_at = COALESCE(credited_at, NOW())
           WHERE id = @id AND status = 'pending'`,
          { id: Number(current.share_point_id) }
        );
        // Partner share CP would otherwise remain convertible a second time from the Share CP page.
        const share = await t.queryOne(
          'SELECT sharer_pmid FROM dbo.commerza_share_points WHERE id = @id', { id: Number(current.share_point_id) }
        );
        if (Number(share?.sharer_pmid || 0) > 0) {
          await t.exec(
            `INSERT INTO dbo.commerza_share_point_conversions
               (sharer_pmid, member_regno, points, amount, destination, status, order_cp_hold_id, completed_at)
             VALUES (@pmid, @regno, @points, @amount, 'commission', 'completed', @holdId, NOW())
             ON CONFLICT (order_cp_hold_id) WHERE order_cp_hold_id IS NOT NULL DO NOTHING`,
            {
              pmid: Number(share.sharer_pmid), regno: Number(current.beneficiary_regno), points: Number(share.points || 0),
              amount: Number(share.points || 0) * CP_TO_RUPEE, holdId: Number(current.id),
            }
          );
        }
        await t.exec(
          `UPDATE dbo.commerza_order_cp_holds SET status = 'credited', credited_at = NOW(),
             processing_at = NULL, distribution_json = @distribution::jsonb WHERE id = @id`,
          { id: Number(current.id), distribution: JSON.stringify(distribution) }
        );
      });
    } catch (e) {
      await db.exec(DB, "UPDATE dbo.commerza_order_cp_holds SET status = 'waiting', processing_at = NULL WHERE id = @id AND status = 'processing'", { id: hold.id }).catch(() => { });
      console.error('[share-points] delayed CP payout failed', hold.id, e.message);
    }
  }
}

/** Periodic worker: the return/replacement window is measured from delivery, not acceptance. */
function startOrderSharePointWorker({ intervalMs = 5 * 60 * 1000 } = {}) {
  const timer = setInterval(() => {
    processExpiredOrderSharePoints().catch((e) => console.error('[share-points] due CP worker failed', e.message));
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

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

/** Storefront address used in share links (SHOPPING_SITE_URL / STOREFRONT_URL, else https://zzoon.in). */
function storefrontBaseUrl() {
  const configured = String(process.env.STOREFRONT_URL || config.app?.ShoppingSite || '').trim().replace(/\/+$/, '');
  return configured || 'https://zzoon.in';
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
      `SELECT DISTINCT ON (sprid) abpid, sprid, bonus_type, bonus_value,
              COALESCE(member_share_percent, 50) AS member_share_percent,
              COALESCE(generation_share_percent, 40) AS generation_share_percent
       FROM dbo.affiliate_bonus_on_product
       WHERE sprid = ANY(@sprids::bigint[])
         AND UPPER(TRIM(COALESCE(status, ''))) = 'A'
         AND COALESCE(is_active, false) = true
         AND (starts_on IS NULL OR starts_on <= NOW())
         AND (expires_on IS NULL OR expires_on > NOW())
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

    let abpid = null;
    let sharerPct = 50;
    let genPct = 0;
    let adminPct = 50;

    if (aff) {
      abpid = Number(aff.abpid);
      const unitPrice = Number(it.price || it.unitPrice || priceBySprid.get(sprid) || 0);
      const bVal = Number(aff.bonus_value || 0);
      const offeredPerUnit = String(aff.bonus_type || '').toUpperCase() === 'P'
        ? (unitPrice * bVal) / 100
        : bVal;
      sharerPct = Math.max(0, Math.min(100, Number(aff.member_share_percent ?? 50)));
      genPct = 0;
      adminPct = Math.round(Math.max(0, 100 - sharerPct) * 100) / 100;
      sellerOfferedTotal = Number((offeredPerUnit * qty).toFixed(2));
      memberPoints = Number(((sellerOfferedTotal * sharerPct) / 100).toFixed(2));
      genPool = Number(((sellerOfferedTotal * genPct) / 100).toFixed(2));
      perUnit = Number((memberPoints / qty).toFixed(2));
    } else {
      perUnit = cpBySprid.get(sprid) || 0;
      memberPoints = Number((perUnit * qty).toFixed(2));
      sellerOfferedTotal = memberPoints;
      sharerPct = 100;
      genPct = 0;
      adminPct = 0;
    }

    if (memberPoints <= 0 && sellerOfferedTotal <= 0) continue;
    const adminShare = Number(Math.max(0, sellerOfferedTotal - memberPoints - genPool).toFixed(2));
    const ref = sharersBySprid.get(sprid);
    await db.exec(DB,
      `INSERT INTO dbo.commerza_share_points
         (sharer_pmid, sharer_regno, buyer_clid, order_id, sprid, product_title, quantity, points_per_unit, points, seller_offered_amount, admin_share_amount, generation_pool_amount, abpid, sharer_percent, gen_percent, admin_percent, status)
       VALUES (@pmid, @regno, @buyer, @orderId, @sprid, @title, @qty, @perUnit, @points, @sellerOffered, @adminShare, @genPool, @abpid, @sharerPct, @genPct, @adminPct, 'pending')
       ON CONFLICT (order_id, sprid) DO NOTHING`,
      {
        pmid: ref.kind === 'partner' ? ref.id : null,
        regno: ref.kind === 'member' ? ref.id : null,
        buyer: buyerClid || null, orderId, sprid,
        title: String(it.name || it.title || '').slice(0, 300), qty, perUnit, points: memberPoints,
        sellerOffered: sellerOfferedTotal, adminShare, genPool,
        abpid, sharerPct, genPct, adminPct,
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
  await ensureOrderCpSchema();
  const order = await db.queryOne(DB,
    'SELECT id, pmid, payment_status, fulfillment_status FROM dbo.commerza_orders WHERE id = @id', { id: orderId });
  if (!order) return;
  const fulfilment = String(order.fulfillment_status || '').toLowerCase();
  const payment = String(order.payment_status || '').toLowerCase();
  const hasOrderHold = await db.scalar(
    DB, 'SELECT 1 FROM dbo.commerza_order_cp_holds WHERE order_id = @id LIMIT 1', { id: order.id }
  );
  if (!hasOrderHold && fulfilment !== 'cancelled') {
    const hasPendingOrderCp = await db.scalar(
      DB, "SELECT 1 FROM dbo.commerza_share_points WHERE order_id = @id AND status = 'pending' AND (points > 0 OR seller_offered_amount > 0) LIMIT 1", { id: order.id }
    );
    if (hasPendingOrderCp) {
      const reserved = await reserveOrderSharePoints(Number(order.id), Number(order.pmid));
      if (reserved.error) {
        console.warn('[share-points] unreserved order CP cannot be held yet', order.id, reserved.error);
        return;
      }
    }
  }
  const hasHoldAfterReserve = hasOrderHold || await db.scalar(
    DB, 'SELECT 1 FROM dbo.commerza_order_cp_holds WHERE order_id = @id LIMIT 1', { id: order.id }
  );
  if (hasHoldAfterReserve) {
    if (fulfilment === 'cancelled') {
      await releaseOrderSharePoints(order.id);
      return;
    }
    if (fulfilment === 'delivered') {
      await markOrderSharePointsDelivered(order.id);
      if (['paid', 'cod_paid'].includes(payment)) await processExpiredOrderSharePoints(order.id);
    }
    return;
  }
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
        const parents = perLevel > 0
          ? await require('./generationTree').getGenerationUplineParents(regno, 10, { includeSelf: true, eligibleOnly: true })
          : [];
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
      { cid: conversion.id, err: String(e.message || e).slice(0, 500) }).catch(() => { });
    throw e.status ? e : httpError('Could not credit the wallet. Your CP was not used; please try again.', 500);
  }
  await db.exec(DB,
    "UPDATE dbo.commerza_share_point_conversions SET status = 'completed', completed_at = NOW() WHERE id = @cid",
    { cid: conversion.id });
  return { id: conversion.id, points: pts, amount, destination };
}

let lastRevokeExpiredAt = 0;
async function revokeExpiredAffiliateBonuses(force = false) {
  const now = Date.now();
  if (!force && now - lastRevokeExpiredAt < 30000) return 0;
  lastRevokeExpiredAt = now;
  const expired = await db.query(
    DB,
    `UPDATE dbo.affiliate_bonus_on_product
     SET status = 'E',
         is_active = false,
         remark = 'Expired & auto-revoked',
         updated_on = NOW()
     WHERE UPPER(TRIM(COALESCE(status, ''))) = 'A'
       AND expires_on IS NOT NULL
       AND expires_on <= NOW()
     RETURNING abpid, sprid, merchant_id, bonus_type, bonus_value, redeem_after_days, member_share_percent, generation_share_percent, starts_on, expires_on`
  ).catch(() => []);
  for (const r of expired) {
    const pct = Number(r.member_share_percent ?? 50);
    const adminPct = Math.round(Math.max(0, 100 - pct) * 100) / 100;
    await db.exec(
      DB,
      `INSERT INTO dbo.affiliate_bonus_history
         (abpid, sprid, merchant_id, action, bonus_type, bonus_value, redeem_after_days, member_share_percent, generation_share_percent, admin_share_percent, starts_on, expires_on, actor_name, actor_login, actor_role, remark)
       VALUES
         (@abpid, @sprid, @pmid, 'Expired (Auto-Revoked)', @type, @val, @days, @pct, 0, @adminPct, @startsOn, @expiresOn, 'System', 'system', 'System', 'Expired & auto-revoked')`,
      {
        abpid: Number(r.abpid), sprid: Number(r.sprid), pmid: r.merchant_id ? Number(r.merchant_id) : null,
        type: String(r.bonus_type || 'F'), val: Number(r.bonus_value || 0), days: Number(r.redeem_after_days || 0),
        pct, adminPct, startsOn: r.starts_on || null, expiresOn: r.expires_on || null,
      }
    ).catch(() => {});
  }
  return expired.length;
}

module.exports = {
  convertSharePoints,
  parseCashbackPoints,
  assertCashbackWithinMrp,
  ensureOrderCpSchema,
  reserveOrderSharePoints,
  releaseOrderSharePoints,
  markOrderSharePointsDelivered,
  processExpiredOrderSharePoints,
  startOrderSharePointWorker,
  makePartnerShareCode,
  makeMemberShareCode,
  parseShareCode,
  storefrontBaseUrl,
  productShareUrl,
  shareRefsFromItems,
  recordOrderSharePoints,
  settleOrderSharePoints,
  partnerSharePoints,
  parseShareCode,
  revokeExpiredAffiliateBonuses,
};
