'use strict';

const db = require('../db');
const { haversineKm } = require('./deliveryDispatch');
const shiprocket = require('./shiprocket');
const { sellingPrice, unavailableReason } = require('./productPrice');
const { bulkPricesOf, bulkPriceFor } = require('./bulkPrice');
const { productOnWebsiteSql } = require('./storeType');
const { ensureCommerzaSchema } = require('./commerzaSchema');
const gstRates = require('./gstRates');

/** { hsn, gstRate } of a product at a selling price: from its HSN (apparel depends on price), else the saved rate. */
function itemGst(meta, price) {
  const check = gstRates.checkHsn(meta.hsn);
  if (check.hsn) return { hsn: check.hsn, gstRate: gstRates.rateAt(check.rule, price) };
  return { hsn: String(meta.hsn || ''), gstRate: meta.gst_rate === null || meta.gst_rate === undefined ? null : Number(meta.gst_rate) };
}

const DB = 'shopping';
const LOCAL_MAX_RADIUS_KM = 5;
const PINCODE_CACHE = new Map();
const GEO_CACHE = new Map();
const ROUTE_CACHE = new Map();
const CACHE_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours
const OSRM_BASE_URL = String(process.env.OSRM_BASE_URL || 'https://router.project-osrm.org').trim().replace(/\/+$/, '');
const HAVERSINE_ROAD_FACTOR = Math.max(1, Number(process.env.HAVERSINE_ROAD_FACTOR ?? 1.25));

const NIGHT_START_HOUR = Number(process.env.NIGHT_DELIVERY_START_HOUR ?? 21); // 9:00 PM IST
const NIGHT_END_HOUR = Number(process.env.NIGHT_DELIVERY_END_HOUR ?? 8);     // 8:00 AM IST

function getCached(cache, key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(cache, key, value) {
  if (cache.size > 500) {
    const firstKey = cache.keys().next().value;
    cache.delete(firstKey);
  }
  cache.set(key, { value, ts: Date.now() });
}

function getIstHour(date = new Date()) {
  try {
    const h = Number(
      new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        hour12: false,
        timeZone: 'Asia/Kolkata',
      }).format(date)
    );
    return Number.isFinite(h) ? h % 24 : date.getHours();
  } catch (_) {
    return date.getHours();
  }
}

function isNightDeliveryWindow(date = new Date()) {
  const hour = getIstHour(date);
  if (NIGHT_START_HOUR > NIGHT_END_HOUR) {
    return hour >= NIGHT_START_HOUR || hour < NIGHT_END_HOUR;
  }
  return hour >= NIGHT_START_HOUR && hour < NIGHT_END_HOUR;
}

