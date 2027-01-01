'use strict';
/**
 * ZzOON Shop QR & Merchant Cashback Distribution:
 *
 *   Total Approved CP (e.g. 100.00 CP on ₹1,000 bill @ 10%):
 *     - 50% Self Cashback (gross) -> minus 5% Admin Charge -> minus 5% TDS on remaining (45.125% net)
 *         -> Credited to Customer Wallet (tbl_customerwallet) OR Member Income Wallet (member_performance)
 *     - 20% Direct Referral (gross) -> minus 5% Admin Charge -> minus 5% TDS on remaining (18.05% net)
 *         -> Credited to Buyer's referring/sponsor Member (directincomes + Income Wallet)
 *         -> If no Direct Referrer exists, this 20% goes to Admin Pool
 *     - 20% Generation Distribution -> up to 10 upline levels above Direct Referrer @ 2% of Total CP per level
 *         (each level minus 5% Admin Charge & 5% TDS = 1.805% net per level)
 *         -> Unused levels (if network has < 10 upline members or no network) go to Admin Pool
 *     - 10% Base Admin Pool (+ any unallocated Direct Referral & unused Generation Pool)
 */
const db = require('../db');

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

/** Apply standard 5% Admin Charge then 5% TDS on the remaining amount. */
function deductAdminAndTds(grossAmount) {
  const gross = round2(Math.max(0, Number(grossAmount || 0)));
  const adminCharge = round2(gross * 0.05);
  const afterAdmin = round2(gross - adminCharge);
  const tdsAmount = round2(afterAdmin * 0.05);
  const net = round2(afterAdmin - tdsAmount);
  return { gross, adminCharge, tdsAmount, net };
}

function grossPayout(grossAmount) {
  const gross = round2(Math.max(0, Number(grossAmount || 0)));
  return { gross, adminCharge: 0, tdsAmount: 0, net: gross };
}

function calculateClusterOfferSplit(totalCp, { deductCharges = true } = {}) {
  const total = round2(Math.max(0, Number(totalCp || 0)));
  const totalPaise = Math.round(total * 100);
  const selfGross = Math.floor(totalPaise * 0.50) / 100;
  const directGross = Math.floor(totalPaise * 0.20) / 100;
  const generationPool = Math.floor(totalPaise * 0.20) / 100;
  const baseAdminPool = (totalPaise - Math.round((selfGross + directGross + generationPool) * 100)) / 100;
  const payout = deductCharges ? deductAdminAndTds : grossPayout;
  const self = payout(selfGross);
  const direct = payout(directGross);

  return {
    totalCp: total,
    selfPercent: 50,
    selfGross: self.gross,
    adminChargePercent: deductCharges ? 5 : 0,
    adminCharge: self.adminCharge,
    tdsPercent: deductCharges ? 5 : 0,
    tdsAmount: self.tdsAmount,
    selfNet: self.net,
    directPercent: 20,
    directGross: direct.gross,
    directAdminCharge: direct.adminCharge,
    directTdsAmount: direct.tdsAmount,
    directNet: direct.net,
    generationPool,
    generationPercent: 20,
    perLevelPercent: 2,
    maxGenerationLevels: 10,
    purchasePool: 0,
    purchasePercent: 0,
    repurchasePool: 0,
    repurchasePercent: 0,
    baseAdminPool,
    adminPool: baseAdminPool,
    adminPercent: 10,
  };
}

async function ensureMemberPerformanceRow(tAff, regno, loginid) {
  const existing = await tAff.queryOne(
    'SELECT regno, COALESCE(availablecommissionwallet, 0) AS avail FROM dbo.member_performance WHERE regno = @regno FOR UPDATE',
    { regno }
  );
  if (existing) return Number(existing.avail || 0);
  await tAff.exec(
    `INSERT INTO dbo.member_performance (regno, loginid, availablecommissionwallet, netcommissionwallet, grosscommissionwallet, totalincome, totalearning, currentincome, levelincome)
     VALUES (@regno, @loginid, 0, 0, 0, 0, 0, 0, 0)
     ON CONFLICT (regno) DO NOTHING`,
    { regno, loginid: loginid || '' }
  );
  const row = await tAff.queryOne(
    'SELECT COALESCE(availablecommissionwallet, 0) AS avail FROM dbo.member_performance WHERE regno = @regno FOR UPDATE',
    { regno }
  );
  return Number(row?.avail || 0);
}

