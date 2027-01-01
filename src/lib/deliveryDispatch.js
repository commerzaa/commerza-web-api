'use strict';
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');
const fcmPush = require('./fcmPush');
const { emitShopOrderEvent } = require('./shopEvents');

const DB = 'shopping';
const DEFAULT_RADIUS_KM = 5.0;
const FALLBACK_NETWORK_RADIUS_KM = 10.0;
const TIER_ESCALATION_MINUTES = 5;
const ESCALATION_POLL_MS = 30 * 1000;

let dispatchSchemaEnsured = false;
async function ensureDispatchSchema() {
  await ensureCommerzaSchema();
  if (dispatchSchemaEnsured) return;
  await db.query(
    DB,
    `ALTER TABLE dbo.commerza_orders
       ADD COLUMN IF NOT EXISTS order_source VARCHAR(30) NOT NULL DEFAULT 'customer',
       ADD COLUMN IF NOT EXISTS customer_note VARCHAR(500) NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS parent_order_number VARCHAR(60) NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS is_multi_store BOOLEAN NOT NULL DEFAULT FALSE,
       ADD COLUMN IF NOT EXISTS dispatch_tier SMALLINT NOT NULL DEFAULT 0,
       ADD COLUMN IF NOT EXISTS dispatch_started_at TIMESTAMP,
       ADD COLUMN IF NOT EXISTS dispatch_tier_updated_at TIMESTAMP,
       ADD COLUMN IF NOT EXISTS pickup_verified_at TIMESTAMP,
       ADD COLUMN IF NOT EXISTS pickup_otp VARCHAR(8),
       ADD COLUMN IF NOT EXISTS rider_stage VARCHAR(40) NOT NULL DEFAULT '';

     UPDATE dbo.commerza_orders
       SET parent_order_number = order_number
       WHERE COALESCE(parent_order_number, '') = '';

     CREATE INDEX IF NOT EXISTS ix_commerza_orders_parent_order_number
       ON dbo.commerza_orders (parent_order_number);

     ALTER TABLE dbo.commerza_partner_staff
       ADD COLUMN IF NOT EXISTS current_latitude DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS current_longitude DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMP,
       ADD COLUMN IF NOT EXISTS rider_scope VARCHAR(30) NOT NULL DEFAULT 'partner',
       ADD COLUMN IF NOT EXISTS franchise_id INTEGER,
       ADD COLUMN IF NOT EXISTS pincode VARCHAR(20) NOT NULL DEFAULT '';

     CREATE INDEX IF NOT EXISTS ix_commerza_partner_staff_scope_franchise
       ON dbo.commerza_partner_staff (rider_scope, franchise_id)
       WHERE user_type = 'delivery_boy' OR role = 'delivery_boy';

     CREATE TABLE IF NOT EXISTS dbo.commerza_delivery_notifications (
       id SERIAL PRIMARY KEY,
       uid INTEGER NOT NULL,
       order_id INTEGER,
       order_number VARCHAR(60) NOT NULL DEFAULT '',
       parent_order_number VARCHAR(60) NOT NULL DEFAULT '',
       pmid BIGINT NOT NULL DEFAULT 1,
       order_source VARCHAR(30) NOT NULL DEFAULT 'customer',
       dispatch_tier SMALLINT NOT NULL DEFAULT 1,
       title VARCHAR(180) NOT NULL DEFAULT '',
       body TEXT NOT NULL DEFAULT '',
       distance_km NUMERIC(8,2) NOT NULL DEFAULT 0,
       is_read BOOLEAN NOT NULL DEFAULT FALSE,
       created_at TIMESTAMP NOT NULL DEFAULT NOW()
     );

     ALTER TABLE dbo.commerza_delivery_notifications
       ADD COLUMN IF NOT EXISTS order_id INTEGER,
       ADD COLUMN IF NOT EXISTS order_number VARCHAR(60) NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS parent_order_number VARCHAR(60) NOT NULL DEFAULT '',
       ADD COLUMN IF NOT EXISTS pmid BIGINT NOT NULL DEFAULT 1,
       ADD COLUMN IF NOT EXISTS order_source VARCHAR(30) NOT NULL DEFAULT 'customer',
       ADD COLUMN IF NOT EXISTS dispatch_tier SMALLINT NOT NULL DEFAULT 1,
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
 * SQL expression computing Haversine distance (km) between two WGS84 points.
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
 * Resolve the canonical parent_order_number for an order row/id/number.
 */
function parentKeyOf(order) {
  if (!order) return '';
  if (typeof order === 'string') return order.trim();
  return String(order.parent_order_number || order.order_number || '').trim();
}

/**
 * Check whether ALL active (non-cancelled) local sibling orders sharing parent_order_number
 * have been accepted by their respective shops before notifying riders.
 */
async function checkParentReadyForDispatch(orderOrParentNo) {
  await ensureDispatchSchema();
  const parentNo = parentKeyOf(orderOrParentNo);
  if (!parentNo) return { ready: false, total: 0, accepted: 0, pending: 0, siblings: [] };

  const siblings = await db.query(
    DB,
    `SELECT o.*,
            pm.companyname AS shop_name,
            COALESCE(NULLIF(w.pincode, ''), pm.pincode, '') AS shop_pincode,
            COALESCE(w.latitude, sd.latitude) AS shop_lat,
            COALESCE(w.longitude, sd.longitude) AS shop_lng,
            r.franchise_id
     FROM dbo.commerza_orders o
     LEFT JOIN portal_master pm ON pm.pmid = o.pmid
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = o.pmid
     LEFT JOIN dbo.commerza_order_routing r ON r.order_id = o.id
     LEFT JOIN LATERAL (
       SELECT latitude, longitude, pincode
       FROM dbo.commerza_warehouses
       WHERE pmid = o.pmid AND is_active = TRUE
       ORDER BY is_primary DESC, id ASC
       LIMIT 1
     ) w ON TRUE
     WHERE COALESCE(NULLIF(o.parent_order_number, ''), o.order_number) = @parentNo
       AND lower(COALESCE(o.delivery_method, '')) = 'local'
       AND lower(COALESCE(o.fulfillment_status, '')) <> 'cancelled'
     ORDER BY o.id ASC`,
    { parentNo }
  );

  const total = siblings.length;
  const accepted = siblings.filter((s) =>
    ['accepted', 'preparing', 'out_for_delivery', 'delivered'].includes(String(s.fulfillment_status || '').toLowerCase())
  ).length;
  const pending = siblings.filter((s) => String(s.fulfillment_status || '').toLowerCase() === 'pending').length;
  const alreadyAssigned = siblings.some((s) => s.assigned_delivery_user_id != null);
  const ready = total > 0 && pending === 0 && !alreadyAssigned;

  return { ready, total, accepted, pending, alreadyAssigned, siblings, parentOrderNumber: parentNo };
}

async function insertRiderNotifications(riders, primaryOrder, siblings, tier, tierLabel, pickupLat, pickupLng) {
  const sourceLabelMap = {
    customer: 'Customer',
    website: 'Website',
    app: 'Customer App',
    order_form: 'Order Form',
    merchant: 'Merchant',
    franchise: 'Franchise',
  };
  const sourceKey = String(primaryOrder.order_source || 'customer').toLowerCase();
  const sourceLabel = sourceLabelMap[sourceKey] || 'Local';
  const parentNo = parentKeyOf(primaryOrder);
  const totalFee = siblings.reduce((sum, s) => sum + Number(s.delivery_fee || 0), 0);
  const stopCount = siblings.length;
  const stopText = stopCount > 1
    ? `${stopCount} stores (${siblings.map((s) => s.shop_name || `Shop #${s.pmid}`).join(', ')})`
    : (primaryOrder.shop_name || 'Nearby Store');

  const inserted = [];
  for (const r of riders) {
    let distKm = 0;
    if (pickupLat != null && pickupLng != null && r.current_latitude != null && r.current_longitude != null) {
      distKm = haversineKm(Number(r.current_latitude), Number(r.current_longitude), pickupLat, pickupLng);
    }
    const scope = String(r.rider_scope || 'partner').toLowerCase();
    const riderRoleLabel = typeof tierLabel === 'function'
      ? tierLabel(r)
      : (scope === 'franchise' ? 'Franchise Rider' : (scope === 'partner' ? 'Partner Rider' : (tierLabel || 'Nearby Rider')));
    const title = stopCount > 1
      ? `New ${stopCount}-Store Order #${parentNo}`
      : `New ${sourceLabel} Order #${parentNo}`;
    const body = `${stopText} (${distKm.toFixed(1)} km away • ${riderRoleLabel}) • Earn ₹${totalFee.toFixed(0)} • Tap to pick before another rider accepts.`;

    const row = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_delivery_notifications
         (uid, order_id, order_number, parent_order_number, pmid, order_source, dispatch_tier, title, body, distance_km)
       VALUES
         (@uid, @orderId, @orderNumber, @parentOrderNumber, @pmid, @orderSource, @tier, @title, @body, @distKm)
       ON CONFLICT (uid, order_id) DO NOTHING
       RETURNING id, uid, order_id, distance_km`,
      {
        uid: Number(r.id),
        orderId: Number(primaryOrder.id),
        orderNumber: String(primaryOrder.order_number || `CMZ-${primaryOrder.id}`),
        parentOrderNumber: parentNo,
        pmid: Number(primaryOrder.pmid || 1),
        orderSource: sourceKey,
        tier,
        title,
        body,
        distKm,
      }
    );
    if (row) inserted.push(row);
  }

  if (inserted.length > 0) {
    const pushLabel = typeof tierLabel === 'string' && tierLabel ? tierLabel : 'Pickup Alert';
    fcmPush.notifyRiderIds(
      inserted.map((n) => n.uid),
      stopCount > 1 ? `New ${stopCount}-Store Order #${parentNo}` : `New ${sourceLabel} Order #${parentNo}`,
      `${stopText} • Earn ₹${totalFee.toFixed(0)} • ${pushLabel} — Tap to pick.`,
      {
        type: 'new_local_order',
        orderId: primaryOrder.id,
        orderNumber: parentNo,
        parentOrderNumber: parentNo,
        dispatchTier: tier,
        stopCount,
      }
    ).catch(() => {});
  }

  return inserted;
}