function formatNightEndTime(hour = NIGHT_END_HOUR) {
  const h = ((hour % 24) + 24) % 24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:00 ${suffix}`;
}

function formatExpectedDate(daysFromNow = 4) {
  const target = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  try {
    return new Intl.DateTimeFormat('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      timeZone: 'Asia/Kolkata',
    }).format(target);
  } catch (_) {
    return target.toDateString();
  }
}

/** Fallback lookup via OpenStreetMap Nominatim when api.postalpincode.in is slow or unreachable. */
async function lookupPincodeNominatim(pincode) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const url = `https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(pincode)}&country=India&format=json&addressdetails=1&limit=10`;
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'Commerzaa-Storefront/1.0' },
    });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const list = await resp.json();
    if (!Array.isArray(list) || list.length === 0) return null;

    const firstAddr = list[0]?.address || {};
    const state = String(firstAddr.state || '').trim();
    const district = String(firstAddr.state_district || '').replace(/\s+district$/i, '').trim()
      || String(firstAddr.county || '').replace(/\s+district$/i, '').trim();
    const city = String(firstAddr.city || firstAddr.town || firstAddr.village || firstAddr.county || district || '').trim();
    if (!state && !district && !city) return null;

    const seen = new Set();
    const postOffices = [];
    for (const item of list) {
      const a = item?.address || {};
      const rawArea = String(
        a.suburb || a.neighbourhood || a.village || a.town || a.city_district || a.city || a.county || String(item?.display_name || '').split(',')[0] || ''
      ).trim();
      const areaName = /^\d{6}$/.test(rawArea) ? (city || district) : rawArea;
      if (!areaName || seen.has(areaName.toLowerCase())) continue;
      seen.add(areaName.toLowerCase());
      postOffices.push({
        name: areaName,
        branchType: 'Area',
        deliveryStatus: 'Delivery',
        block: city || district,
        district,
        division: district,
        region: state,
        state,
        country: String(a.country || 'India'),
        pincode,
      });
    }

    return {
      valid: true,
      pincode,
      city: city || district || postOffices[0]?.name || '',
      district,
      state,
      country: 'India',
      area: postOffices[0]?.name || city || district,
      deliveryStatus: 'Delivery',
      postOffices,
    };
  } catch {
    return null;
  }
}

/**
 * Lookup Indian postal code metadata via https://api.postalpincode.in/pincode/{pincode}
 * with automatic OpenStreetMap Nominatim fallback if api.postalpincode.in times out.
 */
async function lookupPincode(rawPincode) {
  const pincode = String(rawPincode || '').trim();
  if (!/^\d{6}$/.test(pincode)) {
    return { valid: false, pincode, message: 'Enter a valid 6-digit pincode', postOffices: [] };
  }

  const cached = getCached(PINCODE_CACHE, pincode);
  if (cached) return cached;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(`https://api.postalpincode.in/pincode/${pincode}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timer);

    if (resp.ok) {
      const data = await resp.json();
      const first = Array.isArray(data) ? data[0] : null;
      if (first && first.Status === 'Success' && Array.isArray(first.PostOffice) && first.PostOffice.length > 0) {
        const postOffices = first.PostOffice.map((po) => ({
          name: String(po.Name || ''),
          branchType: String(po.BranchType || ''),
          deliveryStatus: String(po.DeliveryStatus || ''),
          block: String(po.Block || ''),
          district: String(po.District || ''),
          division: String(po.Division || ''),
          region: String(po.Region || ''),
          state: String(po.State || ''),
          country: String(po.Country || 'India'),
          pincode: String(po.Pincode || pincode),
        }));

        const primary = postOffices[0];
        const cleanBlock = primary.block && primary.block.toUpperCase() !== 'NA' ? primary.block : '';
        const cleanDivision = primary.division && primary.division.toUpperCase() !== 'NA' ? primary.division : '';
        const result = {
          valid: true,
          pincode,
          city: cleanBlock || cleanDivision || primary.district || primary.name,
          district: primary.district,
          state: primary.state,
          country: primary.country,
          area: primary.name,
          deliveryStatus: primary.deliveryStatus,
          postOffices,
        };
        setCached(PINCODE_CACHE, pincode, result);
        return result;
      }
      if (first && first.Status === 'Error') {
        const notFound = {
          valid: false,
          pincode,
          message: first?.Message || 'Pincode not found',
          postOffices: [],
        };
        setCached(PINCODE_CACHE, pincode, notFound);
        return notFound;
      }
    }
  } catch {
    // Fall through to Nominatim fallback below.
  }

  const fallback = await lookupPincodeNominatim(pincode);
  if (fallback) {
    setCached(PINCODE_CACHE, pincode, fallback);
    return fallback;
  }

  return {
    valid: false,
    pincode,
    message: 'Unable to verify pincode right now. You can select State and City manually.',
    postOffices: [],
  };
}

/**
 * Best-effort geocoding for a pincode / city / state using OpenStreetMap Nominatim.
 */
