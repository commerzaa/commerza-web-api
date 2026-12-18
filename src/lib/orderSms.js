'use strict';
/**
 * Order SMS to the customer, with the DLT templates in src/lib/sms.js:
 *
 *   sendDeliveryOtp(orderId)   DELIVERY_OTP: called when the delivery partner picks the order up. Creates the order's
 *                              random 4-digit delivery code (dbo.commerza_orders.delivery_otp) and texts it to the
 *                              customer, who tells it to the rider at the door. Sent once per order.
 *   notifyDelivered(orderId)   DELIVERED: called wherever an order becomes 'delivered' (delivery app, admin, merchant,
 *                              Shiprocket webhook). Sent once per order.
 *   deliveryOtpFor(order)      the code POST /api/delivery/orders/:id/verify-delivery expects. Orders created before
 *                              this change have no stored code and keep the old one (order id + 1234, last 4 digits).
 *
 * The send functions never throw (an SMS problem must not fail the order update) and are meant to be called without
 * await. Columns are added to dbo.commerza_orders on first use: delivery_otp, delivery_otp_sent_at, delivered_sms_at.
 */
const crypto = require('crypto');
const db = require('../db');
const sms = require('./sms');

const DB = 'shopping';

let columnsReady = null;
function ensureColumns() {
  if (!columnsReady) {
    columnsReady = db.query(DB, `ALTER TABLE dbo.commerza_orders
        ADD COLUMN IF NOT EXISTS delivery_otp VARCHAR(8),
        ADD COLUMN IF NOT EXISTS delivery_otp_sent_at TIMESTAMP,
        ADD COLUMN IF NOT EXISTS delivery_otp_verified_at TIMESTAMP,
        ADD COLUMN IF NOT EXISTS delivered_sms_at TIMESTAMP;`)
      .catch((e) => { columnsReady = null; throw e; });
  }
  return columnsReady;
}

const legacyDeliveryOtp = (id) => String(Number(id) + 1234).padStart(4, '0').slice(-4);

function deliveryOtpFor(order) {
  if (!order) return '';
  return order.delivery_otp ? String(order.delivery_otp) : legacyDeliveryOtp(order.id);
}

/** Stored delivery code of an order, or null when the order does not exist. */
async function storedDeliveryOtp(orderId) {
  await ensureColumns();
  const row = await db.queryOne(DB, 'SELECT id, delivery_otp FROM dbo.commerza_orders WHERE id = @id', { id: orderId });
  return row ? deliveryOtpFor(row) : null;
}

/** Ensures an order has a persisted 4-digit delivery_otp (used by SMS & email copies) and returns it. */
async function ensureDeliveryOtp(orderId) {
  const id = parseInt(orderId, 10);
  if (!Number.isInteger(id)) return '';
  await ensureColumns();
  await db.exec(
    DB,
    `UPDATE dbo.commerza_orders SET delivery_otp = @otp
      WHERE id = @id AND delivery_otp IS NULL`,
    { id, otp: String(crypto.randomInt(1000, 10000)) }
  );
  const row = await db.queryOne(DB, 'SELECT id, delivery_otp FROM dbo.commerza_orders WHERE id = @id', { id });
  return row ? deliveryOtpFor(row) : '';
}

/**
 * For an order in `status`: marks `column` as sent when it was not yet (so two parallel calls send one SMS), runs `send`, and clears the mark
 * again when sending fails so a later call can retry.
 */
async function sendOnce(orderId, column, status, prepare, send) {
  const id = parseInt(orderId, 10);
  if (!Number.isInteger(id) || !sms.isConfigured()) return false;
  try {
    await ensureColumns();
    if (prepare) await prepare(id);
    const order = await db.queryOne(DB, `UPDATE dbo.commerza_orders SET ${column} = NOW()
        WHERE id = @id AND ${column} IS NULL AND fulfillment_status = @status
        RETURNING id, order_number, customer_phone, delivery_otp`, { id, status });
    if (!order) return false; // already sent, or the order is not (yet) in that status
    if (!sms.normaliseMobile(order.customer_phone)) {
      console.error(`[order-sms] order ${id}: no valid customer mobile, ${column} skipped`);
      return false;
    }
    try {
      await send(order);
      return true;
    } catch (e) {
      await db.exec(DB, `UPDATE dbo.commerza_orders SET ${column} = NULL WHERE id = @id`, { id }).catch(() => {});
      throw e;
    }
  } catch (e) {
    console.error(`[order-sms] order ${id}: ${column} failed:`, e.message);
    return false;
  }
}

async function sendDeliveryOtp(orderId) {
  // Always ensure a random 4-digit delivery_otp is persisted on the order even if SMS is not configured
  await ensureDeliveryOtp(orderId).catch(() => {});
  return sendOnce(orderId, 'delivery_otp_sent_at', 'out_for_delivery',
    (id) => db.exec(DB, `UPDATE dbo.commerza_orders SET delivery_otp = @otp
        WHERE id = @id AND delivery_otp IS NULL AND fulfillment_status = 'out_for_delivery'`,
      { id, otp: String(crypto.randomInt(1000, 10000)) }),
    (o) => sms.sendTemplate(o.customer_phone, 'DELIVERY_OTP', [o.delivery_otp]));
}

function notifyDelivered(orderId) {
  return sendOnce(orderId, 'delivered_sms_at', 'delivered', null,
    (o) => sms.sendTemplate(o.customer_phone, 'DELIVERED', [o.order_number || `CMZ-${o.id}`]));
}

module.exports = { ensureColumns, deliveryOtpFor, storedDeliveryOtp, ensureDeliveryOtp, sendDeliveryOtp, notifyDelivered };
