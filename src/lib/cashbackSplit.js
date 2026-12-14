'use strict';
/**
 * Legacy ClusterOffer Cashback Splitting & Multi-Level Distribution
 * (Exact formula from USP_FUND_TRANSFER_MERCHANT_TO_MEMBER):
 *
 *   Total Approved CP (e.g. 10.00 CP on ₹1,000 bill @ 1%):
 *     - 50% Self Cashback (gross) -> minus 5% Admin Charge -> minus 5% TDS on remaining
 *         (e.g. 5.00 -> 4.75 -> 4.51 net credited to Customer Wallet or Member Income Wallet)
 *     - 20% Generation Distribution -> up to 10 upline levels @ 2% of Total CP per level
 *         (each level minus 5% Admin Charge & 5% TDS, credited to upline Income Wallet + level_income)
 *     - 10% Purchase Pool
 *     - 10% Repurchase Pool
 *     - 10% Admin Pool
 */
const db = require('../db');

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

function calculateClusterOfferSplit(totalCp) {
  const total = round2(Math.max(0, Number(totalCp || 0)));
  const selfGross = round2(total * 0.50);
  const adminCharge = round2(selfGross * 0.05);
  const afterAdmin = round2(selfGross - adminCharge);
  const tdsAmount = round2(afterAdmin * 0.05);
  const selfNet = round2(afterAdmin - tdsAmount);

  const generationPool = round2(total * 0.20);
  const purchasePool = round2(total * 0.10);
  const repurchasePool = round2(total * 0.10);
  const adminPool = round2(total * 0.10);

  return {
    totalCp: total,
    selfPercent: 50,
    selfGross,
    adminChargePercent: 5,
    adminCharge,
    tdsPercent: 5,
    tdsAmount,
    selfNet,
    generationPool,
    generationPercent: 20,
    perLevelPercent: 2,
    maxGenerationLevels: 10,
    purchasePool,
    purchasePercent: 10,
    repurchasePool,
    repurchasePercent: 10,
    adminPool,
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

async function insertMoneyStatement(tAff, { regno, crAmount, adminCharge = 0, tds = 0, oldBal, balance, remarks, refNo }) {
  await tAff.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
  const nextRow = await tAff.queryOne('SELECT COALESCE(MAX(processid), 0) + 1 AS pid FROM dbo.money_statements');
  const pid = Number(nextRow?.pid || 1);
  await tAff.exec(
    `INSERT INTO dbo.money_statements
       (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, status, traceno, old_bal, balance, transactiontype, tds, admincharges, referencenumber)
     VALUES
       (@pid, @regno, NOW(), 'Cr', @crAmount, 0, @remarks, 'Commission', true, @refNo, @oldBal, @balance, 2, @tds, @adminCharge, @refNo)`,
    { pid, regno, crAmount, remarks, refNo: String(refNo || '').slice(0, 100), oldBal, balance, tds, adminCharge }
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
 * Applies ClusterOffer 50% Self + 20% Generation + 10% Purchase + 10% Repurchase + 10% Admin split
 * to db_affiliate after shopping DB debit succeeds.
 *
 * @param {object} opts
 * @param {number} opts.pmid
 * @param {string} opts.shopName
 * @param {string} opts.orderNo
 * @param {number} opts.totalCp
 * @param {number} opts.selfMemberRegno      Member regno for ledger/income wallet (>0 if member or customer-linked member)
 * @param {boolean} opts.creditSelfToMember  true => credit 50% selfNet to member Income Wallet; false => customer already credited in tbl_customerwallet
 * @param {number} opts.generationStartRegno Member regno where upline traversal starts
 * @param {boolean} opts.startAtSelf         true when customer got selfNet and referring member is Level 1; false when member got selfNet and their sponsor is Level 1
 * @param {string} opts.fromLabel            Source label/loginid for level_income.fromid
 */
async function applyAffiliateCashbackSplit(opts) {
  const split = calculateClusterOfferSplit(opts.totalCp);
  const selfRegno = Number(opts.selfMemberRegno || 0);
  const genStartRegno = Number(opts.generationStartRegno || 0);
  const orderNo = String(opts.orderNo || '');
  const pmid = Number(opts.pmid || 0);
  const levelsCredited = [];

  if (selfRegno <= 0 && genStartRegno <= 0) {
    return { split, levelsCredited };
  }

  await db.tx('affiliate', async (tAff) => {
    let selfMember = null;
    if (selfRegno > 0) {
      selfMember = await tAff.queryOne(
        'SELECT regno, loginid, username, fname, lname, cityname, introregno, sponserid, status, active FROM dbo.member_master WHERE regno = @r LIMIT 1',
        { r: selfRegno }
      );
    }

    let processId = 0;
    if (opts.creditSelfToMember && selfMember && split.selfNet > 0) {
      const oldBal = await ensureMemberPerformanceRow(tAff, selfMember.regno, selfMember.loginid);
      const newBal = round2(oldBal + split.selfNet);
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
                cramount = COALESCE(cramount, 0) + @net
          WHERE regno = @regno`,
        {
          regno: selfMember.regno,
          net: split.selfNet,
          gross: split.selfGross,
          adm: split.adminCharge,
          tds: split.tdsAmount,
        }
      );
      processId = await insertMoneyStatement(tAff, {
        regno: selfMember.regno,
        crAmount: split.selfNet,
        adminCharge: split.adminCharge,
        tds: split.tdsAmount,
        oldBal,
        balance: newBal,
        remarks: `Merchant Cashback (${opts.shopName || 'Shop'}) · Order ${orderNo} · 50% Self (${split.selfGross} minus 5% Admin & 5% TDS)`,
        refNo: orderNo,
      });
    }

    if (selfMember) {
      // Credit cppoint tracker
      const existingCp = await tAff.queryOne('SELECT regno FROM dbo.cppoint WHERE regno = @r LIMIT 1', { r: selfMember.regno });
      if (existingCp) {
        await tAff.exec('UPDATE dbo.cppoint SET amount = COALESCE(amount, 0) + @amt WHERE regno = @r', { r: selfMember.regno, amt: split.totalCp });
      } else {
        await tAff.exec('INSERT INTO dbo.cppoint (regno, amount) VALUES (@r, @amt)', { r: selfMember.regno, amt: split.totalCp });
      }

      // Record tbl_merchanttranferincomewallet (used by Member -> Merchant Transfer Cashback report)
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

      // Record tbl_cpointdistribute (50% Self, 20% Generation, 10% Purchase, 10% Repurchase, 10% Admin)
      await tAff.exec("SELECT pg_advisory_xact_lock(hashtext('tbl_cpointdistribute.cpdid'))");
      const nextCpd = await tAff.queryOne('SELECT COALESCE(MAX(cpdid), 0) + 1 AS id FROM dbo.tbl_cpointdistribute');
      await tAff.exec(
        `INSERT INTO dbo.tbl_cpointdistribute
           (cpdid, regno, mid, date, totalpoint, income, cpoint, gernation, purchase, repurchase, admin, active, status, totalincomewalet, incomeadmin, incometds)
         VALUES
           (@id, @regno, @mid, NOW(), @total, @net, @cpoint, @gen, @pur, @rep, @admPool, 1, 1, @selfGross, @adm, @tds)`,
        {
          id: Number(nextCpd?.id || 1),
          regno: selfMember.regno,
          mid: pmid,
          total: split.totalCp,
          net: split.selfNet,
          cpoint: split.selfGross,
          gen: split.generationPool,
          pur: split.purchasePool,
          rep: split.repurchasePool,
          admPool: split.adminPool,
          selfGross: split.selfGross,
          adm: split.adminCharge,
          tds: split.tdsAmount,
        }
      );
    }

    // 20% Generation Distribution across upline levels (2% of totalCp per level, up to 10 levels)
    if (genStartRegno > 0 && split.totalCp > 0) {
      let current = await tAff.queryOne(
        'SELECT regno, loginid, username, fname, lname, cityname, introregno, sponserid, status, active FROM dbo.member_master WHERE regno = @r LIMIT 1',
        { r: genStartRegno }
      );
      const fromLoginId = String(opts.fromLabel || current?.loginid || current?.username || `M${genStartRegno}`);
      const visited = new Set();
      if (!opts.startAtSelf && current) {
        visited.add(Number(current.regno));
        current = await findUplineSponsor(tAff, current);
      }

      for (let level = 1; level <= split.maxGenerationLevels && current; level += 1) {
        const uRegno = Number(current.regno);
        if (visited.has(uRegno)) break;
        visited.add(uRegno);

        const levelGross = round2(split.totalCp * 0.02); // 2% per level (10 levels = 20%)
        const lvlAdmin = round2(levelGross * 0.05);
        const lvlTds = round2(round2(levelGross - lvlAdmin) * 0.05);
        const levelNet = round2(levelGross - lvlAdmin - lvlTds);

        if (levelNet > 0 && current.status !== false) {
          const oldBal = await ensureMemberPerformanceRow(tAff, uRegno, current.loginid);
          const newBal = round2(oldBal + levelNet);
          await tAff.exec(
            `UPDATE dbo.member_performance
                SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @net,
                    netcommissionwallet = COALESCE(netcommissionwallet, 0) + @net,
                    levelincome = COALESCE(levelincome, 0) + @net,
                    totalincome = COALESCE(totalincome, 0) + @net,
                    totalearning = COALESCE(totalearning, 0) + @net,
                    currentincome = COALESCE(currentincome, 0) + @net,
                    grosscommissionwallet = COALESCE(grosscommissionwallet, 0) + @gross,
                    commissionwalletadmincharge = COALESCE(commissionwalletadmincharge, 0) + @adm,
                    commissionwallettds = COALESCE(commissionwallettds, 0) + @tds
              WHERE regno = @regno`,
            { regno: uRegno, net: levelNet, gross: levelGross, adm: lvlAdmin, tds: lvlTds }
          );

          const genRemark = `Cashback Generation Level ${level} from ${fromLoginId} · Order ${orderNo}`;
          await insertMoneyStatement(tAff, {
            regno: uRegno,
            crAmount: levelNet,
            adminCharge: lvlAdmin,
            tds: lvlTds,
            oldBal,
            balance: newBal,
            remarks: genRemark,
            refNo: `${orderNo}-L${level}`,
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
              net: levelNet,
              level,
              remark: genRemark,
              tds: lvlTds,
              adm: lvlAdmin,
            }
          );

          levelsCredited.push({
            level,
            regno: uRegno,
            loginid: current.loginid,
            gross: levelGross,
            adminCharge: lvlAdmin,
            tds: lvlTds,
            net: levelNet,
          });
        }

        current = await findUplineSponsor(tAff, current);
      }
    }
  });

  return { split, levelsCredited };
}

module.exports = {
  round2,
  calculateClusterOfferSplit,
  creditCustomerWallet,
  applyAffiliateCashbackSplit,
};
