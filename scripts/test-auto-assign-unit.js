'use strict';
const assert = require('assert');
const express = require('express');
const db = require('../src/db');
const fcmPush = require('../src/lib/fcmPush');
const { createSession } = require('../src/lib/refreshTokens');

// Stub fcmPush so unit test runs offline
const fcmCalls = [];
fcmPush.notifyRiderIds = async (uids, title, body, data) => {
  fcmCalls.push({ uids, title, body, data });
};
fcmPush.notifyCustomerOrderStatus = async () => {};

// In-memory state simulating PostgreSQL tables
const state = {
  riders: [
    { id: 1, pmid: 99901, full_name: 'T1 A', phone: '9000000001', rider_scope: 'partner', franchise_id: null, is_active: true, is_available: true, current_latitude: 10.895, current_longitude: 76.075 },
    { id: 2, pmid: 99901, full_name: 'T1 B', phone: '9000000002', rider_scope: 'partner', franchise_id: null, is_active: true, is_available: true, current_latitude: 10.895, current_longitude: 76.075 },
    { id: 3, pmid: 99901, full_name: 'T1 C', phone: '9000000003', rider_scope: 'partner', franchise_id: null, is_active: true, is_available: true, current_latitude: 10.895, current_longitude: 76.075 },
    { id: 4, pmid: 99901, full_name: 'T1 D', phone: '9000000004', rider_scope: 'partner', franchise_id: null, is_active: true, is_available: true, current_latitude: 10.895, current_longitude: 76.075 },
    { id: 5, pmid: 99902, full_name: 'T2 F1', phone: '9000000005', rider_scope: 'franchise', franchise_id: 99901, is_active: true, is_available: true, current_latitude: 10.895, current_longitude: 76.075 },
    { id: 6, pmid: 99902, full_name: 'T2 F2', phone: '9000000006', rider_scope: 'franchise', franchise_id: 99901, is_active: true, is_available: true, current_latitude: 10.895, current_longitude: 76.075 },
  ],
  orders: [
    {
      id: 101,
      order_number: 'AUTO-101',
      parent_order_number: 'AUTO-101',
      pmid: 99901,
      shop_name: 'Demo Store',
      shop_lat: 10.896,
      shop_lng: 76.076,
      franchise_id: 99901,
      delivery_method: 'local',
      order_source: 'website',
      delivery_fee: 45,
      total_amount: 245,
      fulfillment_status: 'accepted',
      assigned_delivery_user_id: null,
      dispatch_tier: 0,
      dispatch_started_at: null,
      items_json: [],
    },
  ],
  notifications: [],
};

// Stub db methods used by deliveryDispatch & accept endpoint
db.scalar = async () => 1;
db.query = async (_db, sql) => {
  if (sql.includes('FROM dbo.commerza_orders o')) return state.orders;
  if (sql.includes('FROM dbo.commerza_partner_staff')) return state.riders;
  return [];
};
db.queryOne = async (_db, sql, params = {}) => {
  if (sql.includes('INSERT INTO dbo.commerza_delivery_notifications')) {
    const exists = state.notifications.find((n) => n.uid === params.uid && n.order_id === params.orderId);
    if (exists) return null;
    const row = { id: state.notifications.length + 1, uid: params.uid, order_id: params.orderId, dispatch_tier: params.tier, distance_km: params.distKm };
    state.notifications.push(row);
    return row;
  }
  if (sql.includes('FROM dbo.commerza_partner_staff WHERE id = @uid')) {
    return state.riders.find((r) => r.id === Number(params.uid)) || null;
  }
  if (sql.includes('FROM dbo.commerza_orders WHERE id = @id')) {
    return state.orders.find((o) => o.id === Number(params.id)) || null;
  }
  if (sql.includes('ORDER BY o.id ASC') || sql.includes('WHERE o.id = @id')) {
    return state.orders.find((o) => o.id === Number(params.id)) || state.orders[0];
  }
  return null;
};
db.exec = async (_db, sql, params = {}) => {
  if (sql.includes('SET dispatch_started_at')) {
    for (const o of state.orders) {
      if (params.ids.includes(o.id)) {
        o.dispatch_tier = Math.max(o.dispatch_tier, params.tier);
        o.dispatch_started_at = o.dispatch_started_at || new Date();
      }
    }
    return params.ids.length;
  }
  return 1;
};