async function creditMemberIncomeWallet(tAff, { regno, loginid, gross, adminCharge, tds, net, extraColumn = '' }) {
  const oldBal = await ensureMemberPerformanceRow(tAff, regno, loginid);
  const newBal = round2(oldBal + net);
  const extraSet = extraColumn ? `, ${extraColumn} = COALESCE(${extraColumn}, 0) + @net` : '';
  await tAff.exec(
    `UPDATE dbo.member_performance
        SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @net,
            netcommissionwallet = COALESCE(netcommissionwallet, 0) + @net,
            grosscommissionwallet = COALESCE(grosscommissionwallet, 0) + @gross,
            commissionwalletadmincharge = COALESCE(commissionwalletadmincharge, 0) + @adm,
            commissionwallettds = COALESCE(commissionwallettds, 0) + @tds,
            totalincome = COALESCE(totalincome, 0) + @net,
            totalearning = COALESCE(totalearning, 0) + @net,
            currentincome = COALESCE(currentincome, 0) + @net,
            cramount = COALESCE(cramount, 0) + @net${extraSet}
      WHERE regno = @regno`,
    { regno, net, gross, adm: adminCharge, tds }
  );
  return { oldBal, newBal };
}

async function insertMoneyStatement(tAff, {
  regno, crAmount, adminCharge = 0, tds = 0, oldBal, balance, remarks, refNo,
  typeId = 0, transactionType = 2,
}) {
  await tAff.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
  const nextRow = await tAff.queryOne('SELECT COALESCE(MAX(processid), 0) + 1 AS pid FROM dbo.money_statements');
  const pid = Number(nextRow?.pid || 1);
  await tAff.exec(
    `INSERT INTO dbo.money_statements
       (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, old_bal, balance, transactiontype, tds, admincharges, referencenumber)
     VALUES
       (@pid, @regno, NOW(), 'Cr', @crAmount, 0, @remarks, 'Commission', @typeId, true, @refNo, @oldBal, @balance, @transactionType, @tds, @adminCharge, @refNo)`,
    {
      pid, regno, crAmount, remarks, refNo: String(refNo || '').slice(0, 100), oldBal, balance,
      tds, adminCharge, typeId: Number(typeId || 0), transactionType: Number(transactionType || 2),
    }
  );
  return pid;
}

async function findUplineSponsor(tAff, member) {
  if (!member) return null;
  const intro = Number(member.introregno || 0);
  const spid = String(member.sponserid || '').trim();
  if (intro > 0 && intro !== Number(member.regno)) {
    const u = await tAff.queryOne(
      'SELECT regno, loginid, username, fname, lname, cityname, introregno, sponserid, status, active FROM dbo.member_master WHERE regno = @r LIMIT 1',
      { r: intro }
    );
    if (u) return u;
  }
  if (spid && spid !== '0' && spid.toLowerCase() !== String(member.loginid || '').toLowerCase()) {
    const u = await tAff.queryOne(
      'SELECT regno, loginid, username, fname, lname, cityname, introregno, sponserid, status, active FROM dbo.member_master WHERE lower(loginid) = lower(@s) OR lower(username) = lower(@s) LIMIT 1',
      { s: spid }
    );
    if (u) return u;
  }
  return null;
}

