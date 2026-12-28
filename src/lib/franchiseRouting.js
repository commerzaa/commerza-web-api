'use strict';
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');

const DB = 'shopping';

async function routeOrderToTerritoryFranchise(orderRow, storeQuote, transaction) {
  if (!orderRow?.id || !storeQuote?.pmid) throw new Error('Order and shop are required for routing');
  await ensureCommerzaSchema();
  if (!transaction) {
    return db.tx(DB, (t) => routeOrderToTerritoryFranchise(orderRow, storeQuote, t));
  }

  const queryOne = (sql, params) => transaction.queryOne(sql, params);
  const exec = (sql, params) => transaction.exec(sql, params);
  const existingRouting = await queryOne(
    'SELECT routing_mode, routing_status, franchise_id FROM dbo.commerza_order_routing WHERE order_id = @orderId',
    { orderId: Number(orderRow.id) }
  );
  if (existingRouting) {
    return {
      routingMode: existingRouting.routing_mode,
      routingStatus: existingRouting.routing_status,
      franchiseId: existingRouting.franchise_id == null ? null : Number(existingRouting.franchise_id),
    };
  }
  const pmid = Number(storeQuote.pmid);
  let warehouse = await queryOne(
    `SELECT * FROM dbo.commerza_warehouses
     WHERE pmid = @pmid AND is_active = TRUE
     ORDER BY is_primary DESC, id ASC
     LIMIT 1`,
    { pmid }
  );

  if (!warehouse) {
    const shop = await queryOne(
      `SELECT pm.companyname, pm.mobileno, pm.seller_contactno, pm.address, pm.pincode,
              sd.city, sd.state, sd.latitude, sd.longitude
       FROM dbo.portal_master pm
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       WHERE pm.pmid = @pmid
       LIMIT 1`,
      { pmid }
    );
    if (!shop) throw new Error(`Shop ${pmid} was not found while selecting its primary warehouse`);
    warehouse = await queryOne(
      `INSERT INTO dbo.commerza_warehouses (
         pmid, warehouse_code, name, is_primary, is_active, contact_name, contact_phone,
         address, city, state, pincode, latitude, longitude, shiprocket_pickup_location_name
       ) VALUES (
         @pmid, @code, @name, TRUE, TRUE, @name, @phone,
         @address, @city, @state, @pincode, @lat, @lng, ''
       )
       ON CONFLICT (pmid, warehouse_code) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      {
        pmid,
        code: `PRIMARY-${pmid}`,
        name: String(shop.companyname || storeQuote.storeName || `Shop ${pmid}`).slice(0, 150),
        phone: String(shop.mobileno || shop.seller_contactno || '').slice(0, 40),
        address: String(shop.address || storeQuote.storeAddress || ''),
        city: String(shop.city || storeQuote.storeCity || ''),
        state: String(shop.state || ''),
        pincode: String(shop.pincode || storeQuote.storePincode || '').trim(),
        lat: shop.latitude == null ? null : Number(shop.latitude),
        lng: shop.longitude == null ? null : Number(shop.longitude),
      }
    );
  }

  const warehousePin = String(warehouse.pincode || '').trim();
  const validWarehousePin = /^\d{6}$/.test(warehousePin);
  const matches = validWarehousePin
    ? await transaction.query(
      `SELECT DISTINCT f.id, f.code, f.name, f.commission_rate
       FROM dbo.commerza_franchises f
       LEFT JOIN dbo.commerza_franchise_pincodes fp
         ON fp.franchise_id = f.id AND fp.is_active = TRUE AND fp.pincode = @pin
       WHERE UPPER(f.status) = 'ACTIVE'
         AND LOWER(COALESCE(f.approval_status, 'approved')) = 'approved'
         AND (f.expires_at IS NULL OR f.expires_at > NOW())
         AND (f.pincode = @pin OR fp.pincode = @pin)
       ORDER BY f.id ASC`,
      { pin: warehousePin }
    )
    : [];

  const conflict = matches.length > 1;
  const invalidWarehouse = !validWarehousePin;
  const franchise = matches.length === 1 ? matches[0] : null;
  const quickOrder = String(storeQuote.deliveryMethod || orderRow.delivery_method || '').toLowerCase() === 'local';
  // Local delivery (within 5 km by road) bypasses Town Franchise approval and goes directly to the partner shop.
  // We still store franchiseId (when uniquely matched) so Tier 2 rider dispatch can notify that franchise's riders after 5 minutes.
  const requiresAdminReview = !quickOrder && (conflict || invalidWarehouse);
  const routingMode = quickOrder
    ? 'direct_to_shop'
    : (requiresAdminReview ? 'admin_review' : (franchise ? 'town_franchise' : 'direct_to_shop'));
  const routingStatus = quickOrder
    ? 'sent_to_shop'
    : (requiresAdminReview ? 'franchise_escalated' : (franchise ? 'awaiting_franchise_approval' : 'sent_to_shop'));
  const franchiseSlaMinutes = quickOrder ? 5 : 15;
  const shopSlaMinutes = quickOrder ? 5 : 10;
  const franchiseDueAt = new Date(Date.now() + franchiseSlaMinutes * 60 * 1000);
  const shopDueAt = new Date(Date.now() + shopSlaMinutes * 60 * 1000);
  const snapshot = {
    id: warehouse.id,
    code: warehouse.warehouse_code,
    name: warehouse.name,
    address: warehouse.address,
    landmark: warehouse.landmark,
    city: warehouse.city,
    state: warehouse.state,
    pincode: warehousePin,
    latitude: warehouse.latitude,
    longitude: warehouse.longitude,
    locationVerified: Boolean(warehouse.location_verified),
    contactName: warehouse.contact_name,
    contactPhone: warehouse.contact_phone,
    shiprocketPickupLocationId: warehouse.shiprocket_pickup_location_id,
    shiprocketPickupLocationName: warehouse.shiprocket_pickup_location_name,
    shiprocketVerified: Boolean(warehouse.shiprocket_verified),
    defaultWeightKg: Number(warehouse.default_weight_kg || 0.5),
    defaultLengthCm: Number(warehouse.default_length_cm || 15),
    defaultBreadthCm: Number(warehouse.default_breadth_cm || 15),
    defaultHeightCm: Number(warehouse.default_height_cm || 10),
  };

  await exec(
    `UPDATE dbo.commerza_orders
     SET warehouse_id = @warehouseId, warehouse_snapshot_json = @snapshot::jsonb,
         original_delivery_method = delivery_method, distance_source = @distanceSource,
         local_radius_km = @radius, included_distance_km = @includedDistance,
         local_base_fee = @baseFee, local_per_km_fee = @perKmFee,
         chargeable_extra_km = @extraKm,
         shiprocket_courier_id = @courierId,
         shiprocket_courier_name = @courierName,
         shiprocket_quote_amount = @courierRate,
         shiprocket_quote_expires_at = @quoteExpiresAt,
         updated_at = NOW()
     WHERE id = @orderId`,
    {
      orderId: Number(orderRow.id),
      warehouseId: Number(warehouse.id),
      snapshot: JSON.stringify(snapshot),
      distanceSource: String(storeQuote.distanceSource || ''),
      radius: storeQuote.localRadiusKm ?? null,
      includedDistance: storeQuote.includedDistanceKm ?? null,
      baseFee: storeQuote.baseFee ?? null,
      perKmFee: storeQuote.perKmFee ?? null,
      extraKm: storeQuote.chargeableExtraKm ?? null,
      courierId: String(storeQuote.deliveryMethod || '') === 'shiprocket' ? storeQuote.shiprocketCourierId || null : null,
      courierName: String(storeQuote.deliveryMethod || '') === 'shiprocket' ? storeQuote.shiprocketCourierName || '' : '',
      courierRate: String(storeQuote.deliveryMethod || '') === 'shiprocket' ? storeQuote.shiprocketCourierFee ?? null : null,
      quoteExpiresAt: String(storeQuote.deliveryMethod || '') === 'shiprocket' ? storeQuote.shiprocketQuoteExpiresAt : null,
    }
  );

  const sentToShopAt = routingStatus === 'sent_to_shop' ? new Date() : null;
  const slaDueAt = routingStatus === 'awaiting_franchise_approval'
    ? franchiseDueAt
    : (routingStatus === 'sent_to_shop' ? shopDueAt : null);
  const escalatedAt = routingStatus === 'franchise_escalated' ? new Date() : null;

  await exec(
    `INSERT INTO dbo.commerza_order_routing (
       order_id, routing_mode, franchise_id, warehouse_id, routing_status,
       routed_at, sent_to_shop_at, sla_due_at, escalated_at
     ) VALUES (
       @orderId, @mode, @franchiseId, @warehouseId, @status,
       NOW(), @sentToShopAt, @slaDueAt, @escalatedAt
     )
     ON CONFLICT (order_id) DO NOTHING`,
    {
      orderId: Number(orderRow.id),
      mode: routingMode,
      franchiseId: franchise?.id || null,
      warehouseId: Number(warehouse.id),
      status: routingStatus,
      sentToShopAt,
      slaDueAt,
      escalatedAt,
    }
  );
  await exec(
    `INSERT INTO dbo.commerza_order_routing_events (
       order_id, actor_type, actor_id, action, to_status, reason, metadata
     ) VALUES (
       @orderId, 'system', NULL, @action, @status, @reason, @metadata::jsonb
     )`,
    {
      orderId: Number(orderRow.id),
      action: quickOrder
        ? 'local_direct_to_shop'
        : (invalidWarehouse ? 'warehouse_pincode_missing' : (conflict ? 'territory_conflict' : (franchise ? 'routed_to_franchise' : 'routed_direct_to_shop'))),
      status: routingStatus,
      reason: quickOrder
        ? 'Local delivery (within 5 km by road) skips franchise approval and is sent directly to the partner shop'
        : (invalidWarehouse
          ? 'The selected warehouse does not have a valid six-digit pincode'
          : (conflict ? 'More than one active franchise covers the warehouse pincode' : '')),
      metadata: JSON.stringify({ warehouseId: warehouse.id, warehousePincode: warehousePin }),
    }
  );

  if (franchise) {
    return {
      routingMode,
      routingStatus,
      franchiseId: Number(franchise.id),
      franchiseCode: franchise.code,
      franchiseName: franchise.name,
      warehouse,
      warehouseSnapshot: snapshot,
    };
  }
  return { routingMode, routingStatus, warehouse, warehouseSnapshot: snapshot };
}

module.exports = { routeOrderToTerritoryFranchise };
