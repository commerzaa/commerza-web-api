'use strict';
const db = require('../db');
const { hasActivePaidPackage } = require('./memberAccount');

const PAIR_MIN_PACKAGE_AMOUNT = 1000;
const PAIR_MATCH_RATE = 200;
const MAX_PAIRS_PER_DAY = 25;

function normalizeSide(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'L' || s === '1' || s === 'LEFT') return 'L';
  if (s === 'R' || s === '2' || s === 'RIGHT') return 'R';
  return '';
}

function memberDisplayName(row) {
  return [row?.fname, row?.lname].map((v) => String(v || '').trim()).filter(Boolean).join(' ')
    || String(row?.loginid || row?.username || `CO${row?.regno || ''}`);
}

/**
 * Fetches a member's binary placement chain from affiliate.dbo.member_master up to root.
 */
async function loadBinaryChain(buyerRegno) {
  const buyer = await db.queryOne(
    'affiliate',
    `SELECT regno, COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS loginid,
            fname, lname, COALESCE(parentregno, 0) AS parentregno, side
     FROM member_master WHERE regno = @r LIMIT 1`,
    { r: buyerRegno }
  );
  if (!buyer) return { buyer: null, chain: [] };

  const chain = [];
  const visited = new Set([Number(buyer.regno)]);
  let currentParent = Number(buyer.parentregno || 0);
  let childLeg = normalizeSide(buyer.side);

  for (let depth = 0; depth < 200 && currentParent > 0; depth += 1) {
    if (visited.has(currentParent) || !childLeg) break;
    visited.add(currentParent);
    const anc = await db.queryOne(
      'affiliate',
      `SELECT regno, COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CO' || regno::text) AS loginid,
              fname, lname, COALESCE(parentregno, 0) AS parentregno, side
       FROM member_master WHERE regno = @r LIMIT 1`,
      { r: currentParent }
    );
    if (!anc) break;
    chain.push({
      ancestorRegno: Number(anc.regno),
      ancestorLogin: String(anc.loginid || ''),
      ancestorName: memberDisplayName(anc),
      ancestorParentRegno: Number(anc.parentregno || 0),
      ancestorSide: normalizeSide(anc.side) || null,
      childLeg,
    });
    currentParent = Number(anc.parentregno || 0);
    childLeg = normalizeSide(anc.side);
  }
  return { buyer, chain };
}

/** Upserts a node in commerza_binary_tree_nodes if not already present (used for upline ancestors without paid packages). */
async function ensureTreeNode(t, { regno, loginid, memberName, parentRegno, side }) {
  await t.exec(
    `INSERT INTO dbo.commerza_binary_tree_nodes (regno, loginid, member_name, parent_regno, side)
     VALUES (@regno, @loginid, @memberName, @parentRegno, @side)
     ON CONFLICT (regno) DO UPDATE
     SET loginid = COALESCE(NULLIF(EXCLUDED.loginid, ''), dbo.commerza_binary_tree_nodes.loginid),
         member_name = COALESCE(NULLIF(EXCLUDED.member_name, ''), dbo.commerza_binary_tree_nodes.member_name),
         parent_regno = CASE WHEN EXCLUDED.parent_regno > 0 THEN EXCLUDED.parent_regno ELSE dbo.commerza_binary_tree_nodes.parent_regno END,
         side = COALESCE(EXCLUDED.side, dbo.commerza_binary_tree_nodes.side)`,
    { regno, loginid: loginid || '', memberName: memberName || '', parentRegno: parentRegno || 0, side: side || null }
  );
}

/**
 * Credits binary pair income and updates Left/Right carry-forward counters in affiliate.dbo.member_performance.
 */
