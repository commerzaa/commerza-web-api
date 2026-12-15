'use strict';
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');

/** Credit referral cashback once only after a customer order is delivered and payment is settled. */
async function settleReferralCashback(orderId) {
  await ensureCommerzaSchema();
  // Every caller runs this when an order becomes delivered / paid, so share-link cashback points settle here too.
  await require('./sharePoints').settleOrderSharePoints(orderId)
    .catch((e) => console.error('settleOrderSharePoints:', e.message));
  await db.tx('shopping', async (t) => {
    const order = await t.queryOne(
      `SELECT id, customer_clid, referral_member_regno, subtotal, payment_status, fulfillment_status
         FROM dbo.commerza_orders WHERE id = @id FOR UPDATE`, { id: orderId });
    if (!order || !order.customer_clid || !order.referral_member_regno || order.fulfillment_status !== 'delivered'
      || !['paid', 'cod_paid'].includes(String(order.payment_status || '').toLowerCase())) return;
    const amount = Number((Number(order.subtotal || 0) * 0.05).toFixed(2));
    const existed = await t.scalar('SELECT 1 FROM dbo.commerza_customer_cashback WHERE order_id = @id AND status = \'credited\' LIMIT 1', { id: order.id });
    await t.exec(
      `INSERT INTO dbo.commerza_customer_cashback (clid, order_id, member_regno, amount, status, credited_at)
       VALUES (@clid, @id, @member, @amount, 'credited', NOW())
       ON CONFLICT (order_id) DO UPDATE SET status = 'credited', amount = EXCLUDED.amount, credited_at = COALESCE(dbo.commerza_customer_cashback.credited_at, NOW())`,
      { clid: order.customer_clid, id: order.id, member: order.referral_member_regno, amount });
    await t.exec('UPDATE dbo.commerza_orders SET cashback_amount = @amount WHERE id = @id', { id: order.id, amount });
    if (!existed && amount > 0) await t.exec(
      `INSERT INTO dbo.tbl_customerwallet_statements (clid, processdate, crdrtype, cramt, dramt, remarks, traceno, status)
       SELECT @clid, NOW(), 'C', @amount, 0, @remark, @trace, 1
        WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_customerwallet_statements WHERE traceno = @trace)`,
      { clid: order.customer_clid, amount, remark: `Member referral cashback order ${order.id}`, trace: `REF-CASH-${order.id}` }).catch(() => {});
  });
}
module.exports = { settleReferralCashback };
