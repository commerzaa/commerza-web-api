'use strict';
require('dotenv').config();
const express = require('express');
const db = require('../src/db');
const deliveryDispatch = require('../src/lib/deliveryDispatch');
const deliveryPartner = require('../src/modules/delivery-partner');
const { hashStaffPassword } = require('../src/lib/staffPassword');

/**
 * End-to-end test for 3-tier auto-dispatch, 5-min escalation, and atomic assignment:
 *   1. Creates 4 Tier-1 partner riders + 2 Tier-2 franchise riders
 *   2. Verifies all 4 Tier-1 riders receive the notification simultaneously
 *   3. Simulates 5+ minutes elapsed -> verifies escalation notifies both Tier-2 franchise riders simultaneously
 *   4. Fires concurrent accept requests -> verifies 1 wins (200) and 1 gets 409 ORDER_ALREADY_ASSIGNED
 *   5. Cleans up test rows
 */
(async () => {
  const riderIds = [];
  let orderId = null;
  const app = express();
  app.use(express.json());
  app.use(deliveryPartner);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await deliveryDispatch.ensureDispatchSchema();
    const ts = Date.now().toString().slice(-6);
    const pwHash = hashStaffPassword('123456');

    const createRider = async (name, email, scope, pmid, franchiseId) => {
      const r = await db.queryOne(
        'shopping',
        `INSERT INTO dbo.commerza_partner_staff
           (pmid, full_name, email, phone, password, role, user_type, rider_scope, franchise_id, is_active, is_available, current_latitude, current_longitude)
         VALUES (@pmid, @name, @email, @phone, @pw, 'delivery_boy', 'delivery_boy', @scope, @fid, TRUE, TRUE, 10.895, 76.075)
         RETURNING id`,
        {
          pmid,
          name,
          email,
          phone: `9899${Math.floor(100000 + Math.random() * 899999)}`,
          pw: pwHash,
          scope,
          fid: franchiseId,
        }
      );
      riderIds.push(Number(r.id));
      return Number(r.id);
    };

    const t1 = [
      await createRider('T1 Rider A', `t1a_${ts}@test.com`, 'partner', 99901, null),
      await createRider('T1 Rider B', `t1b_${ts}@test.com`, 'partner', 99901, null),
      await createRider('T1 Rider C', `t1c_${ts}@test.com`, 'partner', 99901, null),
      await createRider('T1 Rider D', `t1d_${ts}@test.com`, 'partner', 99901, null),
    ];
    const t2 = [
      await createRider('T2 Franchise 1', `t2a_${ts}@test.com`, 'franchise', 99902, 99901),
      await createRider('T2 Franchise 2', `t2b_${ts}@test.com`, 'franchise', 99902, 99901),
    ];

    const orderNo = `AUTO-${ts}`;
    const ord = await db.queryOne(
      'shopping',
      `INSERT INTO dbo.commerza_orders
         (order_number, parent_order_number, pmid, customer_name, customer_phone, delivery_address, delivery_pincode,
          customer_latitude, customer_longitude, delivery_method, order_source, delivery_fee, subtotal, total_amount,
          payment_status, fulfillment_status, items_json)
       VALUES
         (@orderNo, @orderNo, 99901, 'Test Buyer', '9847000000', 'Main Rd', '676552',
          10.896, 76.076, 'local', 'website', 40, 200, 240, 'cod_pending', 'accepted', '[]'::jsonb)
       RETURNING *`,
      { orderNo }
    );
    orderId = Number(ord.id);

    const d1 = await deliveryDispatch.startOrEscalateLocalDispatch(ord, { targetTier: 1 });
    const t1NotifiedIds = d1.notified.map((n) => Number(n.uid));
    console.log('1. TIER 1 (4 partner riders):', {
      tier: d1.tier,
      all4Notified: t1.every((id) => t1NotifiedIds.includes(id)),
      count: t1NotifiedIds.length,
    });

    await db.exec('shopping', "UPDATE dbo.commerza_orders SET dispatch_started_at = NOW() - INTERVAL '6 minutes' WHERE id = @id", { id: orderId });
    const d2 = await deliveryDispatch.startOrEscalateLocalDispatch(orderNo, { targetTier: 2 });
    const t2NotifiedIds = d2.notified.map((n) => Number(n.uid));
    console.log('2. TIER 2 (2 franchise riders after 5m):', {
      tier: d2.tier,
      bothNotified: t2.every((id) => t2NotifiedIds.includes(id)),
      count: t2NotifiedIds.length,
    });

    const login = async (email) =>
      (
        await (
          await fetch(`${base}/api/delivery/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: email, password: '123456' }),
          })
        ).json()
      ).token;

    const tok1 = await login(`t2a_${ts}@test.com`);
    const tok2 = await login(`t2b_${ts}@test.com`);
    const [a1, a2] = await Promise.all([
      fetch(`${base}/api/delivery/orders/${orderId}/accept`, { method: 'POST', headers: { Authorization: `Bearer ${tok1}` } }),
      fetch(`${base}/api/delivery/orders/${orderId}/accept`, { method: 'POST', headers: { Authorization: `Bearer ${tok2}` } }),
    ]);
    const b1 = await a1.json();
    const b2 = await a2.json();
    console.log('3. CONCURRENT ATOMIC ACCEPT:', {
      statuses: [a1.status, a2.status],
      messages: [b1.status === 'true' ? 'WIN' : b1.message, b2.status === 'true' ? 'WIN' : b2.message],
    });
  } finally {
    if (orderId) {
      await db.exec('shopping', 'DELETE FROM dbo.commerza_delivery_notifications WHERE order_id = @id', { id: orderId }).catch(() => {});
      await db.exec('shopping', 'DELETE FROM dbo.commerza_orders WHERE id = @id', { id: orderId }).catch(() => {});
    }
    if (riderIds.length) {
      await db.exec('shopping', 'DELETE FROM dbo.commerza_refresh_tokens WHERE subject_id = ANY(@ids::int[])', { ids: riderIds }).catch(() => {});
      await db.exec('shopping', 'DELETE FROM dbo.commerza_partner_staff WHERE id = ANY(@ids::int[])', { ids: riderIds }).catch(() => {});
    }
    server.close();
    await db.closeAll();
  }
})();
