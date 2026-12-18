'use strict';

const db = require('../db');
const { haversineKm } = require('./deliveryDispatch');
const shiprocket = require('./shiprocket');
const { sellingPrice, unavailableReason } = require('./productPrice');
const gstRates = require('./gstRates');

/** { hsn, gstRate } of a product at a selling price: from its HSN (apparel depends on price), else the saved rate. */
function itemGst(meta, price) {
  const check = gstRates.checkHsn(meta.hsn);
  if (check.hsn) return { hsn: check.hsn, gstRate: gstRates.rateAt(check.rule, price) };
  return { hsn: String(meta.hsn || ''), gstRate: meta.gst_rate === null || meta.gst_rate === undefined ? null : Number(meta.gst_rate) };
}

const DB = 'shopping';
const PINCODE_CACHE = new Map();
const GEO_CACHE = new Map();
const CACHE_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours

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

  setCached(GEO_CACHE, cacheKey, null);
  return null;
}

function toFiniteCoord(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Group cart items by store (pmid), auto-route each store between Local Delivery
 * (within local_radius_km -> per-km calculation ONLY) and Shiprocket Delivery
 * (beyond local_radius_km or local disabled -> product shippingcharges ONLY),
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
} = {}) {
  const cleanPin = String(pincode || '').trim();
  const pincodeInfo = /^\d{6}$/.test(cleanPin) ? await lookupPincode(cleanPin) : null;
  const resolvedCity = String(city || pincodeInfo?.city || '').trim();
  const resolvedState = String(state || pincodeInfo?.state || '').trim();

  let custLat = toFiniteCoord(latitude);
  let custLng = toFiniteCoord(longitude);
  if (custLat == null || custLng == null) {
    const geo = await geocodeLocation({ pincode: cleanPin, city: resolvedCity, state: resolvedState });
    if (geo) {
      custLat = geo.latitude;
      custLng = geo.longitude;
    }
  }

  const reqMode = String(deliveryMethod || 'auto').trim().toLowerCase();
  const requestedPickup = reqMode === 'pickup';
  const requestedShiprocketOnly = reqMode === 'shiprocket' || reqMode === 'standard';

  // Resolve product metadata (pmid, price, stock, shippingcharges, storeName) from DB. The price always comes from
  // the database (productPrice.sellingPrice); a price sent by the client is ignored.
  const sprids = [...new Set(items.map((it) => parseInt(it.sprid || it.id || 0, 10)).filter((n) => n > 0))];
  const productMetaMap = new Map();
  if (sprids.length > 0) {
    const prodRows = await db.query(
      DB,
      `SELECT sp.sprid,
              COALESCE(mp.companyid, 1) AS pmid,
              COALESCE(sp.shippingcharges, 0) AS shippingcharges,
              COALESCE(pm.companyname, 'Commerzaa Store') AS store_name,
              sp.sellmrp, sp.actualprice, sp.dap, sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end, sp.offer_type,
              sp.isverified, sp.isactive, sp.isoutofstock, sp.stocknet, sp.unit,
              mp.producttitle, pm.active AS store_active, pm.isverified AS store_verified,
              COALESCE(NULLIF(sp.hsn, ''), gm.hsn_code, '') AS hsn, gm.gst_rate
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

  const groupedByShop = new Map();
  // Items that cannot be ordered as sent ({ sprid, name, quantity, reason }); unknown products are left out of the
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
      });
    }
    if (!dbMeta) continue;
    const pmid = parseInt(dbMeta.pmid, 10) || 1;
    const price = sellingPrice(dbMeta).price;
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
    const name = String(dbMeta.producttitle || 'Item');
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
      shippingCharges: shippingPerUnit,
      lineShippingFee: Number((shippingPerUnit * qty).toFixed(2)),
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
              pm.pincode AS store_pincode,
              pm.address AS store_address,
              sd.city AS store_city,
              sd.state AS store_state,
              sd.latitude AS store_lat,
              sd.longitude AS store_lng,
              COALESCE(ds.local_delivery_enabled, TRUE) AS local_delivery_enabled,
              COALESCE(ds.local_pincodes, '') AS local_pincodes,
              COALESCE(ds.local_radius_km, 10) AS local_radius_km,
              COALESCE(ds.local_fee, 30) AS local_fee,
              COALESCE(ds.per_km_fee, 10) AS per_km_fee,
              COALESCE(ds.local_eta_text, '45-60 mins') AS local_eta_text,
              COALESCE(ds.shiprocket_enabled, FALSE) AS shiprocket_enabled,
              COALESCE(ds.default_weight_kg, 0.5) AS default_weight_kg
       FROM dbo.portal_master pm
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       LEFT JOIN dbo.commerza_shop_delivery_settings ds ON ds.pmid = pm.pmid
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
    const localDeliveryEnabled = shop ? Boolean(shop.local_delivery_enabled) : true;
    const shiprocketEnabled = Boolean(shop?.shiprocket_enabled);
    const localRadiusKm = Number(shop?.local_radius_km ?? 10);
    const localPincodes = String(shop?.local_pincodes || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);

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
    if (shopLat != null && shopLng != null && custLat != null && custLng != null) {
      distanceKm = haversineKm(shopLat, shopLng, custLat, custLng);
    }

    const pinMatchedLocally =
      Boolean(cleanPin) &&
      (cleanPin === String(shop?.store_pincode || '').trim() || localPincodes.includes(cleanPin));
    const withinLocalRadius =
      distanceKm != null ? distanceKm <= localRadiusKm : pinMatchedLocally;

    // Auto-route between local, shiprocket, or pickup
    let effectiveMethod = 'shiprocket';
    let outOfLocalRange = false;

    if (requestedPickup) {
      effectiveMethod = 'pickup';
    } else if (!requestedShiprocketOnly && localDeliveryEnabled && withinLocalRadius) {
      effectiveMethod = 'local';
    } else {
      effectiveMethod = 'shiprocket';
      if (localDeliveryEnabled && !withinLocalRadius && !shiprocketEnabled) {
        outOfLocalRange = true;
      }
    }

    const subtotal = Number(
      group.items.reduce((sum, it) => sum + Number(it.price || 0) * Number(it.quantity || 1), 0).toFixed(2)
    );

    let baseFee = 0;
    let perKmFee = 0;
    let distanceFee = 0;
    let localDeliveryFee = 0;
    let productShippingFee = 0;
    let shiprocketCourierFee = 0;
    let shiprocketCourierName = '';

    if (effectiveMethod !== 'pickup') {
      productShippingFee = Number(
        group.items.reduce((sum, it) => sum + Number(it.lineShippingFee || 0), 0).toFixed(2)
      );
    }

    if (effectiveMethod === 'local') {
      // Local delivery: base + per-km calculation + any product-level shipping charges
      baseFee = Number(shop?.local_fee ?? 30);
      perKmFee = Number(shop?.per_km_fee ?? 10);
      distanceFee = distanceKm != null ? Number((distanceKm * perKmFee).toFixed(2)) : 0;
      localDeliveryFee = Number((baseFee + distanceFee).toFixed(2));
    } else if (effectiveMethod === 'shiprocket') {
      // Shiprocket delivery: live Shiprocket rate when configured, or product shipping / distance-based courier fallback
      const totalQty = group.items.reduce((s, it) => s + Number(it.quantity || 1), 0);
      const totalWeight = Math.max(0.5, Number(shop?.default_weight_kg ?? 0.5) * totalQty);
      const liveQuote = await shiprocket.checkServiceability({
        pickupPincode: shop?.store_pincode,
        deliveryPincode: cleanPin,
        weightKg: totalWeight,
        cod: 0,
      });
      if (liveQuote && liveQuote.rate > 0) {
        shiprocketCourierFee = liveQuote.rate;
        shiprocketCourierName = liveQuote.courierName;
      } else if (productShippingFee <= 0) {
        shiprocketCourierFee = distanceKm != null
          ? Math.min(250, Math.max(50, Math.round(50 + distanceKm * 0.1)))
          : 60;
      }
    }

    const deliveryFee = Number((productShippingFee + localDeliveryFee + shiprocketCourierFee).toFixed(2));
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
      deliveryMethod: effectiveMethod,
      localDeliveryEnabled,
      shiprocketEnabled,
      localRadiusKm,
      outOfLocalRange,
      etaText: expectedDeliveryText || '',
      expectedDeliveryText,
      isNightOrder,
      nightDeliveryEndTime: nightEndTime,
      distanceKm,
      baseFee,
      perKmFee,
      distanceFee,
      localDeliveryFee,
      productShippingFee,
      shiprocketCourierFee,
      shiprocketCourierName,
      deliveryFee,
      subtotal,
      total,
      items: group.items,
    });
  }

  const totalSubtotal = Number(stores.reduce((s, st) => s + st.subtotal, 0).toFixed(2));
  const totalShipping = Number(stores.reduce((s, st) => s + st.deliveryFee, 0).toFixed(2));
  const totalGrandTotal = Number(stores.reduce((s, st) => s + st.total, 0).toFixed(2));

  return {
    stores,
    unavailableItems,
    totalSubtotal,
    totalShipping,
    totalGrandTotal,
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
  isNightDeliveryWindow,
  calculateStoreDeliveryQuotes,
};
