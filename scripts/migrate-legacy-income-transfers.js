'use strict';

/**
 * Reconciles legacy IWT transfers that credited 100% to the recipient before the
 * 50/20/20/10 cashback distribution became active.
 *
 * Default is a forced-rollback dry run. Use --apply to commit. The original debit
 * and credit statements are preserved; a compensating recipient debit and the new
 * SELF/DR/Ln split statements provide a complete audit trail.
 */
require('dotenv').config();
const db = require('../src/db');
const { applyAffiliateCashbackSplit } = require('../src/lib/cashbackSplit');

const apply = process.argv.includes('--apply');
const rollbackDryRun = new Error('ROLLBACK_LEGACY_IWT_DRY_RUN');

async function legacyTransfers() {
  return db.query(
    'affiliate',
    `SELECT d.processid AS debit_processid, d.processdate, d.referencenumber AS transfer_ref,
            d.regno AS sender_regno, d.typeid AS recipient_regno,
            COALESCE(d.dr_amount, 0) AS gross_amount, c.processid AS legacy_credit_processid
     FROM dbo.money_statements d
     JOIN dbo.money_statements c
       ON c.referencenumber = d.referencenumber
      AND lower(COALESCE(c.crdrtype, '')) = 'cr'
      AND c.regno = d.typeid
      AND COALESCE(c.cr_amount, 0) = COALESCE(d.dr_amount, 0)
     WHERE upper(COALESCE(d.referencenumber, '')) LIKE 'IWT-%'
       AND lower(COALESCE(d.crdrtype, '')) = 'dr'
       AND COALESCE(d.dr_amount, 0) > 0
       AND d.type = 'Wallet Transfer'
       AND c.type = 'Wallet Transfer'
       AND NOT EXISTS (
         SELECT 1 FROM dbo.money_statements done
         WHERE done.referencenumber = d.referencenumber || '-SELF'
            OR done.referencenumber = d.referencenumber || '-LEGACY-REV'
       )
     ORDER BY d.processdate, d.processid`
  );
}

async function shopForSender(senderRegno) {
  return db.queryOne(
    'shopping',
    `SELECT b.pmid, COALESCE(pm.companyname, 'Shop #' || b.pmid::text) AS companyname
     FROM dbo.commerza_partner_business_type b
     LEFT JOIN portal_master pm ON pm.pmid = b.pmid
     WHERE b.member_regno = @regno
     ORDER BY b.pmid LIMIT 1`,
    { regno: Number(senderRegno) }
  );
}

async function migrate(targets) {
  const shopBySender = new Map();
  for (const target of targets) {
    const sender = Number(target.sender_regno);
    if (!shopBySender.has(sender)) shopBySender.set(sender, await shopForSender(sender));
  }

  const results = [];
  try {
    await db.tx('affiliate', async (t) => {
      for (const target of targets) {
        const ref = String(target.transfer_ref);
        const sender = Number(target.sender_regno);
        const recipient = Number(target.recipient_regno);
        const gross = Number(target.gross_amount);
        const reversalRef = `${ref}-LEGACY-REV`;
        await t.query('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `legacy-iwt-migration:${ref}` });

        const alreadyDone = await t.scalar(
          'SELECT 1 FROM dbo.money_statements WHERE referencenumber = @selfRef OR referencenumber = @reversalRef LIMIT 1',
          { selfRef: `${ref}-SELF`, reversalRef }
        );
        if (alreadyDone) {
          results.push({ transferRef: ref, status: 'already_migrated' });
          continue;
        }

        const senderMember = await t.queryOne(
          "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS loginid FROM dbo.member_master WHERE regno = @r",
          { r: sender }
        );
        const recipientMember = await t.queryOne(
          "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS loginid FROM dbo.member_master WHERE regno = @r",
          { r: recipient }
        );
        const recipientWallet = await t.queryOne(
          'SELECT COALESCE(availablecommissionwallet, 0) AS balance FROM dbo.member_performance WHERE regno = @r FOR UPDATE',
          { r: recipient }
        );
        if (!senderMember || !recipientMember || !recipientWallet) throw new Error(`Missing member/wallet data for ${ref}`);
        const oldBalance = Number(recipientWallet.balance || 0);
        if (oldBalance < gross) {
          throw new Error(`Cannot reconcile ${ref}: ${recipientMember.loginid} balance ${oldBalance} is below legacy credit ${gross}`);
        }
        const reversedBalance = Math.round((oldBalance - gross) * 100) / 100;
        await t.exec(
          `UPDATE dbo.member_performance
           SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) - @gross
           WHERE regno = @recipient`,
          { recipient, gross }
        );
        await t.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
        const processId = Number(await t.scalar('SELECT COALESCE(MAX(processid), 0) + 1 FROM dbo.money_statements')) || 1;
        await t.exec(
          `INSERT INTO dbo.money_statements
             (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid,
              status, traceno, old_bal, balance, transactiontype, referencenumber)
           VALUES
             (@pid, @recipient, NOW(), 'Dr', 0, @gross,
              @remarks, 'Cashback Migration', @sender, true, @reversalRef,
              @oldBalance, @newBalance, 3, @reversalRef)`,
          {
            pid: processId,
            recipient,
            sender,
            gross,
            remarks: `Legacy 100% Income Wallet credit reversed before 50/20/20/10 distribution · ${ref}`,
            reversalRef,
            oldBalance,
            newBalance: reversedBalance,
          }
        );

        const shop = shopBySender.get(sender);
        const distribution = await applyAffiliateCashbackSplit({
          transaction: t,
          totalCp: gross,
          selfMemberRegno: recipient,
          creditSelfToMember: true,
          fromLabel: senderMember.loginid,
          idempotencyPrefix: ref,
          deductCharges: false,
          recordLegacyTracking: true,
          counterpartyRegno: sender,
          transactionType: 3,
          pmid: Number(shop?.pmid || 0),
          shopName: shop?.companyname || 'Legacy Income Wallet Transfer',
          orderNo: ref,
        });
        results.push({
          transferRef: ref,
          sender: senderMember.loginid,
          recipient: recipientMember.loginid,
          grossAmount: gross,
          recipientAmount: distribution.split.selfNet,
          referralAmount: distribution.split.directCreditedAmount,
          referralMember: distribution.directCredited?.loginid || null,
          generationAmount: distribution.split.allocatedGenGross,
          generationLevels: distribution.levelsCredited.map((level) => ({
            level: level.level, loginId: level.loginid, amount: level.net,
          })),
          adminAmount: distribution.split.adminPool,
          recipientBalanceBefore: oldBalance,
          recipientBalanceAfter: Math.round((reversedBalance + distribution.split.selfNet) * 100) / 100,
        });
      }
      if (!apply) throw rollbackDryRun;
    });
  } catch (error) {
    if (error !== rollbackDryRun) throw error;
  }
  return results;
}

(async () => {
  const targets = await legacyTransfers();
  const results = await migrate(targets);
  console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry-run-rolled-back', targets: targets.length, results }, null, 2));
})().catch((error) => {
  console.error(JSON.stringify({ status: 'failed', code: error.code, message: error.message, sql: error.sql }, null, 2));
  process.exitCode = 1;
}).finally(() => db.closeAll());