/**
 * Resolve effective serviceable pincodes for a rider:
 *   - Explicit rider pincode on commerza_partner_staff if set
 *   - Otherwise for partner riders: their shop's portal_master.pincode
 *   - Otherwise for franchise riders: their franchise's primary + extra pincodes
 */
function getRiderEffectivePincodes(r) {
  const raw = String(r.raw_pincode || r.pincode || '').trim();
  if (raw) return [raw];
  const scope = String(r.rider_scope || 'partner').toLowerCase();
  if (scope === 'partner') {
    const shopPin = String(r.partner_shop_pincode || '').trim();
    return shopPin ? [shopPin] : [];
  }
  if (scope === 'franchise') {
    const pins = [
      String(r.franchise_primary_pincode || '').trim(),
      ...(Array.isArray(r.franchise_extra_pincodes) ? r.franchise_extra_pincodes.map((p) => String(p || '').trim()) : []),
    ].filter(Boolean);
    return [...new Set(pins)];
  }
  return [];
}

/**
 * Simultaneous Pincode-Based Local Delivery Dispatch:
 *   - Wait until ALL active local sibling orders under parent_order_number are accepted by their shops.
 *   - Immediately (T+0) notify ALL active & available riders in that selected pincode — both
 *     partner riders AND franchise riders (plus any active pincode-matched riders) simultaneously,
 *     with NO priority window or delay for partner riders. First rider to accept locks the order.
 *   - Tier 3 fallback (T+5 min if still unassigned): expand to nearby network/part-time riders within 15km.
 */
