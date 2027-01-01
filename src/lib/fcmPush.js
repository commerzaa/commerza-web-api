'use strict';
const axios = require('axios');
const db = require('../db');
const config = require('../config');
const PushNotificationRepo = require('./PushNotificationRepo');

const DB = 'shopping';
const projectId = () => config.app.FcmProjectId || 'clusteroffer-74cf9';
const fcmUrlFor = (pid) => `https://fcm.googleapis.com/v1/projects/${pid || projectId()}/messages:send`;

let fcmColumnsReady = null;
function ensureFcmColumns() {
  if (!fcmColumnsReady) {
    fcmColumnsReady = db.query(
      DB,
      `ALTER TABLE dbo.tbl_customerlogin ADD COLUMN IF NOT EXISTS fcm_token TEXT;
       ALTER TABLE dbo.commerza_partner_staff ADD COLUMN IF NOT EXISTS fcm_token TEXT;
       CREATE TABLE IF NOT EXISTS dbo.commerza_customer_notifications (
         id BIGSERIAL PRIMARY KEY,
         customer_clid BIGINT NOT NULL,
         type VARCHAR(40) NOT NULL DEFAULT 'general',
         title TEXT NOT NULL,
         body TEXT NOT NULL DEFAULT '',
         data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
         is_read BOOLEAN NOT NULL DEFAULT FALSE,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );
       CREATE INDEX IF NOT EXISTS idx_customer_notifications_clid_created
         ON dbo.commerza_customer_notifications (customer_clid, created_at DESC, id DESC);`
    ).catch((e) => {
      fcmColumnsReady = null;
      throw e;
    });
  }
  return fcmColumnsReady;
}

async function saveCustomerNotification(clid, title, body, data = {}) {
  const id = Number(clid || 0);
  if (!Number.isInteger(id) || id <= 0) return;
  try {
    await ensureFcmColumns();
    const type = String(data?.type || 'general').slice(0, 40);
    await db.exec(
      DB,
      `INSERT INTO dbo.commerza_customer_notifications (customer_clid, type, title, body, data_json)
       VALUES (@clid, @type, @title, @body, @dataJson::jsonb)`,
      {
        clid: id,
        type,
        title: String(title || 'Commerzaa'),
        body: String(body || ''),
        dataJson: JSON.stringify(data || {}),
      }
    );
  } catch (e) {
    console.error('[fcm] saveCustomerNotification:', e.message);
  }
}

function isConfigured() {
  return Boolean(config.app.FcmServiceAccountFile);
}

async function sendToTokens(tokens, title, body, data = {}, fcmOpts = {}) {
  const cleanTokens = [...new Set((tokens || []).map((t) => String(t || '').trim()).filter(Boolean))];
  const targetServiceAccount = fcmOpts.serviceAccountFile || config.app.FcmServiceAccountFile;
  const targetProjectId = fcmOpts.projectId || projectId();
  if (cleanTokens.length === 0 || !targetServiceAccount) return 0;

  let accessToken;
  try {
    accessToken = await PushNotificationRepo.GetAccessTokenForFileAsync(targetServiceAccount);
  } catch (e) {
    console.error('[fcm] access token failed:', e.message);
    return 0;
  }

  const stringData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v != null) stringData[k] = String(v);
  }

  let sent = 0;
  for (const token of cleanTokens) {
    try {
      const isDataOnly = stringData.type === 'order_picked' || stringData.dataOnly === 'true';
      const isNewOrderAlert = stringData.type === 'new_local_order' || stringData.type === 'new_order';
      const isEarningAlert =
        stringData.type === 'delivery_earning' ||
        stringData.type === 'earning';
      const androidNotification = isNewOrderAlert
        ? {
            channel_id: 'zzoon_rider_high_alert_v4',
            sound: 'rider_high_alert',
            default_vibrate_timings: false,
            vibrate_timings: ['0s', '0.5s', '0.2s', '0.5s', '0.2s', '0.5s'],
            notification_priority: 'PRIORITY_MAX',
          }
        : isEarningAlert
          ? {
              channel_id: 'zzoon_rider_alerts_v2',
              default_sound: true,
              default_vibrate_timings: true,
              notification_priority: 'PRIORITY_HIGH',
            }
          : {
              channel_id: 'commerzaa_alerts',
              default_sound: true,
              default_vibrate_timings: true,
              notification_priority: 'PRIORITY_HIGH',
            };
      const payload = isDataOnly
        ? {
            message: {
              token,
              data: stringData,
              android: { priority: 'high' },
            },
          }
        : {
            message: {
              token,
              notification: { title: String(title || 'Commerzaa'), body: String(body || '') },
              data: stringData,
              android: {
                priority: 'high',
                notification: androidNotification,
              },
              apns: {
                payload: {
                  aps: {
                    sound: 'default',
                  },
                },
              },
            },
          };
      const res = await axios.post(fcmUrlFor(targetProjectId), payload, {
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) {
        sent += 1;
      } else {
        console.error('[fcm] send error:', res.status, JSON.stringify(res.data));
      }
    } catch (e) {
      console.error('[fcm] send failed:', e.message);
    }
  }
  return sent;
}

async function notifyCustomerOrderStatus(orderId, title, body, data = {}) {
  try {
    await ensureFcmColumns();
    const row = await db.queryOne(
      DB,
      `SELECT o.customer_clid, o.order_number, o.fulfillment_status, c.fcm_token
       FROM dbo.commerza_orders o
       LEFT JOIN dbo.tbl_customerlogin c ON c.clid = o.customer_clid
       WHERE o.id = @id
       LIMIT 1`,
      { id: Number(orderId) }
    );
    if (!row) return 0;
    const payload = {
      type: 'order',
      orderId: String(orderId),
      orderNumber: row.order_number || '',
      status: row.fulfillment_status || '',
      ...data,
    };
    if (Number(row.customer_clid || 0) > 0) {
      await saveCustomerNotification(row.customer_clid, title, body, payload);
    }
    if (!row.fcm_token) return 0;
    return sendToTokens([row.fcm_token], title, body, payload);
  } catch (e) {
    console.error('[fcm] notifyCustomerOrderStatus:', e.message);
    return 0;
  }
}

