'use strict';
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');
const fcmPush = require('./fcmPush');

const DB = 'shopping';
const DEFAULT_RADIUS_KM = 3.0;

let dispatchSchemaEnsured = false;
async function ensureDispatchSchema() {
  await ensureCommerzaSchema();
  if (dispatchSchemaEnsured) return;
  await db.query(
    DB,
    `ALTER TABLE dbo.commerza_orders
       ADD COLUMN IF NOT EXISTS order_source VARCHAR(30) NOT NULL DEFAULT 'customer',
       -- customer's note to the shop (e.g. from a Shop Order Form)
       ADD COLUMN IF NOT EXISTS customer_note VARCHAR(500) NOT NULL DEFAULT '';

     ALTER TABLE dbo.commerza_partner_staff
       ADD COLUMN IF NOT EXISTS current_latitude DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS current_longitude DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMP;

     CREATE TABLE IF NOT EXISTS dbo.commerza_delivery_notifications (
       id SERIAL PRIMARY KEY,
       uid INTEGER NOT NULL,
       order_id INTEGER,
       order_number VARCHAR(60) NOT NULL DEFAULT '',
       pmid BIGINT NOT NULL DEFAULT 1,
       order_source VARCHAR(30) NOT NULL DEFAULT 'customer',
       title VARCHAR(180) NOT NULL DEFAULT '',
       body TEXT NOT NULL DEFAULT '',
       distance_km NUMERIC(8,2) NOT NULL DEFAULT 0,
       is_read BOOLEAN NOT NULL DEFAULT FALSE,
       created_at TIMESTAMP NOT NULL DEFAULT NOW()
     );

     ALTER TABLE dbo.commerza_delivery_notifications
       ADD COLUMN IF NOT EXISTS order_id INTEGER,
       ADD COLUMN IF NOT EXISTS order_number VARCHAR(60) NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS pmid BIGINT NOT NULL DEFAULT 1,
       ADD COLUMN IF NOT EXISTS order_source VARCHAR(30) NOT NULL DEFAULT 'customer',
       ADD COLUMN IF NOT EXISTS title VARCHAR(180) NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS body TEXT NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS distance_km NUMERIC(8,2) NOT NULL DEFAULT 0,
       ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE,
       ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();

     CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_notif_uid_order_id
       ON dbo.commerza_delivery_notifications (uid, order_id);`
  ).catch(() => {});
  dispatchSchemaEnsured = true;
}

/**
 * Haversine distance between two WGS84 points in kilometers.
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((R * c).toFixed(2));
}

/**
 * SQL expression computing Haversine distance (km) between rider (u) and pickup premises.
 */
const HAVERSINE_SQL = (latA, lngA, latB, lngB) => `(
  6371 * acos(
    LEAST(1.0, GREATEST(-1.0,
      cos(radians(${latA})) * cos(radians(${latB})) *
      cos(radians(${lngB}) - radians(${lngA})) +
      sin(radians(${latA})) * sin(radians(${latB}))
    ))
  )
)`;

/**
 * Notify active & online delivery boys for an unassigned local order:
 *   Tier 1: Partner's own active & available riders (matching order.pmid).
 *   Tier 2: Nearby active & available franchise/network riders within radiusKm (fallback when Tier 1 has 0 riders).
 */