async function geocodeLocation({ pincode, city, state } = {}) {
  const cleanPin = String(pincode || '').trim();
  const cleanCity = String(city || '').trim();
  const cleanState = String(state || '').trim();
  const cacheKey = `${cleanPin}|${cleanCity.toLowerCase()}|${cleanState.toLowerCase()}`;
  if (!cleanPin && !cleanCity) return null;

  const cached = getCached(GEO_CACHE, cacheKey);
  if (cached !== null) return cached;

  const queries = [];
  if (/^\d{6}$/.test(cleanPin)) {
    queries.push(`https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(cleanPin)}&country=India&format=json&limit=1`);
  }
  if (cleanCity || cleanState) {
    const q = [cleanCity, cleanState, 'India'].filter(Boolean).join(', ');
    queries.push(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1`);
  }

  for (const url of queries) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CommerzaaStorefront/1.0',
        },
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const rows = await resp.json();
      if (Array.isArray(rows) && rows.length > 0 && rows[0].lat && rows[0].lon) {
        const coords = {
          latitude: Number(Number(rows[0].lat).toFixed(6)),
          longitude: Number(Number(rows[0].lon).toFixed(6)),
        };
        setCached(GEO_CACHE, cacheKey, coords);
        return coords;
      }
    } catch (_) {
      // fall through to next query
    }
  }

  return null;
}

function toFiniteCoord(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function validCoordPair(lat, lng) {
  const la = toFiniteCoord(lat);
  const ln = toFiniteCoord(lng);
  if (la == null || ln == null) return null;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
  if (la === 0 && ln === 0) return null;
  return { latitude: la, longitude: ln };
}

async function roadDistanceKm(fromLat, fromLng, toLat, toLng) {
  const cacheKey = [fromLat, fromLng, toLat, toLng].map((n) => Number(n).toFixed(5)).join(',');
  const cached = getCached(ROUTE_CACHE, cacheKey);
  if (cached) return cached;

  if (OSRM_BASE_URL) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const url = `${OSRM_BASE_URL}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=false`;
      const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      clearTimeout(timer);
      if (!response.ok) throw new Error(`OSRM returned HTTP ${response.status}`);
      const data = await response.json();
      const distanceKm = Number(data?.routes?.[0]?.distance) / 1000;
      if (data?.code !== 'Ok' || !Number.isFinite(distanceKm) || distanceKm < 0) {
        throw new Error('OSRM did not return a usable route');
      }
      const result = { distanceKm: Number(distanceKm.toFixed(2)), distanceSource: 'osrm' };
      setCached(ROUTE_CACHE, cacheKey, result);
      return result;
    } catch (error) {
      console.warn(`[deliveryPricing] OSRM unavailable; using road-adjusted fallback: ${error.message}`);
    }
  }

  const straightKm = haversineKm(fromLat, fromLng, toLat, toLng);
  const result = {
    distanceKm: Number((straightKm * HAVERSINE_ROAD_FACTOR).toFixed(2)),
    distanceSource: 'haversine_road_estimate',
  };
  setCached(ROUTE_CACHE, cacheKey, result);
  return result;
}

/**
 * Group cart items by store (pmid), auto-route each store between Local Delivery
 * (within local_radius_km -> configured distance pricing) and Shiprocket Delivery
 * (using a live Shiprocket quote only),
 * and compute expected delivery date/time with night-time exception for local orders.
 */
async function calculateStoreDeliveryQuotes({
  items = [],
  pincode = '',
  city = '',
  state = '',
  latitude = null,
  longitude = null,
  deliveryMethod = 'auto',
  cod = false,
} = {}) {
  const cleanPin = String(pincode || '').trim();
  const pincodeInfo = /^\d{6}$/.test(cleanPin) ? await lookupPincode(cleanPin) : null;
  const resolvedCity = String(city || pincodeInfo?.city || '').trim();
  const resolvedState = String(state || pincodeInfo?.state || '').trim();

  const validatedCust = validCoordPair(latitude, longitude);
  let custLat = validatedCust?.latitude ?? null;
  let custLng = validatedCust?.longitude ?? null;
  if (custLat == null || custLng == null) {
    const geo = await geocodeLocation({ pincode: cleanPin, city: resolvedCity, state: resolvedState });
    if (geo) {
      custLat = geo.latitude;
      custLng = geo.longitude;
    }
  } else if (/^\d{6}$/.test(cleanPin)) {
    const pinGeo = await geocodeLocation({ pincode: cleanPin, city: resolvedCity, state: resolvedState });
    if (pinGeo && haversineKm(custLat, custLng, pinGeo.latitude, pinGeo.longitude) > 35) {
      custLat = pinGeo.latitude;
      custLng = pinGeo.longitude;
    }
  }

  const reqMode = String(deliveryMethod || 'auto').trim().toLowerCase();
  const requestedPickup = reqMode === 'pickup';
  const requestedLocalOnly = reqMode === 'local';
  const requestedShiprocketOnly = reqMode === 'shiprocket' || reqMode === 'standard';

  // Resolve product metadata (pmid, price, stock, shippingcharges, storeName) from DB. The price always comes from
  // the database (productPrice.sellingPrice); a price sent by the client is ignored.
  const sprids = [...new Set(items.map((it) => parseInt(it.sprid || it.id || 0, 10)).filter((n) => n > 0))];
  const productMetaMap = new Map();
  if (sprids.length > 0) {
    await ensureCommerzaSchema();
    const prodRows = await db.query(
      DB,
      `SELECT sp.sprid,
              COALESCE(mp.companyid, 1) AS pmid,
              COALESCE(sp.shippingcharges, 0) AS shippingcharges,
              COALESCE(pm.companyname, 'ZzOON Store') AS store_name,
              sp.sellmrp, sp.actualprice, sp.dap, sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end, sp.offer_type,
              sp.isverified, sp.isactive, sp.isoutofstock, sp.stocknet, sp.unit,
              COALESCE(sp.weight_kg, gm.weight_kg, 0) AS weight_kg,
              COALESCE(sp.length_cms, gm.length_cm, 0) AS length_cm,
              COALESCE(sp.breadth_cms, gm.breadth_cm, 0) AS breadth_cm,
              COALESCE(sp.height_cms, gm.height_cm, 0) AS height_cm,
              mp.producttitle, pm.active AS store_active, pm.isverified AS store_verified,
              ${productOnWebsiteSql()} AS on_website,
              COALESCE(NULLIF(sp.hsn, ''), gm.hsn_code, '') AS hsn, gm.gst_rate,
              COALESCE(gm.variant_name, '') AS variant_name
       FROM dbo.ims_subproduct sp
       JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
       LEFT JOIN dbo.commerza_product_meta gm ON gm.sprid = sp.sprid
       WHERE sp.sprid = ANY(@sprids::bigint[])`,
      { sprids }
    );
    for (const r of prodRows) {
      productMetaMap.set(Number(r.sprid), r);
    }
  }

  const bulkPrices = await bulkPricesOf(sprids);
  const groupedByShop = new Map();
  // Items that cannot be ordered as sent ({ sprid, name, quantity, reason, stockOnly }); unknown products are left out of the
  // quote, the rest are still priced so the cart can show them. Order placement rejects the order when any is listed.
  const unavailableItems = [];
  // One line per product: repeated lines of the same product are added up, so together they are checked against
  // the stock (sent separately, each line could pass on its own).
  const merged = new Map();
  for (const rawItem of items) {
    const sprid = parseInt(rawItem.sprid || rawItem.id || 0, 10) || 0;
    const qty = Math.max(1, parseInt(rawItem.quantity || rawItem.qty || 1, 10) || 1);
    const prev = merged.get(sprid);
    if (prev) prev.qty += qty;
    else merged.set(sprid, { sprid, qty, rawItem });
  }
  for (const { sprid, qty, rawItem } of merged.values()) {
    const dbMeta = productMetaMap.get(sprid);
    const reason = unavailableReason(dbMeta, qty);
    if (reason) {
      unavailableItems.push({
        sprid,
        name: String(dbMeta?.producttitle || rawItem.name || `Product #${sprid}`),
        quantity: qty,
        reason,
        stockOnly: !unavailableReason(dbMeta && { ...dbMeta, isoutofstock: false, stocknet: null }, qty), // only the stock is short
      });
    }
    if (!dbMeta) continue;
    const pmid = parseInt(dbMeta.pmid, 10) || 1;
    const normalPrice = sellingPrice(dbMeta).price;
    const bulk = bulkPriceFor(bulkPrices.get(sprid), qty, normalPrice); // enough units for the seller's bulk price
    const price = bulk ? bulk.price : normalPrice;
    const shippingPerUnit = Number(dbMeta.shippingcharges) || 0;

    if (!groupedByShop.has(pmid)) {
      groupedByShop.set(pmid, {
        pmid,
        storeName: String(dbMeta?.store_name || rawItem.storeName || rawItem.product?.storeName || `Store #${pmid}`),
        items: [],
      });
    }
    // Only fields set here are stored in the order's items_json: nothing the client sent (qty, title, sku, ...)
    // can change what the shop, the courier booking or the customer's order history show.
    const variantName = String(dbMeta.variant_name || '').trim();
    const name = [String(dbMeta.producttitle || 'Item'), variantName].filter(Boolean).join(' - ');
    groupedByShop.get(pmid).items.push({
      id: String(sprid),
      sprid,
      pmid,
      name,
      title: name,
      unit: String(dbMeta.unit || 'pcs'),
      quantity: qty,
      qty,
      price,
      ...(bulk ? { normalPrice, bulkListingId: bulk.listingId } : {}),
      shippingCharges: shippingPerUnit,
      lineShippingFee: Number((shippingPerUnit * qty).toFixed(2)),
      weightKg: Number(dbMeta.weight_kg || 0),
      lengthCm: Number(dbMeta.length_cm || 0),
      breadthCm: Number(dbMeta.breadth_cm || 0),
      heightCm: Number(dbMeta.height_cm || 0),
      // GST at the time of sale, kept with the order for its tax invoice (src/lib/orderInvoice.js).
      ...itemGst(dbMeta, price),
    });
  }

  const pmids = [...groupedByShop.keys()];
  const shopMap = new Map();
  if (pmids.length > 0) {
    const shopRows = await db.query(
      DB,
      `SELECT pm.pmid,
              pm.companyname AS store_name,
      COALESCE(w.pincode, pm.pincode) AS store_pincode,
      COALESCE(w.address, pm.address) AS store_address,
      COALESCE(w.city, sd.city) AS store_city,
      COALESCE(w.state, sd.state) AS store_state,
      CASE WHEN w.id IS NOT NULL THEN w.latitude ELSE sd.latitude END AS store_lat,
      CASE WHEN w.id IS NOT NULL THEN w.longitude ELSE sd.longitude END AS store_lng,
      w.id AS warehouse_id,
      w.warehouse_code,
      w.name AS warehouse_name,
      w.location_verified AS warehouse_location_verified,
      COALESCE(w.customer_pickup_enabled, TRUE) AS customer_pickup_enabled,
      w.shiprocket_pickup_location_id,
      w.shiprocket_pickup_location_name,
      w.shiprocket_verified,
      COALESCE(w.default_weight_kg, ds.default_weight_kg, 0.5) AS warehouse_weight_kg,
      COALESCE(w.default_length_cm, ds.default_length_cm, 15) AS warehouse_length_cm,
      COALESCE(w.default_breadth_cm, ds.default_breadth_cm, 15) AS warehouse_breadth_cm,
      COALESCE(w.default_height_cm, ds.default_height_cm, 10) AS warehouse_height_cm,
              COALESCE(ds.local_delivery_enabled, TRUE) AS local_delivery_enabled,
              COALESCE(ds.local_pincodes, '') AS local_pincodes,
              COALESCE(ds.local_radius_km, 10) AS local_radius_km,
      COALESCE(ds.local_fee, 20) AS local_fee,
      COALESCE(ds.per_km_fee, 30) AS per_km_fee,
      COALESCE(ds.included_distance_km, 2) AS included_distance_km,
              COALESCE(ds.local_eta_text, '45-60 mins') AS local_eta_text,
              COALESCE(ds.shiprocket_enabled, FALSE) AS shiprocket_enabled,
              COALESCE(ds.default_weight_kg, 0.5) AS default_weight_kg
       FROM dbo.portal_master pm
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       LEFT JOIN dbo.commerza_shop_delivery_settings ds ON ds.pmid = pm.pmid
       LEFT JOIN LATERAL (
         SELECT wh.*
         FROM dbo.commerza_warehouses wh
         WHERE wh.pmid = pm.pmid AND wh.is_active = TRUE
         ORDER BY wh.is_primary DESC, wh.id ASC
         LIMIT 1
       ) w ON TRUE
       WHERE pm.pmid = ANY(@pmids::bigint[])`,
      { pmids }
    );
    for (const s of shopRows) {
      shopMap.set(Number(s.pmid), s);
    }
  }

  const nightNow = isNightDeliveryWindow();
  const nightEndTime = formatNightEndTime();
  const shiprocketEtaDate = formatExpectedDate(4);
  const stores = [];

  for (const [pmid, group] of groupedByShop.entries()) {
    const shop = shopMap.get(pmid);
    const storeName = String(shop?.store_name || group.storeName || `Store #${pmid}`);
    const localDeliveryEnabled = Boolean(shop?.local_delivery_enabled && shop?.warehouse_location_verified);
    const shiprocketEnabled = Boolean(
      shop?.shiprocket_enabled && shop?.shiprocket_verified && shop?.shiprocket_pickup_location_id
    );
    const configuredRadiusKm = Number(shop?.local_radius_km ?? LOCAL_MAX_RADIUS_KM);
    const localRadiusKm = Number.isFinite(configuredRadiusKm) && configuredRadiusKm > 0
      ? Math.min(configuredRadiusKm, 200)
      : LOCAL_MAX_RADIUS_KM;

    let shopLat = toFiniteCoord(shop?.store_lat);
    let shopLng = toFiniteCoord(shop?.store_lng);
    if ((shopLat == null || shopLng == null) && (shop?.store_pincode || shop?.store_city)) {
      const shopGeo = await geocodeLocation({
        pincode: shop?.store_pincode,
        city: shop?.store_city,
        state: shop?.store_state,
      });
      if (shopGeo) {
        shopLat = shopGeo.latitude;
        shopLng = shopGeo.longitude;
      }
    }

    let distanceKm = null;
    let distanceSource = '';
    if (shopLat != null && shopLng != null && custLat != null && custLng != null) {
      const distance = await roadDistanceKm(shopLat, shopLng, custLat, custLng);
      distanceKm = distance.distanceKm;
      distanceSource = distance.distanceSource;
    }

    const localPincodes = String(shop?.local_pincodes || '')
      .split(/[\s,;]+/)
      .map((p) => p.trim())
      .filter((p) => /^\d{6}$/.test(p));
    const pincodeAllowed = localPincodes.length === 0 || !/^\d{6}$/.test(cleanPin) || localPincodes.includes(cleanPin);
    const withinLocalRadius = distanceKm != null && distanceKm <= localRadiusKm;
    const localEligible = localDeliveryEnabled && withinLocalRadius && pincodeAllowed;
    const includedDistanceKm = Number(shop?.included_distance_km ?? 2);
    const baseFee = Number(shop?.local_fee ?? 20);
    const perKmFee = Number(shop?.per_km_fee ?? 30);
    const chargeableExtraKm = distanceKm == null
      ? null
      : Math.ceil(Math.max(0, distanceKm - includedDistanceKm));
    const localDeliveryFee = localEligible
      ? Number((baseFee + Math.max(0, chargeableExtraKm || 0) * perKmFee).toFixed(2))
      : 0;
    const localOption = localEligible
      ? { method: 'local', fee: localDeliveryFee, distanceKm, distanceSource }
      : null;

    let shiprocketQuote = null;
    let shiprocketQuoteError = '';
    let chargeableWeightKg = null;
    if (!requestedPickup && shiprocketEnabled) {
      const defaultWeight = Number(shop?.warehouse_weight_kg ?? shop?.default_weight_kg ?? 0.5);
      const actualWeight = group.items.reduce(
        (sum, item) => sum + Number(item.weightKg || defaultWeight) * Number(item.quantity || 1),
        0
      );
      const volumetricWeight = group.items.reduce(
        (sum, item) => sum + (
          Number(item.lengthCm || shop?.warehouse_length_cm || 15)
          * Number(item.breadthCm || shop?.warehouse_breadth_cm || 15)
          * Number(item.heightCm || shop?.warehouse_height_cm || 10)
          / 5000
        ) * Number(item.quantity || 1),
        0
      );
      chargeableWeightKg = Math.max(0.5, actualWeight, volumetricWeight);
      try {
        shiprocketQuote = await shiprocket.checkServiceability({
          pickupPincode: shop?.store_pincode,
          deliveryPincode: cleanPin,
          weightKg: chargeableWeightKg,
          cod: cod ? 1 : 0,
        });
      } catch (error) {
        shiprocketQuoteError = error.message || 'Shiprocket serviceability request failed';
        console.error('[delivery-pricing] Shiprocket quote failed:', shiprocketQuoteError);
      }
    }
    const shiprocketOption = shiprocketQuote?.rate > 0
      ? {
        method: 'shiprocket',
        fee: Number(shiprocketQuote.rate),
        courierName: String(shiprocketQuote.courierName || ''),
        courierId: shiprocketQuote.courierId || null,
        etd: shiprocketQuote.etd || null,
        couriers: shiprocketQuote.couriers || [],
      }
      : null;

    let effectiveMethod = 'unavailable';
    let outOfLocalRange = Boolean(localDeliveryEnabled && !localEligible);
    if (requestedPickup) {
      effectiveMethod = shop?.customer_pickup_enabled === false ? 'unavailable' : 'pickup';
    } else if (requestedLocalOnly) {
      if (localOption) effectiveMethod = 'local';
    } else if (requestedShiprocketOnly) {
      if (shiprocketOption) effectiveMethod = 'shiprocket';
    } else if (localOption) {
      effectiveMethod = 'local';
    } else if (shiprocketOption) {
      effectiveMethod = 'shiprocket';
    }

    const deliveryOptions = [
      ...(localOption ? [localOption] : []),
      ...(shiprocketOption ? [shiprocketOption] : []),
      ...(shop?.customer_pickup_enabled !== false ? [{ method: 'pickup', fee: 0 }] : []),
    ];

    const subtotal = Number(
      group.items.reduce((sum, it) => sum + Number(it.price || 0) * Number(it.quantity || 1), 0).toFixed(2)
    );

    const selectedOption = deliveryOptions.find((option) => option.method === effectiveMethod);
    const distanceFee = effectiveMethod === 'local'
      ? Number((Math.max(0, chargeableExtraKm || 0) * perKmFee).toFixed(2))
      : 0;
    const productShippingFee = 0;
    const shiprocketCourierFee = Number(shiprocketOption?.fee || 0);
    const shiprocketCourierName = String(shiprocketOption?.courierName || '');
    const deliveryFee = Number(selectedOption?.fee || 0);
    const total = Number((subtotal + deliveryFee).toFixed(2));

    // Expected delivery date/time with night-time exception for local delivery
    let isNightOrder = false;
    let expectedDeliveryText = null;
    if (effectiveMethod === 'pickup') {
      expectedDeliveryText = 'Ready in 15 mins (Store Pickup)';
    } else if (effectiveMethod === 'local') {
      if (nightNow) {
        isNightOrder = true;
        expectedDeliveryText = null; // Intentionally omitted at night; confirmed later
      } else {
        expectedDeliveryText = `Today (${String(shop?.local_eta_text || '45-60 mins')})`;
      }
    } else if (effectiveMethod === 'shiprocket' && /^\d{6}$/.test(cleanPin)) {
      expectedDeliveryText = `Expected by ${shiprocketEtaDate}`;
    }

    stores.push({
      pmid,
      storeName,
      storePincode: String(shop?.store_pincode || '').trim(),
      storeAddress: String(shop?.store_address || '').trim(),
      storeCity: String(shop?.store_city || '').trim(),
      warehouseId: shop?.warehouse_id ? Number(shop.warehouse_id) : null,
      warehouseCode: String(shop?.warehouse_code || ''),
      warehouseName: String(shop?.warehouse_name || ''),
      warehouseSnapshot: shop?.warehouse_id ? {
        id: Number(shop.warehouse_id),
        code: String(shop.warehouse_code || ''),
        name: String(shop.warehouse_name || ''),
        address: String(shop.store_address || ''),
        city: String(shop.store_city || ''),
        state: String(shop.store_state || ''),
        pincode: String(shop.store_pincode || ''),
        locationVerified: Boolean(shop.warehouse_location_verified),
        defaultWeightKg: Number(shop.warehouse_weight_kg || 0.5),
        defaultLengthCm: Number(shop.warehouse_length_cm || 15),
        defaultBreadthCm: Number(shop.warehouse_breadth_cm || 15),
        defaultHeightCm: Number(shop.warehouse_height_cm || 10),
        shiprocketPickupLocationId: String(shop.shiprocket_pickup_location_id || ''),
        shiprocketPickupLocationName: String(shop.shiprocket_pickup_location_name || ''),
        shiprocketVerified: Boolean(shop.shiprocket_verified),
      } : null,
      deliveryMethod: effectiveMethod,
      availableMethods: deliveryOptions,
      deliveryUnavailableReason: effectiveMethod === 'unavailable'
        ? (requestedPickup
          ? 'Customer pickup is not enabled for this shop warehouse'
          : requestedLocalOnly
            ? !shop?.warehouse_location_verified
              ? 'Verify the primary warehouse location before enabling local delivery'
              : `Local delivery is only available within ${localRadiusKm} km by road (this store is ${distanceKm != null ? `${distanceKm} km` : 'out of range'})`
            : requestedShiprocketOnly && shop?.shiprocket_enabled && !shiprocketEnabled
              ? 'Shiprocket is enabled but this warehouse has no verified Shiprocket pickup location'
            : requestedShiprocketOnly && shiprocketQuoteError
              ? `Unable to retrieve a live Shiprocket quote: ${shiprocketQuoteError}`
            : requestedShiprocketOnly
              ? `No Shiprocket courier is available for this route/weight (${Number((chargeableWeightKg || 0).toFixed(2))} kg)`
            : (shop?.local_delivery_enabled && !shop?.warehouse_location_verified && !shop?.shiprocket_enabled)
              ? 'Verify the primary warehouse location in Manage Warehouses before enabling local delivery'
            : (!localDeliveryEnabled && !shop?.shiprocket_enabled)
              ? 'Delivery is not configured for this store'
            : (localDeliveryEnabled && !shop?.shiprocket_enabled)
              ? (distanceKm != null
                ? `Local delivery is only within ${localRadiusKm} km of ${String(shop?.store_pincode || '').trim() || 'store'} — your address is ${distanceKm} km away (Shiprocket is not enabled for this store)`
                : `Local delivery is only within ${localRadiusKm} km of ${String(shop?.store_pincode || '').trim() || 'store'} (Shiprocket is not enabled for this store)`)
            : shiprocketQuoteError
              ? `Unable to retrieve a live Shiprocket quote: ${shiprocketQuoteError}`
            : 'No eligible local or live Shiprocket delivery quote is available')
        : '',
      localDeliveryEnabled,
      shiprocketEnabled,
      localRadiusKm,
      includedDistanceKm,
      chargeableExtraKm: effectiveMethod === 'local' ? chargeableExtraKm : 0,
      outOfLocalRange,
      etaText: expectedDeliveryText || '',
      expectedDeliveryText,
      isNightOrder,
      nightDeliveryEndTime: nightEndTime,
      distanceKm,
      distanceSource,
      baseFee,
      perKmFee,
      distanceFee,
      localDeliveryFee,
      productShippingFee,
      shiprocketCourierFee,
      shiprocketCourierName,
      shiprocketCourierId: shiprocketQuote?.courierId || null,
      shiprocketCodCharge: shiprocketQuote?.codCharge || 0,
      shiprocketCouriers: shiprocketQuote?.couriers || [],
      shiprocketQuoteEtd: shiprocketQuote?.etd || null,
      chargeableWeightKg: shiprocketQuote ? Number(chargeableWeightKg.toFixed(3)) : null,
      shiprocketQuoteError,
      shiprocketQuoteExpiresAt: shiprocketOption
        ? new Date(Date.now() + 5 * 60 * 1000).toISOString()
        : null,
      deliveryFee,
      subtotal,
      total,
      items: group.items,
    });
  }

  const totalSubtotal = Number(stores.reduce((s, st) => s + st.subtotal, 0).toFixed(2));
  const totalShipping = Number(stores.reduce((s, st) => s + st.deliveryFee, 0).toFixed(2));
  const totalGrandTotal = Number(stores.reduce((s, st) => s + st.total, 0).toFixed(2));

  const allStoresWithinLocal5Km = stores.length > 0
    && stores.every((st) => st.distanceKm != null && st.distanceKm <= LOCAL_MAX_RADIUS_KM);

  return {
    stores,
    unavailableItems,
    totalSubtotal,
    totalShipping,
    totalGrandTotal,
    localMaxRadiusKm: LOCAL_MAX_RADIUS_KM,
    allStoresWithinLocal5Km,
    isNightWindow: nightNow,
    nightDeliveryEndTime: nightEndTime,
    customerLocation: {
      pincode: cleanPin,
      city: resolvedCity,
      state: resolvedState,
      latitude: custLat,
      longitude: custLng,
    },
    pincodeInfo,
  };
}

module.exports = {
  lookupPincode,
  geocodeLocation,
  roadDistanceKm,
  validCoordPair,
  isNightDeliveryWindow,
  calculateStoreDeliveryQuotes,
};
