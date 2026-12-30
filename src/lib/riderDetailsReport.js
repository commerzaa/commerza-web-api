'use strict';
const db = require('../db');

const DB = 'shopping';

/**
 * Builds a complete single-rider report (profile/login, daily online time,
 * earnings, COD details, and all order details) for Franchise, Partner, or Admin.
 */
async function getRiderSingleViewReport({ riderId = null, phone = '' } = {}) {
  let staff = null;
  if (riderId != null && Number(riderId) > 0) {
    staff = await db.queryOne(
      DB,
      `SELECT id, pmid, full_name, email, phone, vehicle_type, vehicle_number,
              is_available, is_active, last_login_at, current_latitude, current_longitude,
              location_updated_at, created_at
       FROM dbo.commerza_partner_staff
       WHERE id = @id AND (user_type = 'delivery_boy' OR role = 'delivery_boy')
       LIMIT 1`,
      { id: Number(riderId) }
    );
  }
  if (!staff && phone) {
    const cleanPhone = String(phone).trim();
    staff = await db.queryOne(
      DB,
      `SELECT id, pmid, full_name, email, phone, vehicle_type, vehicle_number,
              is_available, is_active, last_login_at, current_latitude, current_longitude,
              location_updated_at, created_at
       FROM dbo.commerza_partner_staff
       WHERE phone = @phone AND (user_type = 'delivery_boy' OR role = 'delivery_boy')
       ORDER BY id DESC
       LIMIT 1`,
      { phone: cleanPhone }
    );
  }

  if (!staff) {
    return null;
  }

  const uid = Number(staff.id);

  const dailyOnlineReport = await db.query(
    DB,
    `SELECT work_date,
            COUNT(*)::int AS sessions_count,
            COALESCE(SUM(
              CASE WHEN ended_at IS NOT NULL THEN duration_seconds
                   ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
              END
            ), 0)::int AS total_seconds,
            MIN(started_at) AS first_online_at,
            MAX(ended_at) AS last_offline_at,
            BOOL_OR(ended_at IS NULL) AS has_open_session
     FROM dbo.commerza_delivery_work_sessions
     WHERE uid = @uid
     GROUP BY work_date
     ORDER BY work_date DESC
     LIMIT 30`,
    { uid }
  ).catch(() => []);

  const sessions = await db.query(
    DB,
    `SELECT id, started_at, ended_at,
            CASE WHEN ended_at IS NOT NULL THEN duration_seconds
                 ELSE GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
            END AS duration_seconds,
            work_date
     FROM dbo.commerza_delivery_work_sessions
     WHERE uid = @uid
     ORDER BY id DESC
     LIMIT 50`,
    { uid }
  ).catch(() => []);

  const orders = await db.query(
    DB,
    `SELECT id, order_number, customer_name, customer_phone, delivery_address,
            fulfillment_status, delivery_method, total_amount, delivery_fee,
            payment_status, payment_mode, cod_collected, cod_collected_amount,
            assigned_at, updated_at, created_at
     FROM dbo.commerza_orders
     WHERE assigned_delivery_user_id = @uid
     ORDER BY updated_at DESC, id DESC
     LIMIT 100`,
    { uid }
  ).catch(() => []);

  const deposits = await db.query(
    DB,
    `SELECT id, amount, hub_name, receiver_name, receipt_number, status, created_at
     FROM dbo.commerza_delivery_cash_deposits
     WHERE uid = @uid
     ORDER BY id DESC
     LIMIT 30`,
    { uid }
  ).catch(() => []);

  const payouts = await db.query(
    DB,
    `SELECT id, amount, method, destination_account, reference_number, status, created_at
     FROM dbo.commerza_delivery_payouts
     WHERE uid = @uid
     ORDER BY id DESC
     LIMIT 30`,
    { uid }
  ).catch(() => []);

  let todayEarnings = 0;
  let totalEarnings = 0;
  let codEarnings = 0;
  let prepaidEarnings = 0;
  let totalCodCollected = 0;
  let deliveredCount = 0;
  const todayStr = new Date().toISOString().slice(0, 10);

  const formattedOrders = orders.map((o) => {
    const mode = String(
      o.payment_mode ||
      (String(o.payment_status || '').toLowerCase() === 'paid' ? 'PREPAID' : 'COD')
    ).toUpperCase();
    const isDelivered = String(o.fulfillment_status || '').toLowerCase() === 'delivered';
    const isCodCollected =
      Boolean(o.cod_collected) || String(o.payment_status || '').toLowerCase() === 'cod_paid';
    const collectedAmount = isCodCollected
      ? Number(o.cod_collected_amount || o.total_amount || 0)
      : 0;
    const fee = Number(o.delivery_fee || 0);

    if (isDelivered) {
      deliveredCount += 1;
      totalEarnings += fee;
      if (mode === 'COD') codEarnings += fee;
      else prepaidEarnings += fee;
      if (o.updated_at && new Date(o.updated_at).toISOString().slice(0, 10) === todayStr) {
        todayEarnings += fee;
      }
      if (isCodCollected) {
        totalCodCollected += collectedAmount;
      }
    }

    return {
      id: String(o.id),
      orderNumber: o.order_number || `CMZ-${o.id}`,
      customerName: o.customer_name || 'Customer',
      customerPhone: o.customer_phone || '',
      deliveryAddress: o.delivery_address || '',
      fulfillmentStatus: o.fulfillment_status || 'pending',
      paymentMode: mode,
      totalAmount: Number(o.total_amount || 0),
      deliveryFee: fee,
      codCollected: isCodCollected,
      collectedAmount,
      assignedAt: o.assigned_at,
      updatedAt: o.updated_at,
    };
  });

  const totalCodDeposited = deposits.reduce((s, d) => s + Number(d.amount || 0), 0);
  const totalWithdrawn = payouts.reduce((s, p) => s + Number(p.amount || 0), 0);
  const todayRow = dailyOnlineReport.find(
    (d) => d.work_date && new Date(d.work_date).toISOString().slice(0, 10) === todayStr
  );

  return {
    rider: {
      id: staff.id,
      pmid: staff.pmid,
      fullName: staff.full_name,
      email: staff.email || '',
      phone: staff.phone || '',
      vehicleType: staff.vehicle_type || 'bike',
      vehicleNumber: staff.vehicle_number || '',
      isActive: Boolean(staff.is_active),
      isAvailable: Boolean(staff.is_available),
      lastLoginAt: staff.last_login_at,
      currentLatitude: staff.current_latitude,
      currentLongitude: staff.current_longitude,
      locationUpdatedAt: staff.location_updated_at,
      joinedAt: staff.created_at,
    },
    summary: {
      todayOnlineSeconds: Number(todayRow?.total_seconds || 0),
      totalOrders: orders.length,
      deliveredCount,
      todayEarnings: Number(todayEarnings.toFixed(2)),
      totalEarnings: Number(totalEarnings.toFixed(2)),
      codEarnings: Number(codEarnings.toFixed(2)),
      prepaidEarnings: Number(prepaidEarnings.toFixed(2)),
      availableWalletBalance: Number(Math.max(0, totalEarnings - totalWithdrawn).toFixed(2)),
      totalCodCollected: Number(totalCodCollected.toFixed(2)),
      totalCodDeposited: Number(totalCodDeposited.toFixed(2)),
      codInHand: Number(Math.max(0, totalCodCollected - totalCodDeposited).toFixed(2)),
    },
    dailyOnlineReport: dailyOnlineReport.map((d) => ({
      workDate: d.work_date,
      sessionsCount: Number(d.sessions_count || 0),
      totalSeconds: Number(d.total_seconds || 0),
      firstOnlineAt: d.first_online_at,
      lastOfflineAt: d.last_offline_at,
      hasOpenSession: Boolean(d.has_open_session),
    })),
    sessions,
    orders: formattedOrders,
    cashDeposits: deposits,
    payoutHistory: payouts,
  };
}

module.exports = { getRiderSingleViewReport };