async function notifyCustomerClid(clid, title, body, data = {}) {
  const id = Number(clid || 0);
  if (!Number.isInteger(id) || id <= 0) return 0;
  try {
    await ensureFcmColumns();
    await saveCustomerNotification(id, title, body, data);
    const row = await db.queryOne(
      DB,
      `SELECT fcm_token FROM dbo.tbl_customerlogin
       WHERE clid = @id AND COALESCE(fcm_token, '') <> ''
       LIMIT 1`,
      { id }
    );
    if (!row?.fcm_token) return 0;
    return sendToTokens([row.fcm_token], title, body, data);
  } catch (e) {
    console.error('[fcm] notifyCustomerClid:', e.message);
    return 0;
  }
}

async function notifyRiderIds(riderIds, title, body, data = {}) {
  const ids = [...new Set((riderIds || []).map((id) => Number(id)).filter(Number.isInteger))];
  if (ids.length === 0) return 0;
  try {
    await ensureFcmColumns();
    const rows = await db.query(
      DB,
      `SELECT fcm_token FROM dbo.commerza_partner_staff
       WHERE id = ANY(@ids::int[]) AND COALESCE(fcm_token, '') <> ''`,
      { ids }
    );
    const riderProjectId = process.env.RIDER_FCM_PROJECT_ID || projectId();
    const riderServiceAccountFile = process.env.RIDER_FCM_SERVICE_ACCOUNT_FILE || config.app.FcmServiceAccountFile;
    return sendToTokens(rows.map((r) => r.fcm_token), title, body, data, {
      projectId: riderProjectId,
      serviceAccountFile: riderServiceAccountFile,
    });
  } catch (e) {
    console.error('[fcm] notifyRiderIds:', e.message);
    return 0;
  }
}

async function sendTestCustomerNotification(identifier, {
  title = 'Cashback Credited! (Test)',
  body = '₹50 cashback has been credited to your Commerzaa wallet.',
  type = 'cashback',
  data = {},
} = {}) {
  const raw = String(identifier ?? '').trim();
  if (!raw) throw new Error('Customer ID, loginid, phone, or email is required');
  await ensureFcmColumns();
  const numericId = /^\d+$/.test(raw) ? Number(raw) : 0;
  const customer = await db.queryOne(
    DB,
    `SELECT clid, loginid, username, fname, lname, phone, emailid, fcm_token
     FROM dbo.tbl_customerlogin
     WHERE (@numId > 0 AND clid = @numId)
        OR lower(COALESCE(loginid, '')) = lower(@raw)
        OR lower(COALESCE(username, '')) = lower(@raw)
        OR lower(COALESCE(emailid, '')) = lower(@raw)
        OR COALESCE(phone, '') = @raw
     ORDER BY clid ASC
     LIMIT 1`,
    { numId: numericId, raw }
  );
  if (!customer) {
    return { ok: false, message: `No customer found matching "${raw}"` };
  }
  const payload = { type: String(type || 'cashback'), test: 'true', ...data };
  const fcmSent = await notifyCustomerClid(customer.clid, title, body, payload);
  return {
    ok: true,
    clid: Number(customer.clid),
    loginid: customer.loginid || customer.username || '',
    name: [customer.fname, customer.lname].filter(Boolean).join(' ').trim(),
    hasFcmToken: Boolean(customer.fcm_token && String(customer.fcm_token).trim()),
    fcmSent,
    savedInApp: true,
    title,
    body,
  };
}

async function notifyMemberByRegno(regno, title, body, data = {}) {
  const r = Number(regno || 0);
  if (!Number.isInteger(r) || r <= 0) return 0;
  try {
    await ensureFcmColumns();
    const rows = await db.query(
      DB,
      `SELECT clid, fcm_token FROM dbo.tbl_customerlogin
       WHERE member_regno = @r AND COALESCE(active, 1) = 1`,
      { r }
    );
    let sent = 0;
    for (const row of rows) {
      await saveCustomerNotification(row.clid, title, body, data);
      if (row.fcm_token) {
        sent += await sendToTokens([row.fcm_token], title, body, data);
      }
    }
    return sent;
  } catch (e) {
    console.error('[fcm] notifyMemberByRegno:', e.message);
    return 0;
  }
}

async function notifyAllCustomers(title, body, data = {}) {
  try {
    await ensureFcmColumns();
    const rows = await db.query(
      DB,
      `SELECT DISTINCT fcm_token
       FROM dbo.tbl_customerlogin
       WHERE COALESCE(active, 1) = 1 AND COALESCE(fcm_token, '') <> ''
       LIMIT 1000`
    );
    const tokens = rows.map((r) => r.fcm_token).filter(Boolean);
    if (!tokens.length) return 0;
    return sendToTokens(tokens, title, body, data);
  } catch (e) {
    console.error('[fcm] notifyAllCustomers:', e.message);
    return 0;
  }
}

module.exports = {
  ensureFcmColumns,
  saveCustomerNotification,
  isConfigured,
  sendToTokens,
  notifyCustomerOrderStatus,
  notifyCustomerClid,
  notifyMemberByRegno,
  notifyAllCustomers,
  notifyRiderIds,
  sendTestCustomerNotification,
};