async function notifyNearbyDeliveryBoys(order, { radiusKm = DEFAULT_RADIUS_KM } = {}) {
  if (!order || !order.id) return [];
  if (String(order.delivery_method || 'local').toLowerCase() !== 'local') return [];
  if (order.assigned_delivery_user_id != null) return [];
  const status = String(order.fulfillment_status || 'pending').toLowerCase();
  if (!['accepted', 'preparing'].includes(status)) return [];

  await ensureDispatchSchema();

  const shop = await db.queryOne(
    DB,
    `SELECT pm.companyname AS shop_name,
            COALESCE(w.latitude, sd.latitude) AS shop_lat,
            COALESCE(w.longitude, sd.longitude) AS shop_lng
     FROM portal_master pm
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
     LEFT JOIN LATERAL (
       SELECT latitude, longitude
       FROM dbo.commerza_warehouses
       WHERE pmid = pm.pmid AND is_active = TRUE
       ORDER BY is_primary DESC, id ASC
       LIMIT 1
     ) w ON TRUE
     WHERE pm.pmid = @pmid
     LIMIT 1`,
    { pmid: Number(order.pmid || 1) }
  );

  const pickupLat = shop?.shop_lat != null ? Number(shop.shop_lat) : null;
  const pickupLng = shop?.shop_lng != null ? Number(shop.shop_lng) : null;

  const riders = await db.query(
    DB,
    `SELECT id, pmid, full_name, current_latitude, current_longitude
     FROM dbo.commerza_partner_staff
     WHERE (user_type = 'delivery_boy' OR role = 'delivery_boy')
       AND is_active = TRUE
       AND is_available = TRUE`
  );

  const sourceLabelMap = {
    customer: 'Customer',
    website: 'Website',
    app: 'Customer App',
    order_form: 'Order Form',
    merchant: 'Merchant',
    franchise: 'Franchise',
  };
  const sourceKey = String(order.order_source || 'customer').toLowerCase();
  const sourceLabel = sourceLabelMap[sourceKey] || 'Local';
  const shopName = shop?.shop_name || 'Nearby Premises';
  const fee = Number(order.delivery_fee || 40);
  const orderPmid = Number(order.pmid || 1);

  const insertNotif = async (r, distKm, tierLabel) => {
    const title = `New ${sourceLabel} Order #${order.order_number || order.id}`;
    const body = `${shopName} (${distKm.toFixed(1)} km away • ${tierLabel}) • Earn ₹${fee.toFixed(0)} • Tap to pick before another partner accepts.`;
    return db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_delivery_notifications
         (uid, order_id, order_number, pmid, order_source, title, body, distance_km)
       VALUES
         (@uid, @orderId, @orderNumber, @pmid, @orderSource, @title, @body, @distKm)
       ON CONFLICT (uid, order_id) DO NOTHING
       RETURNING id, uid, order_id, distance_km`,
      {
        uid: Number(r.id),
        orderId: Number(order.id),
        orderNumber: String(order.order_number || `CMZ-${order.id}`),
        pmid: orderPmid,
        orderSource: sourceKey,
        title,
        body,
        distKm,
      }
    );
  };

  // Tier 1: Partner's own riders (same pmid)
  const notified = [];
  for (const r of riders) {
    if (Number(r.pmid) !== orderPmid) continue;
    let distKm = 0;
    if (pickupLat != null && pickupLng != null && r.current_latitude != null && r.current_longitude != null) {
      distKm = haversineKm(Number(r.current_latitude), Number(r.current_longitude), pickupLat, pickupLng);
    }
    const inserted = await insertNotif(r, distKm, 'Store Rider');
    if (inserted) notified.push(inserted);
  }

  // Tier 2: Nearby franchise / network riders fallback when partner has 0 available riders
  if (notified.length === 0) {
    const fallbackRadius = Math.max(Number(radiusKm || DEFAULT_RADIUS_KM), 10);
    for (const r of riders) {
      if (Number(r.pmid) === orderPmid) continue;
      const hasBothCoords =
        pickupLat != null &&
        pickupLng != null &&
        r.current_latitude != null &&
        r.current_longitude != null;

      if (!hasBothCoords) continue;
      const distKm = haversineKm(Number(r.current_latitude), Number(r.current_longitude), pickupLat, pickupLng);
      if (distKm > fallbackRadius) continue;

      const inserted = await insertNotif(r, distKm, 'Nearby Franchise');
      if (inserted) notified.push(inserted);
    }
  }

  if (notified.length > 0) {
    fcmPush.notifyRiderIds(
      notified.map((n) => n.uid),
      `New ${sourceLabel} Order #${order.order_number || order.id}`,
      `${shopName} • Earn ₹${fee.toFixed(0)} • Tap to pick before another rider accepts.`,
      { type: 'new_local_order', orderId: order.id, orderNumber: order.order_number || '' }
    ).catch(() => {});
  }

  return notified;
}

module.exports = {
  DEFAULT_RADIUS_KM,
  HAVERSINE_SQL,
  ensureDispatchSchema,
  haversineKm,
  notifyNearbyDeliveryBoys,
};