// Atomic transaction lock simulation matching PostgreSQL FOR UPDATE
let txLock = Promise.resolve();
db.tx = async (_db, fn) => {
  const run = txLock.then(async () => {
    const t = {
      query: async (sql, params = {}) => {
        if (sql.includes('FOR UPDATE')) {
          return state.orders.filter((o) => o.parent_order_number === params.parentNo);
        }
        return [];
      },
      exec: async (sql, params = {}) => {
        if (sql.includes('UPDATE dbo.commerza_orders')) {
          for (const o of state.orders) {
            if (params.ids.includes(o.id)) {
              o.assigned_delivery_user_id = params.uid;
              o.assigned_delivery_name = params.name;
            }
          }
          return params.ids.length;
        }
        return 1;
      },
    };
    return fn(t);
  });
  txLock = run.catch(() => {});
  return run;
};

const deliveryDispatch = require('../src/lib/deliveryDispatch');
const deliveryPartner = require('../src/modules/delivery-partner');

(async () => {
  // Prevent ensureDispatchSchema from hitting real DB
  await db.query('shopping', 'SELECT 1');
  const origQuery = db.query;
  db.query = async (name, sql, params) => {
    if (sql.includes('CREATE SCHEMA') || sql.includes('CREATE TABLE')) return [];
    return origQuery(name, sql, params);
  };

  // 1. Test Tier 1 broadcast to all 4 partner riders
  const d1 = await deliveryDispatch.startOrEscalateLocalDispatch(state.orders[0], { targetTier: 1 });
  assert.strictEqual(d1.tier, 1);
  assert.deepStrictEqual(d1.notified.map((n) => n.uid).sort(), [1, 2, 3, 4]);
  console.log('PASS 1: Tier 1 notified all 4 partner riders:', d1.notified.map((n) => n.uid));

  // 2. Test Tier 2 escalation after 5m to both franchise riders simultaneously
  const d2 = await deliveryDispatch.startOrEscalateLocalDispatch('AUTO-101', { targetTier: 2 });
  assert.strictEqual(d2.tier, 2);
  assert.deepStrictEqual(d2.notified.map((n) => n.uid).sort(), [5, 6]);
  console.log('PASS 2: Tier 2 notified both franchise riders simultaneously:', d2.notified.map((n) => n.uid));

  // 3. Test concurrent atomic accept via real Express route
  const { signToken } = require('../src/middleware/auth');
  const tok5 = signToken({ uid: 5, pmid: 99902, userType: 'delivery_boy' }, { expiresIn: '1h' });
  const tok6 = signToken({ uid: 6, pmid: 99902, userType: 'delivery_boy' }, { expiresIn: '1h' });

  const app = express();
  app.use(express.json());
  app.use(deliveryPartner);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const [r5, r6] = await Promise.all([
      fetch(`${base}/api/delivery/orders/101/accept`, { method: 'POST', headers: { Authorization: `Bearer ${tok5}` } }),
      fetch(`${base}/api/delivery/orders/101/accept`, { method: 'POST', headers: { Authorization: `Bearer ${tok6}` } }),
    ]);
    const statuses = [r5.status, r6.status].sort();
    assert.deepStrictEqual(statuses, [200, 409]);
    const b5 = await r5.json();
    const b6 = await r6.json();
    console.log('PASS 3: Concurrent atomic accept:', {
      r5: { status: r5.status, msg: b5.status === 'true' ? 'WIN' : b5.message },
      r6: { status: r6.status, msg: b6.status === 'true' ? 'WIN' : b6.message },
    });
  } finally {
    server.close();
  }
})();