async function startOrEscalateLocalDispatch(orderOrParentNo, { targetTier = null, radiusKm = FALLBACK_NETWORK_RADIUS_KM } = {}) {
  const status = await checkParentReadyForDispatch(orderOrParentNo);
  if (!status.ready || status.siblings.length === 0) {
    return {
      dispatched: false,
      reason: status.alreadyAssigned ? 'already_assigned' : (status.pending > 0 ? 'waiting_for_all_shops' : 'not_ready'),
      pendingShops: status.pending,
      acceptedShops: status.accepted,
      totalShops: status.total,
      notified: [],
    };
  }

  const { siblings, parentOrderNumber } = status;
  const primaryOrder = siblings[0];
  const shopPmids = [...new Set(siblings.map((s) => Number(s.pmid)))];
  const franchiseIds = [...new Set(siblings.map((s) => Number(s.franchise_id || 0)).filter((n) => n > 0))];
  const pickupLat = primaryOrder.shop_lat != null ? Number(primaryOrder.shop_lat) : null;
  const pickupLng = primaryOrder.shop_lng != null ? Number(primaryOrder.shop_lng) : null;
  const siblingPincodes = [
    ...new Set(
      siblings
        .map((s) => String(s.shop_pincode || s.delivery_pincode || '').trim())
        .filter(Boolean)
    ),
  ];
  const pickupPincode = siblingPincodes[0] || '';

  // Load all active & available riders with their shop/franchise pincode fallbacks
  const allRiders = await db.query(
    DB,
    `SELECT u.id, u.pmid, u.full_name, u.current_latitude, u.current_longitude,
            COALESCE(u.rider_scope, 'partner') AS rider_scope, u.franchise_id,
            COALESCE(TRIM(u.pincode), '') AS raw_pincode,
            COALESCE(TRIM(pm.pincode), '') AS partner_shop_pincode,
            COALESCE(TRIM(f.pincode), '') AS franchise_primary_pincode,
            ARRAY(
              SELECT fp.pincode FROM dbo.commerza_franchise_pincodes fp
              WHERE fp.franchise_id = u.franchise_id AND fp.is_active = TRUE
            ) AS franchise_extra_pincodes
     FROM dbo.commerza_partner_staff u
     LEFT JOIN portal_master pm ON pm.pmid = u.pmid
     LEFT JOIN dbo.commerza_franchises f ON f.id = u.franchise_id
     WHERE (u.user_type = 'delivery_boy' OR u.role = 'delivery_boy')
       AND u.is_active = TRUE
       AND u.is_available = TRUE`
  );

  const riderMatchesPickupPincode = (r) => {
    const rPins = getRiderEffectivePincodes(r);
    if (siblingPincodes.length > 0 && rPins.length > 0) {
      return rPins.some((pin) => siblingPincodes.includes(pin));
    }
    const scope = String(r.rider_scope || 'partner').toLowerCase();
    // Fallback only if pincode is missing on rider/shop
    if (scope === 'partner' && rPins.length === 0 && shopPmids.includes(Number(r.pmid))) {
      return true;
    }
    if (scope === 'franchise' && rPins.length === 0 && franchiseIds.length > 0 && franchiseIds.includes(Number(r.franchise_id))) {
      return true;
    }
    if (siblingPincodes.length === 0 && pickupLat != null && pickupLng != null && r.current_latitude != null && r.current_longitude != null) {
      return haversineKm(Number(r.current_latitude), Number(r.current_longitude), pickupLat, pickupLng) <= Math.max(radiusKm, DEFAULT_RADIUS_KM);
    }
    return false;
  };

  // All active riders in the selected pincode (partner + franchise + pincode-matched riders simultaneously)
  const pincodeRiders = allRiders.filter(riderMatchesPickupPincode);

  // Wider network fallback candidates (only used if order remains unpicked after TIER_ESCALATION_MINUTES)
  const networkFallbackRiders = allRiders.filter((r) => {
    if (pincodeRiders.some((p) => p.id === r.id)) return false;
    const scope = String(r.rider_scope || '').toLowerCase();
    if (scope !== 'part_time' && scope !== 'network') return false;
    if (pickupLat != null && pickupLng != null && r.current_latitude != null && r.current_longitude != null) {
      return haversineKm(Number(r.current_latitude), Number(r.current_longitude), pickupLat, pickupLng) <= Math.max(radiusKm, 15);
    }
    return pickupPincode ? getRiderEffectivePincodes(r).includes(pickupPincode) : false;
  });

  let chosenTier = 2;
  let notified = [];

  if (targetTier === 3) {
    chosenTier = 3;
    if (networkFallbackRiders.length > 0) {
      notified = await insertRiderNotifications(networkFallbackRiders, primaryOrder, siblings, 3, 'Part-Time Rider', pickupLat, pickupLng);
    }
  } else {
    // Immediate simultaneous dispatch to ALL active partner & franchise riders in the pincode
    chosenTier = 2;
    if (pincodeRiders.length > 0) {
      notified = await insertRiderNotifications(
        pincodeRiders,
        primaryOrder,
        siblings,
        2,
        pickupPincode ? `Pincode ${pickupPincode}` : 'Pickup Alert',
        pickupLat,
        pickupLng
      );
    } else if (networkFallbackRiders.length > 0) {
      chosenTier = 3;
      notified = await insertRiderNotifications(networkFallbackRiders, primaryOrder, siblings, 3, 'Part-Time Rider', pickupLat, pickupLng);
    }
  }

  // Persist dispatch tier & start timestamp across ALL sibling orders
  const siblingIds = siblings.map((s) => Number(s.id));
  await db.exec(
    DB,
    `UPDATE dbo.commerza_orders
     SET dispatch_started_at = COALESCE(dispatch_started_at, NOW()),
         dispatch_tier = GREATEST(COALESCE(dispatch_tier, 0), @tier::smallint),
         dispatch_tier_updated_at = CASE WHEN COALESCE(dispatch_tier, 0) < @tier::smallint THEN NOW() ELSE COALESCE(dispatch_tier_updated_at, NOW()) END,
         updated_at = NOW()
     WHERE id = ANY(@ids::int[])`,
    { ids: siblingIds, tier: chosenTier }
  );

  for (const s of siblings) {
    emitShopOrderEvent(Number(s.pmid), 'order_updated', {
      id: s.id,
      parentOrderNumber,
      fulfillmentStatus: s.fulfillment_status,
      dispatchTier: chosenTier,
    });
  }

  return {
    dispatched: true,
    tier: chosenTier,
    notified,
    pendingShops: 0,
    acceptedShops: status.accepted,
    totalShops: status.total,
  };
}