async function syncAffiliatePairPerformance({
  regno, addedLeft, addedRight, pairsMatched, flushedPairs = 0, pairIncome, closingLeft, closingRight,
  redirectedToAdmin = false, companyRegno = 100001,
}) {
  const memberIncome = redirectedToAdmin ? 0 : pairIncome;
  return db.tx('affiliate', async (t) => {
    const updated = await t.exec(
      `UPDATE member_performance
       SET cfl = @cfl,
           cfr = @cfr,
           tlpaircount = COALESCE(tlpaircount, 0) + @addL,
           trpaircount = COALESCE(trpaircount, 0) + @addR,
           paidpair = COALESCE(paidpair, 0) + @pairs,
           paidpaircount = COALESCE(paidpaircount, 0) + @pairs,
           fulshpairs = COALESCE(fulshpairs, 0) + @flushed,
           pairincome = COALESCE(pairincome, 0) + @income,
           availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @income,
           totalincome = COALESCE(totalincome, 0) + @income,
           currentincome = COALESCE(currentincome, 0) + @income
       WHERE regno = @r`,
      {
        r: regno,
        cfl: closingLeft,
        cfr: closingRight,
        addL: addedLeft,
        addR: addedRight,
        pairs: pairsMatched,
        flushed: flushedPairs,
        income: memberIncome,
      }
    );
    if (!updated) {
      await t.exec(
        `INSERT INTO member_performance
           (regno, cfl, cfr, tlpaircount, trpaircount, paidpair, paidpaircount, fulshpairs, pairincome,
            availablecommissionwallet, totalincome, currentincome)
         VALUES (@r, @cfl, @cfr, @addL, @addR, @pairs, @pairs, @flushed, @income, @income, @income, @income)`,
        {
          r: regno,
          cfl: closingLeft,
          cfr: closingRight,
          addL: addedLeft,
          addR: addedRight,
          pairs: pairsMatched,
          flushed: flushedPairs,
          income: memberIncome,
        }
      );
    }
    if (redirectedToAdmin && pairIncome > 0 && companyRegno > 0) {
      const compUpdated = await t.exec(
        `UPDATE member_performance
         SET pairincome = COALESCE(pairincome, 0) + @income,
             availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @income,
             totalincome = COALESCE(totalincome, 0) + @income,
             currentincome = COALESCE(currentincome, 0) + @income
         WHERE regno = @r`,
        { r: companyRegno, income: pairIncome }
      );
      if (!compUpdated) {
        await t.exec(
          `INSERT INTO member_performance
             (regno, pairincome, availablecommissionwallet, totalincome, currentincome)
           VALUES (@r, @income, @income, @income, @income)`,
          { r: companyRegno, income: pairIncome }
        );
      }
    }
  });
}

/**
 * Records a member's package activation in commerza_binary_tree_nodes and queues +1 Left/Right
 * on each upline ancestor's pending_left / pending_right for the daily pair settlement.
 * If this member node was already counted (`pair_counted = true`), it will NOT be counted again.
 * Never throws.
 */