async function creditCustomerWallet(tShop, { clid, loginid, amount, remark, trace }) {
  if (!clid || amount <= 0) return { oldBalance: 0, newBalance: 0 };
  if (trace && await tShop.scalar('SELECT 1 FROM dbo.tbl_customerwallet_statements WHERE traceno = @trace LIMIT 1', { trace })) {
    return { oldBalance: 0, newBalance: 0, alreadyCredited: true };
  }
  await tShop.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `customer-wallet:${clid}` });
  const wallet = await tShop.queryOne(
    'SELECT tcwid, COALESCE(availablebalance, 0) AS availablebalance, COALESCE(totalbalance, 0) AS totalbalance FROM dbo.tbl_customerwallet WHERE clid = @clid ORDER BY tcwid LIMIT 1 FOR UPDATE',
    { clid }
  );
  const oldBalance = round2(wallet?.availablebalance || 0);
  const newBalance = round2(oldBalance + amount);
  if (wallet) {
    await tShop.exec(
      'UPDATE dbo.tbl_customerwallet SET availablebalance = @bal, totalbalance = COALESCE(totalbalance, 0) + @amt, updateddate = NOW() WHERE tcwid = @tcwid',
      { tcwid: wallet.tcwid, bal: newBalance, amt: amount }
    );
  } else {
    await tShop.exec(
      `INSERT INTO dbo.tbl_customerwallet (clid, loginid, addmoney, transfertobank, totalbalance, availablebalance, updateddate, active)
       VALUES (@clid, @loginid, 0, 0, @bal, @bal, NOW(), 1)`,
      { clid, loginid: loginid || String(clid), bal: newBalance }
    );
  }
  await tShop.exec(
    `INSERT INTO dbo.tbl_customerwallet_statements
       (clid, processdate, crdrtype, cramt, dramt, old_balance, balance, remarks, traceno, status)
     VALUES (@clid, NOW(), 'CR', @amt, 0, @oldBal, @newBal, @remark, @trace, 1)`,
    {
      clid,
      amt: amount,
      oldBal: oldBalance,
      newBal: newBalance,
      remark: String(remark || 'QR Cashback credited').slice(0, 500),
      trace: String(trace || '').slice(0, 100),
    }
  );
  return { oldBalance, newBalance };
}

/**
 * Applies the 50% Self + 20% Direct Referral + 20% Generation (10 x 2%) + 10% Admin split:
 *   - Customer buyer: Customer got 50% Self -> Direct Referrer (if any) gets 20% -> Generation Level 1..10 starts at Direct Referrer's sponsor.
 *   - Member buyer: Member gets 50% Self -> Buyer's direct Sponsor (if any) gets 20% -> Generation Level 1..10 starts at Sponsor's sponsor.
 *   - Any unallocated Direct Referral (20%) or unused Generation levels go to Admin Pool.
 */