/**
 * Backward-compatible helper used by partnerApi.js and manual creation endpoints.
 */
async function notifyNearbyDeliveryBoys(order, opts = {}) {
  const result = await startOrEscalateLocalDispatch(order, opts);
  return result.notified || [];
}

/**
 * Periodic escalation worker (every 30s):
 *   - Tier 1 -> Tier 2 (Franchise riders) after 5 minutes with no rider accepted
 *   - Tier 2 -> Tier 3 (Part-time / network riders) after 5 more minutes with no rider accepted
 */
function startDispatchEscalationJob() {
  const tick = async () => {
    try {
      await ensureDispatchSchema();
      const dueTier2 = await db.query(
        DB,
        `SELECT DISTINCT COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number
         FROM dbo.commerza_orders
         WHERE lower(COALESCE(delivery_method, '')) = 'local'
           AND assigned_delivery_user_id IS NULL
           AND lower(COALESCE(fulfillment_status, '')) IN ('accepted', 'preparing')
           AND dispatch_tier = 1
           AND dispatch_started_at IS NOT NULL
           AND dispatch_started_at <= NOW() - (@mins::int * INTERVAL '1 minute')`,
        { mins: TIER_ESCALATION_MINUTES }
      );
      for (const row of dueTier2) {
        await startOrEscalateLocalDispatch(row.parent_order_number, { targetTier: 2 }).catch(() => {});
      }

      const dueTier3 = await db.query(
        DB,
        `SELECT DISTINCT COALESCE(NULLIF(parent_order_number, ''), order_number) AS parent_order_number
         FROM dbo.commerza_orders
         WHERE lower(COALESCE(delivery_method, '')) = 'local'
           AND assigned_delivery_user_id IS NULL
           AND lower(COALESCE(fulfillment_status, '')) IN ('accepted', 'preparing')
           AND dispatch_tier = 2
           AND COALESCE(dispatch_tier_updated_at, dispatch_started_at) <= NOW() - (@mins::int * INTERVAL '1 minute')`,
        { mins: TIER_ESCALATION_MINUTES }
      );
      for (const row of dueTier3) {
        await startOrEscalateLocalDispatch(row.parent_order_number, { targetTier: 3 }).catch(() => {});
      }
    } catch (e) {
      console.error('[dispatch-escalation] tick failed:', e.message);
    }
  };

  const handle = setInterval(tick, ESCALATION_POLL_MS);
  if (typeof handle.unref === 'function') handle.unref();
  return () => clearInterval(handle);
}

module.exports = {
  DEFAULT_RADIUS_KM,
  FALLBACK_NETWORK_RADIUS_KM,
  TIER_ESCALATION_MINUTES,
  HAVERSINE_SQL,
  ensureDispatchSchema,
  haversineKm,
  parentKeyOf,
  getRiderEffectivePincodes,
  checkParentReadyForDispatch,
  startOrEscalateLocalDispatch,
  notifyNearbyDeliveryBoys,
  startDispatchEscalationJob,
};