async function processBinaryPairMatching({ source, purchaseId, buyerRegno, packageId, packageName, amountPaid }) {
  const regno = Number(buyerRegno || 0);
  const amount = Math.round(Math.max(0, Number(amountPaid) || 0) * 100) / 100;
  if (!regno || !purchaseId) return null;

  try {
    const { buyer, chain } = await loadBinaryChain(regno);
    if (!buyer) return null;

    const buyerLogin = String(buyer.loginid || '');
    const buyerName = memberDisplayName(buyer);
    const buyerParent = Number(buyer.parentregno || 0);
    const buyerSide = normalizeSide(buyer.side) || null;
    const eligible = amount >= PAIR_MIN_PACKAGE_AMOUNT;

    let countedNow = false;
    await db.tx('shopping', async (t) => {
      await t.exec(
        `INSERT INTO dbo.commerza_binary_tree_nodes
           (regno, loginid, member_name, parent_regno, side, package_id, package_name,
            activated_amount, is_pair_eligible, activated_at, updated_at)
         VALUES (@regno, @loginid, @memberName, @parentRegno, @side, @pkgId, @pkgName,
                 @amount, @eligible, NOW(), NOW())
         ON CONFLICT (regno) DO UPDATE
         SET loginid = EXCLUDED.loginid,
             member_name = EXCLUDED.member_name,
             parent_regno = CASE WHEN EXCLUDED.parent_regno > 0 THEN EXCLUDED.parent_regno ELSE dbo.commerza_binary_tree_nodes.parent_regno END,
             side = COALESCE(EXCLUDED.side, dbo.commerza_binary_tree_nodes.side),
             package_id = EXCLUDED.package_id,
             package_name = EXCLUDED.package_name,
             activated_amount = GREATEST(dbo.commerza_binary_tree_nodes.activated_amount, EXCLUDED.activated_amount),
             is_pair_eligible = dbo.commerza_binary_tree_nodes.is_pair_eligible OR EXCLUDED.is_pair_eligible,
             activated_at = COALESCE(dbo.commerza_binary_tree_nodes.activated_at, NOW()),
             updated_at = NOW()`,
        {
          regno,
          loginid: buyerLogin,
          memberName: buyerName,
          parentRegno: buyerParent,
          side: buyerSide,
          pkgId: packageId || null,
          pkgName: String(packageName || '').slice(0, 120),
          amount,
          eligible,
        }
      );

      if (!eligible || !chain.length) return;

      // Guarantee each member tree node is counted at most once.
      const claimed = await t.queryOne(
        `UPDATE dbo.commerza_binary_tree_nodes
         SET pair_counted = TRUE, updated_at = NOW()
         WHERE regno = @regno AND pair_counted = FALSE
         RETURNING regno`,
        { regno }
      );
      if (!claimed) return;
      countedNow = true;

      for (const hop of chain) {
        await ensureTreeNode(t, {
          regno: hop.ancestorRegno,
          loginid: hop.ancestorLogin,
          memberName: hop.ancestorName,
          parentRegno: hop.ancestorParentRegno,
          side: hop.ancestorSide,
        });
        await t.exec(
          `UPDATE dbo.commerza_binary_tree_nodes
           SET pending_left = pending_left + @addL,
               pending_right = pending_right + @addR,
               pending_members_json = COALESCE(pending_members_json, '[]'::jsonb) || @memberEntry::jsonb,
               updated_at = NOW()
           WHERE regno = @r`,
          {
            r: hop.ancestorRegno,
            addL: hop.childLeg === 'L' ? 1 : 0,
            addR: hop.childLeg === 'R' ? 1 : 0,
            memberEntry: JSON.stringify([{ regno, loginid: buyerLogin, side: hop.childLeg, amount }]),
          }
        );
      }
    });

    return { eligible, countedNow, queuedAncestors: countedNow ? chain.length : 0 };
  } catch (e) {
    console.error('[binary-pair] activation queue failed', source, purchaseId, e.message);
    return null;
  }
}

/**
 * Runs daily pair matching settlement once per member per date.
 * Combines opening carry-forward + today's pending Left/Right additions, matches 1:1 pairs @ ₹200,
 * carries forward remaining balance to next day, and records one daily row in commerza_binary_pair_history.
 */
