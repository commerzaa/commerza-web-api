'use strict';
// Create isolated local-only accounts for the customer -> partner -> rider E2E flow.
require('dotenv').config({ quiet: true });
if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed demo accounts in production.');
for (const prefix of ['AFFILIATE', 'SHOPPING']) {
  const host = String(process.env[`PG_${prefix}_HOST`] || '').toLowerCase();
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error(`Refusing to seed non-local ${prefix} database.`);
}

const db = require('../src/db');
const { ensureCommerzaSchema } = require('../src/lib/commerzaSchema');
const { ensureCashbackSchema } = require('../src/modules/partnerCashback');
const { ensurePartnerAccount } = require('../src/lib/memberAccount');
const { ensureShoppingCustomerForMember } = require('../src/lib/member/shoppingAccount');
const { Encryptword } = require('../src/utils/crypto');
const { hashStaffPassword } = require('../src/lib/staffPassword');

const CUSTOMER_MEMBER = 900002;
const PARTNER_MEMBER = 900003;
const CUSTOMER_WALLET = 1000;
const PARTNER_INCOME = 5000;
const PARTNER_TOPUP = 2000;
const SELLER_CP = 2000;
const RIDER_EMAIL = 'local.rider@commerza.test';
const RIDER_PHONE = '9999999001';