async function applyAffiliateCashbackSplit(opts) {
  const { hasActivePaidPackage } = require('./memberAccount');
  const deductCharges = opts.deductCharges !== false;
  const split = calculateClusterOfferSplit(opts.totalCp, { deductCharges });
  const selfRegno = Number(opts.selfMemberRegno || 0);
  const directRegno = Number(opts.directReferrerRegno ?? (opts.startAtSelf ? opts.generationStartRegno : 0));
  const orderNo = String(opts.orderNo || '');
  const pmid = Number(opts.pmid || 0);
  const levelsCredited = [];
  let directCredited = null;
  let allocatedGenGross = 0;
  let unallocatedDirectToAdmin = split.directGross;
  let unallocatedGenToAdmin = split.generationPool;

  const applyWithTransaction = async (tAff) => {
    const memberSql = 'SELECT regno, loginid, username, fname, lname, cityname, introregno, sponserid, status, active FROM dbo.member_master WHERE regno = @r LIMIT 1';
    const selfMember = selfRegno > 0 ? await tAff.queryOne(memberSql, { r: selfRegno }) : null;

    let processId = 0;
    if (opts.creditSelfToMember && selfMember && split.selfNet > 0) {
      const trace = opts.idempotencyPrefix ? `${opts.idempotencyPrefix}-SELF` : '';
      const already = trace && await tAff.scalar('SELECT 1 FROM dbo.money_statements WHERE traceno = @trace LIMIT 1', { trace });
      if (already) {
        processId = Number(await tAff.scalar('SELECT processid FROM dbo.money_statements WHERE traceno = @trace ORDER BY processid DESC LIMIT 1', { trace }) || 0);
      } else {
        const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
          regno: selfMember.regno,
          loginid: selfMember.loginid,
          gross: split.selfGross,
          adminCharge: split.adminCharge,
          tds: split.tdsAmount,
          net: split.selfNet,
        });
        processId = await insertMoneyStatement(tAff, {
          regno: selfMember.regno,
          crAmount: split.selfNet,
          adminCharge: split.adminCharge,
          tds: split.tdsAmount,
          oldBal,
          balance: newBal,
          remarks: deductCharges
            ? `Merchant Cashback (${opts.shopName || 'Shop'}) · Order ${orderNo} · 50% Self (${split.selfGross} minus 5% Admin & 5% TDS)`
            : `Cashback Recipient Share 50% (${opts.shopName || 'Shop'}) · From ${opts.fromLabel || 'member'} · ${orderNo}`,
          refNo: trace || orderNo,
          typeId: opts.counterpartyRegno,
          transactionType: opts.transactionType,
        });
      }
    }

    // Resolve Direct Referrer:
    // - For a Customer buyer: directRegno is their referred_member_regno
    // - For a Member buyer: directRegno is explicitly passed OR resolved as selfMember's direct sponsor
    let directReferrer = null;
    if (directRegno > 0) {
      directReferrer = await tAff.queryOne(memberSql, { r: directRegno });
    } else if (opts.creditSelfToMember && selfMember) {
      directReferrer = await findUplineSponsor(tAff, selfMember);
    }

    const fromLoginId = String(
      opts.fromLabel || selfMember?.loginid || selfMember?.username || directReferrer?.loginid || `M${selfRegno}`
    );

    // 20% Direct Referral Payout (minus 5% Admin Charge & 5% TDS; requires active paid package)
    const directPkg = directReferrer && directReferrer.status !== false
      ? await hasActivePaidPackage(directReferrer.regno)
      : { eligible: false };
    if (directReferrer && directReferrer.status !== false && directPkg.eligible && split.directNet > 0) {
      const dRegno = Number(directReferrer.regno);
      const directTrace = opts.idempotencyPrefix ? `${opts.idempotencyPrefix}-DR` : '';
      const directAlready = directTrace && await tAff.scalar('SELECT 1 FROM dbo.money_statements WHERE traceno = @trace LIMIT 1', { trace: directTrace });
      if (directAlready) {
        unallocatedDirectToAdmin = 0;
        directCredited = {
          regno: dRegno, loginid: directReferrer.loginid, gross: split.directGross,
          adminCharge: split.directAdminCharge, tds: split.directTdsAmount, net: split.directNet
        };
      } else {
        const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
          regno: dRegno,
          loginid: directReferrer.loginid,
          gross: split.directGross,
          adminCharge: split.directAdminCharge,
          tds: split.directTdsAmount,
          net: split.directNet,
          extraColumn: 'directincome',
        });
        await tAff.exec(
          'UPDATE dbo.member_performance SET referralincome = COALESCE(referralincome, 0) + @net WHERE regno = @r',
          { r: dRegno, net: split.directNet }
        );

        const dirRemark = `Direct Referral 20% (${opts.shopName || 'Shop'}) · From ${fromLoginId} · Order ${orderNo}`;
        await insertMoneyStatement(tAff, {
          regno: dRegno,
          crAmount: split.directNet,
          adminCharge: split.directAdminCharge,
          tds: split.directTdsAmount,
          oldBal,
          balance: newBal,
          remarks: dirRemark,
          refNo: directTrace || `${orderNo}-DR`,
          typeId: opts.counterpartyRegno,
          transactionType: opts.transactionType,
        });

        await tAff.exec("SELECT pg_advisory_xact_lock(hashtext('directincomes.diid'))");
        const nextDi = await tAff.queryOne('SELECT COALESCE(MAX(diid), 0) + 1 AS id FROM dbo.directincomes');
        await tAff.exec(
          `INSERT INTO dbo.directincomes
           (diid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip,
            kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, incometype)
         VALUES
           (@diid, @opid, @fromid, @toid, @gross, @net, 1, 'Cashback Direct Referral', NOW(), @remark, 0, true, true, false,
            @totalCp, 20, @tds, 5, @adm, 5, 1, 2)`,
          {
            diid: Number(nextDi?.id || 1),
            opid: orderNo.slice(0, 30),
            fromid: fromLoginId.slice(0, 30),
            toid: String(directReferrer.loginid || '').slice(0, 30),
            gross: split.directGross,
            net: split.directNet,
            remark: `${opts.shopName || 'Shop'} | ${orderNo}`.slice(0, 75),
            totalCp: split.totalCp,
            tds: split.directTdsAmount,
            adm: split.directAdminCharge,
          }
        );

        unallocatedDirectToAdmin = 0;
        directCredited = {
          regno: dRegno,
          loginid: directReferrer.loginid,
          gross: split.directGross,
          adminCharge: split.directAdminCharge,
          tds: split.directTdsAmount,
          net: split.directNet,
        };
      }
    }

    // 20% Generation Distribution (10 compressed levels @ 2% of totalCp):
    //   - Level 1 goes to Self (if active + paid package); if buyer is a Customer or Free/inactive member, Self is skipped.
    //   - Remaining levels walk the entire upline tree, skipping any free or inactive members, until 10 total levels are filled.
    if (split.totalCp > 0) {
      const visited = new Set();
      let current = selfMember || directReferrer || null;
      const nextGenNode = async (node) => {
        if (selfMember && node && Number(node.regno) === Number(selfMember.regno)
          && directReferrer && Number(directReferrer.regno) !== Number(selfMember.regno)) {
          return directReferrer;
        }
        return findUplineSponsor(tAff, node);
      };

      let level = 1;
      while (level <= split.maxGenerationLevels && current) {
        const uRegno = Number(current.regno);
        if (visited.has(uRegno)) break;
        visited.add(uRegno);

        const levelPkg = current.status !== false ? await hasActivePaidPackage(uRegno) : { eligible: false };
        if (!levelPkg.eligible) {
          current = await nextGenNode(current);
          continue;
        }

        const remainingGeneration = round2(Math.max(0, split.generationPool - allocatedGenGross));
        const levelGross = Math.min(round2(split.totalCp * 0.02), remainingGeneration);
        const lvl = deductCharges ? deductAdminAndTds(levelGross) : grossPayout(levelGross);
        if (lvl.net > 0) {
          const levelTrace = opts.idempotencyPrefix ? `${opts.idempotencyPrefix}-L${level}` : '';
          const levelAlready = levelTrace && await tAff.scalar('SELECT 1 FROM dbo.money_statements WHERE traceno = @trace LIMIT 1', { trace: levelTrace });
          if (levelAlready) {
            allocatedGenGross = round2(allocatedGenGross + lvl.gross);
            levelsCredited.push({
              level, regno: uRegno, loginid: current.loginid, gross: lvl.gross,
              adminCharge: lvl.adminCharge, tds: lvl.tdsAmount, net: lvl.net
            });
            level += 1;
            current = await nextGenNode(current);
            continue;
          }
          const { oldBal, newBal } = await creditMemberIncomeWallet(tAff, {
            regno: uRegno,
            loginid: current.loginid,
            gross: lvl.gross,
            adminCharge: lvl.adminCharge,
            tds: lvl.tdsAmount,
            net: lvl.net,
            extraColumn: 'levelincome',
          });

          const genRemark = `Cashback Generation Level ${level} from ${fromLoginId} · Order ${orderNo}`;
          await insertMoneyStatement(tAff, {
            regno: uRegno,
            crAmount: lvl.net,
            adminCharge: lvl.adminCharge,
            tds: lvl.tdsAmount,
            oldBal,
            balance: newBal,
            remarks: genRemark,
            refNo: levelTrace || `${orderNo}-L${level}`,
            typeId: opts.counterpartyRegno,
            transactionType: opts.transactionType,
          });

          await tAff.exec("SELECT pg_advisory_xact_lock(hashtext('level_income.liid'))");
          const nextLi = await tAff.queryOne('SELECT COALESCE(MAX(liid), 0) + 1 AS id FROM dbo.level_income');
          await tAff.exec(
            `INSERT INTO dbo.level_income
               (liid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip, kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, tds_section_id, levelincometype, ishold, kid)
             VALUES
               (@id, '0', @fromid, @toid, @amt, @net, @level, 'Cashback Generation', NOW(), @remark, 0, true, true, false, @amt, 2, @tds, 5, @adm, 5, 1, 2, 1, 0, 0)`,
            {
              id: Number(nextLi?.id || 1),
              fromid: fromLoginId,
              toid: current.loginid,
              amt: split.totalCp,
              net: lvl.net,
              level,
              remark: genRemark,
              tds: lvl.tdsAmount,
              adm: lvl.adminCharge,
            }
          );

          allocatedGenGross = round2(allocatedGenGross + lvl.gross);
          levelsCredited.push({
            level,
            regno: uRegno,
            loginid: current.loginid,
            gross: lvl.gross,
            adminCharge: lvl.adminCharge,
            tds: lvl.tdsAmount,
            net: lvl.net,
          });
          level += 1;
        }

        current = await nextGenNode(current);
      }
    }

    unallocatedGenToAdmin = round2(Math.max(0, split.generationPool - allocatedGenGross));
    const effectiveAdminPool = round2(split.baseAdminPool + unallocatedDirectToAdmin + unallocatedGenToAdmin);

    const trackerMember = selfMember || directReferrer;
    // Order CP has its own order-keyed distribution ledger. The legacy tracker table has no order key,
    // so don't write to it for retryable order splits.
    const trackerAlready = Boolean(opts.idempotencyPrefix) && opts.recordLegacyTracking !== true;
    if (trackerMember && !trackerAlready) {
      const trackerRegno = Number(trackerMember.regno);
      const existingCp = await tAff.queryOne('SELECT regno FROM dbo.cppoint WHERE regno = @r LIMIT 1', { r: trackerRegno });
      if (existingCp) {
        await tAff.exec('UPDATE dbo.cppoint SET amount = COALESCE(amount, 0) + @amt WHERE regno = @r', { r: trackerRegno, amt: split.totalCp });
      } else {
        await tAff.exec('INSERT INTO dbo.cppoint (regno, amount) VALUES (@r, @amt)', { r: trackerRegno, amt: split.totalCp });
      }

      if (opts.creditSelfToMember && selfMember) {
        await tAff.exec("SELECT pg_advisory_xact_lock(hashtext('tbl_merchanttranferincomewallet.mtiwid'))");
        const nextMtiw = await tAff.queryOne('SELECT COALESCE(MAX(mtiwid), 0) + 1 AS id FROM dbo.tbl_merchanttranferincomewallet');
        await tAff.exec(
          `INSERT INTO dbo.tbl_merchanttranferincomewallet
             (mtiwid, regno, totalamount, per, cpoint, amount, date, mid, processid, active, status, orderno, totalincomewalet, incomeadmin, incometds)
           VALUES
             (@id, @regno, @total, 50, @cpoint, @net, NOW(), @mid, @pid, 1, 1, @orderNo, @selfGross, @adm, @tds)`,
          {
            id: Number(nextMtiw?.id || 1),
            regno: selfMember.regno,
            total: split.totalCp,
            cpoint: split.selfGross,
            net: split.selfNet,
            mid: pmid,
            pid: processId,
            orderNo,
            selfGross: split.selfGross,
            adm: split.adminCharge,
            tds: split.tdsAmount,
          }
        );
      }

      // Store distribution pools: purchase column unused (0), repurchase/direct tracking, generation distributed, total admin pool
      await tAff.exec("SELECT pg_advisory_xact_lock(hashtext('tbl_cpointdistribute.cpdid'))");
      const nextCpd = await tAff.queryOne('SELECT COALESCE(MAX(cpdid), 0) + 1 AS id FROM dbo.tbl_cpointdistribute');
      await tAff.exec(
        `INSERT INTO dbo.tbl_cpointdistribute
           (cpdid, regno, mid, date, totalpoint, income, cpoint, gernation, purchase, repurchase, admin, active, status, totalincomewalet, incomeadmin, incometds)
         VALUES
           (@id, @regno, @mid, NOW(), @total, @net, @cpoint, @gen, 0, @directNet, @admPool, 1, 1, @selfGross, @adm, @tds)`,
        {
          id: Number(nextCpd?.id || 1),
          regno: trackerRegno,
          mid: pmid,
          total: split.totalCp,
          net: split.selfNet,
          cpoint: split.selfGross,
          gen: allocatedGenGross,
          directNet: directCredited ? split.directNet : 0,
          admPool: effectiveAdminPool,
          selfGross: split.selfGross,
          adm: split.adminCharge,
          tds: split.tdsAmount,
        }
      );
    }
  };

  if (opts.transaction) await applyWithTransaction(opts.transaction);
  else await db.tx('affiliate', applyWithTransaction);

  const effectiveAdminPool = round2(split.baseAdminPool + unallocatedDirectToAdmin + unallocatedGenToAdmin);
  try {
    const fcmPush = require('./fcmPush');
    const shopLabel = opts.shopName || 'Commerzaa Shop';
    if (opts.creditSelfToMember && selfRegno > 0 && split.selfNet > 0) {
      fcmPush.notifyMemberByRegno(
        selfRegno,
        '🎉 Cashback Credited!',
        `₹${split.selfNet.toFixed(2)} self cashback from ${shopLabel} (${orderNo}) added to your Income Wallet.`,
        { type: 'cashback', orderNo, screen: 'wallet' }
      ).catch(() => {});
    }
    if (directCredited && directCredited.regno > 0 && directCredited.net > 0) {
      fcmPush.notifyMemberByRegno(
        directCredited.regno,
        '🤝 Direct Referral Cashback!',
        `You earned ₹${directCredited.net.toFixed(2)} (20% Direct Referral) from ${shopLabel} (${orderNo}).`,
        { type: 'cashback_direct', orderNo, screen: 'wallet' }
      ).catch(() => {});
    }
    for (const lvl of levelsCredited) {
      if (lvl.regno > 0 && lvl.net > 0) {
        fcmPush.notifyMemberByRegno(
          lvl.regno,
          `🌳 Level ${lvl.level} Generation Cashback!`,
          `You earned ₹${lvl.net.toFixed(2)} (Level ${lvl.level} Generation) from ${shopLabel} (${orderNo}).`,
          { type: 'cashback_generation', level: String(lvl.level), orderNo, screen: 'wallet' }
        ).catch(() => {});
      }
    }
  } catch { /* best effort */ }

  return {
    split: {
      ...split,
      directCredited: Boolean(directCredited),
      directCreditedAmount: directCredited ? split.directNet : 0,
      allocatedGenGross,
      unallocatedDirectToAdmin,
      unallocatedGenToAdmin,
      adminPool: effectiveAdminPool,
    },
    directCredited,
    levelsCredited,
  };
}

module.exports = {
  round2,
  creditMemberIncomeWallet,
  insertMoneyStatement,
  deductAdminAndTds,
  calculateClusterOfferSplit,
  creditCustomerWallet,
  applyAffiliateCashbackSplit,
};