async function runDailyPairSettlement(targetDate = null) {
  const dateRow = await db.queryOne(
    'shopping',
    `SELECT COALESCE(@d::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::text AS pair_date`,
    { d: targetDate || null }
  );
  const pairDate = dateRow.pair_date;

  const settled = [];
  const skippedAlreadySettled = [];

  await db.tx('shopping', async (t) => {
    const nodes = await t.query(
      `SELECT regno, loginid, left_carry, right_carry, pending_left, pending_right, pending_members_json
       FROM dbo.commerza_binary_tree_nodes
       WHERE pending_left > 0 OR pending_right > 0
       ORDER BY regno ASC
       FOR UPDATE`
    );

    for (const node of nodes) {
      const regno = Number(node.regno);
      const already = await t.scalar(
        `SELECT 1 FROM dbo.commerza_binary_pair_history
         WHERE regno = @r AND pair_date = @d::date AND trigger_source = 'daily_settlement'
         LIMIT 1`,
        { r: regno, d: pairDate }
      );
      if (already) {
        skippedAlreadySettled.push(regno);
        continue;
      }

      const openingLeft = Number(node.left_carry || 0);
      const openingRight = Number(node.right_carry || 0);
      const addedLeft = Number(node.pending_left || 0);
      const addedRight = Number(node.pending_right || 0);
      const totalLeft = openingLeft + addedLeft;
      const totalRight = openingRight + addedRight;
      const rawPairs = Math.min(totalLeft, totalRight);
      const pairsMatched = Math.min(rawPairs, MAX_PAIRS_PER_DAY);
      const flushedPairs = Math.max(0, rawPairs - pairsMatched);
      const closingLeft = totalLeft - rawPairs;
      const closingRight = totalRight - rawPairs;
      const pairIncome = Math.round(pairsMatched * PAIR_MATCH_RATE * 100) / 100;
      const pairedMembers = Array.isArray(node.pending_members_json) ? node.pending_members_json : [];
      const pkgCheck = pairsMatched > 0 ? await hasActivePaidPackage(regno) : { eligible: true };
      const redirectedToAdmin = pairsMatched > 0 && pairIncome > 0 && !pkgCheck.eligible;

      await t.exec(
        `UPDATE dbo.commerza_binary_tree_nodes
         SET left_total = left_total + @addL,
             right_total = right_total + @addR,
             pending_left = 0,
             pending_right = 0,
             pending_members_json = '[]'::jsonb,
             left_carry = @closeL,
             right_carry = @closeR,
             total_pairs_matched = total_pairs_matched + @pairs,
             flushed_pairs = flushed_pairs + @flushed,
             total_pair_income = total_pair_income + @income,
             updated_at = NOW()
         WHERE regno = @r`,
        {
          r: regno,
          addL: addedLeft,
          addR: addedRight,
          closeL: closingLeft,
          closeR: closingRight,
          pairs: pairsMatched,
          flushed: flushedPairs,
          income: redirectedToAdmin ? 0 : pairIncome,
        }
      );

      const status = redirectedToAdmin ? 'admin_redirected' : (pairsMatched > 0 ? 'credited' : 'no_pair');
      const note = redirectedToAdmin
        ? `Free member ${node.loginid || `CG${regno}`} (no active package) — ${pairsMatched} pair(s) (₹${pairIncome}) redirected to Company (CG100001); Carry L:${closingLeft} R:${closingRight}`
        : pairsMatched > 0
          ? `Daily settlement (${pairDate}): ${pairsMatched} pair(s) @ ₹${PAIR_MATCH_RATE}${flushedPairs ? ` (${flushedPairs} flushed >25 cap)` : ''}; Carry L:${closingLeft} R:${closingRight}`
          : `Daily settlement (${pairDate}): No pair match; Carry L:${closingLeft} R:${closingRight}`;

      const dateKey = Number(String(pairDate).replace(/-/g, '')) || 0;
      await t.exec(
        `INSERT INTO dbo.commerza_binary_pair_history
           (regno, loginid, pair_date, trigger_source, trigger_purchase_id, trigger_member_regno, trigger_member_loginid,
            trigger_side, opening_left, opening_right, added_left, added_right, total_left, total_right,
            pairs_matched, flushed_pairs, pair_rate, pair_income, closing_left_carry, closing_right_carry, paired_members_json, status, note)
         VALUES
           (@r, @loginid, @d::date, 'daily_settlement', @dateKey, @r, 'DAILY',
            '-', @openL, @openR, @addL, @addR, @totL, @totR,
            @pairs, @flushed, @rate, @income, @closeL, @closeR, @pairedMembers::jsonb, @status, @note)`,
        {
          r: regno,
          dateKey,
          loginid: node.loginid || '',
          d: pairDate,
          openL: openingLeft,
          openR: openingRight,
          addL: addedLeft,
          addR: addedRight,
          totL: totalLeft,
          totR: totalRight,
          pairs: pairsMatched,
          flushed: flushedPairs,
          rate: PAIR_MATCH_RATE,
          income: pairIncome,
          closeL: closingLeft,
          closeR: closingRight,
          pairedMembers: JSON.stringify(pairedMembers),
          status,
          note,
        }
      );

      settled.push({
        regno,
        loginid: node.loginid || '',
        addedLeft,
        addedRight,
        pairsMatched,
        flushedPairs,
        pairIncome,
        redirectedToAdmin,
        closingLeft,
        closingRight,
      });
    }
  });

  for (const s of settled) {
    await syncAffiliatePairPerformance(s).catch((e) => {
      console.error('[binary-pair] affiliate sync failed', s.regno, e.message);
    });
  }

  return {
    pairDate,
    settledCount: settled.length,
    skippedCount: skippedAlreadySettled.length,
    totalPairsMatched: settled.reduce((sum, s) => sum + s.pairsMatched, 0),
    totalPairIncome: Math.round(settled.reduce((sum, s) => sum + s.pairIncome, 0) * 100) / 100,
    settled,
  };
}

module.exports = {
  PAIR_MIN_PACKAGE_AMOUNT,
  PAIR_MATCH_RATE,
  MAX_PAIRS_PER_DAY,
  processBinaryPairMatching,
  runDailyPairSettlement,
};