(async () => {
  await ensureCommerzaSchema();
  await ensureCashbackSchema();

  await db.exec('affiliate', `
    UPDATE dbo.member_performance
       SET availablecommissionwallet = CASE regno WHEN @customer THEN 12750.50 WHEN @partner THEN 8000 ELSE 1500 END,
           grosscommissionwallet = CASE regno WHEN @customer THEN 12750.50 WHEN @partner THEN 8000 ELSE 1500 END,
           netcommissionwallet = CASE regno WHEN @customer THEN 12750.50 WHEN @partner THEN 8000 ELSE 1500 END
     WHERE regno BETWEEN 900001 AND 900015`, { customer: CUSTOMER_MEMBER, partner: PARTNER_MEMBER });

  const customer = await ensureShoppingCustomerForMember(CUSTOMER_MEMBER, { ip: '127.0.0.1' });
  if (!customer) throw new Error('Could not link the demo customer to its member login.');
  await db.tx('shopping', async (t) => {
    await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `local-e2e-customer-wallet:${customer.clid}` });
    const w = await t.queryOne('SELECT tcwid FROM dbo.tbl_customerwallet WHERE clid = @clid ORDER BY tcwid LIMIT 1 FOR UPDATE', { clid: customer.clid });
    if (w) await t.exec('UPDATE dbo.tbl_customerwallet SET availablebalance = @amount, totalbalance = @amount, updateddate = NOW() WHERE tcwid = @id',
      { amount: CUSTOMER_WALLET, id: w.tcwid });
    else await t.exec(`INSERT INTO dbo.tbl_customerwallet (clid, loginid, addmoney, transfertobank, totalbalance, availablebalance, updateddate, active)
      VALUES (@clid, @login, @amount, 0, @amount, @amount, NOW(), 1)`,
      { clid: customer.clid, login: customer.loginid || `C${customer.clid}`, amount: CUSTOMER_WALLET });
  });

  const owner = await db.queryOne('affiliate', 'SELECT * FROM dbo.member_master WHERE regno = @regno LIMIT 1', { regno: PARTNER_MEMBER });
  if (!owner) throw new Error('Demo partner owner CO900003 is missing; run generate-member-demo-seed.js --apply first.');
  const account = await ensurePartnerAccount(owner, null, 'Seller');
  const partnerPassword = 'Partner@123';
  const encodedPartnerPassword = Encryptword(partnerPassword);
  if (!encodedPartnerPassword) throw new Error('Could not encrypt local partner password.');
  await db.tx('shopping', async (t) => {
    await t.exec('UPDATE dbo.portal_login SET password = @pw, active = TRUE, isactive = TRUE, ismerchantpanelaccepted = 1 WHERE plid = @plid',
      { pw: encodedPartnerPassword, plid: account.plid });
    await t.exec(`UPDATE dbo.portal_master SET isverified = 1, active = TRUE, pincode = COALESCE(NULLIF(pincode, ''), '682021')
      WHERE pmid = @pmid`, { pmid: account.pmid });
    await t.exec(`INSERT INTO dbo.commerza_shop_delivery_settings (pmid, local_pincodes)
      VALUES (@pmid, '682021') ON CONFLICT (pmid) DO UPDATE SET local_pincodes = '682021'`, { pmid: account.pmid });
    await t.exec('DELETE FROM dbo.commerza_partner_wallet_tx WHERE pmid = @pmid AND ref_id IN (@incomeRef, @topupRef)',
      { pmid: account.pmid, incomeRef: 'LOCAL-E2E-PARTNER-INCOME', topupRef: 'LOCAL-E2E-PARTNER-TOPUP' });
    await t.exec(`INSERT INTO dbo.commerza_partner_wallet_tx (pmid, wallet_type, tx_type, category, amount, ref_id, description)
      VALUES (@pmid, 'income', 'credit', 'local_test_seed', @income, 'LOCAL-E2E-PARTNER-INCOME', 'Local E2E partner income wallet seed'),
             (@pmid, 'topup', 'credit', 'local_test_seed', @topup, 'LOCAL-E2E-PARTNER-TOPUP', 'Local E2E partner top-up wallet seed')`,
      { pmid: account.pmid, income: PARTNER_INCOME, topup: PARTNER_TOPUP });
    await t.exec(`INSERT INTO dbo.commerza_seller_cp_wallet (pmid, credit_cp, used_cp, available_cp, reserved_cp)
      VALUES (@pmid, @cp, 0, @cp, 0)
      ON CONFLICT (pmid) DO UPDATE SET credit_cp = @cp, used_cp = 0, available_cp = @cp, reserved_cp = 0, updated_at = NOW()`,
      { pmid: account.pmid, cp: SELLER_CP });
    const configRow = await t.queryOne('SELECT mcid FROM dbo.merchant_configuration WHERE merchant_id = @pmid ORDER BY mcid LIMIT 1 FOR UPDATE', { pmid: account.pmid });
    if (configRow) await t.exec(`UPDATE dbo.merchant_configuration SET cash_back_bill_amout_flag = TRUE,
      cash_back_reciept_upload_flag = TRUE, cash_back_type = 'P', cash_back_value = 5, min_purchase_amount = 100 WHERE mcid = @id`,
      { id: configRow.mcid });
    else await t.exec(`INSERT INTO dbo.merchant_configuration
      (merchant_id, cash_back_bill_amout_flag, cash_back_reciept_upload_flag, cash_back_type, cash_back_value, min_purchase_amount)
      VALUES (@pmid, TRUE, TRUE, 'P', 5, 100)`, { pmid: account.pmid });
  });

  const riderPassword = 'Rider@123';
  const oldRider = await db.queryOne('shopping', 'SELECT id FROM dbo.commerza_partner_staff WHERE lower(email) = lower(@email)', { email: RIDER_EMAIL });
  if (oldRider) {
    await db.exec('shopping', `UPDATE dbo.commerza_partner_staff SET pmid = @pmid, full_name = 'Local Test Rider', phone = @phone,
      password = @password, role = 'delivery_boy', user_type = 'delivery_boy', vehicle_type = 'bike', vehicle_number = 'KL07E2E001',
      license_number = 'LOCAL-E2E-TEST', is_available = TRUE, is_active = TRUE WHERE id = @id`,
      { id: oldRider.id, pmid: account.pmid, phone: RIDER_PHONE, password: hashStaffPassword(riderPassword) });
  } else {
    await db.exec('shopping', `INSERT INTO dbo.commerza_partner_staff
      (pmid, full_name, email, phone, password, role, user_type, vehicle_type, vehicle_number, license_number, is_available, is_active)
      VALUES (@pmid, 'Local Test Rider', @email, @phone, @password, 'delivery_boy', 'delivery_boy', 'bike', 'KL07E2E001', 'LOCAL-E2E-TEST', TRUE, TRUE)`,
      { pmid: account.pmid, email: RIDER_EMAIL, phone: RIDER_PHONE, password: hashStaffPassword(riderPassword) });
  }

  console.log(JSON.stringify({
    customerMember: { loginId: 'CO900002', password: 'Demo@123', memberIncomeWallet: 12750.50, customerWallet: CUSTOMER_WALLET, clid: customer.clid },
    partnerMember: { loginId: 'CO900003', memberPassword: 'Demo@123', partnerPassword, pmid: account.pmid, partnerLoginId: account.loginId,
      memberIncomeWallet: 8000, partnerIncomeWallet: PARTNER_INCOME, partnerTopupWallet: PARTNER_TOPUP, sellerCpWallet: SELLER_CP },
    rider: { email: RIDER_EMAIL, phone: RIDER_PHONE, password: riderPassword },
    extraMember: { loginId: 'CO900004', password: 'Demo@123', memberIncomeWallet: 1500 },
  }, null, 2));
})().catch((error) => {
  console.error('Local E2E seed failed:', error.message);
  process.exitCode = 1;
});
