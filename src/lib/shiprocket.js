'use strict';
const axios = require('axios');
const config = require('../config');

const BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
let cachedToken = null;
let tokenExpiresAt = 0;

function isConfigured() {
  return Boolean(config.app.ShipRocketEmail && config.app.ShipRocketPassword);
}

async function getToken() {
  if (!isConfigured()) {
    throw new Error('Shiprocket credentials (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD) are not configured in backend .env');
  }
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  const { data } = await axios.post(`${BASE_URL}/auth/login`, {
    email: config.app.ShipRocketEmail,
    password: config.app.ShipRocketPassword,
  }, { timeout: 15000 });
  cachedToken = data.token;
  // Shiprocket tokens are valid ~10 days; refresh every 8 days
  tokenExpiresAt = Date.now() + 8 * 24 * 60 * 60 * 1000;
  return cachedToken;
}

async function createAdhocOrder(payload) {
  const token = await getToken();
  const { data } = await axios.post(`${BASE_URL}/orders/create/adhoc`, payload, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 20000,
  });
  return data;
}

async function listPickupLocations() {
  const token = await getToken();
  const { data } = await axios.get(`${BASE_URL}/settings/company/pickup`, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 15000,
  });
  const locations = data?.data?.shipping_address || data?.data?.pickup_locations || data?.data;
  return Array.isArray(locations) ? locations : [];
}

async function addPickupLocation({
  pickupLocation,
  name,
  email,
  phone,
  address,
  address2 = '',
  city = '',
  state = '',
  country = 'India',
  pinCode,
  lat = null,
  lng = null,
} = {}) {
  const token = await getToken();
  const cleanPin = String(pinCode || '').replace(/\D/g, '').slice(0, 6);
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
  const label = String(pickupLocation || '').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 36);
  let fullAddress = String(address || '').trim();
  if (fullAddress.length < 10) {
    fullAddress = [fullAddress, city, state, cleanPin].filter(Boolean).join(', ');
  }
  const payload = {
    pickup_location: label,
    name: String(name || label || 'Warehouse').trim().slice(0, 100),
    email: String(email || config.app.ShipRocketEmail || '').trim(),
    phone: cleanPhone,
    address: fullAddress.slice(0, 200),
    address_2: String(address2 || '').trim().slice(0, 200),
    city: String(city || '').trim().slice(0, 60),
    state: String(state || '').trim().slice(0, 60),
    country: String(country || 'India').trim(),
    pin_code: cleanPin,
  };
  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && lat !== null && lng !== null) {
    payload.lat = Number(lat);
    payload.long = Number(lng);
  }
  const { data } = await axios.post(`${BASE_URL}/settings/company/addpickup`, payload, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 15000,
  });
  const addr = data?.address || data?.data?.address || data?.data || data;
  const id = String(addr?.id ?? addr?.pickup_location_id ?? data?.pickup_id ?? '').trim();
  const returnedName = String(addr?.pickup_location ?? label).trim();
  return { id, name: returnedName, raw: data };
}

async function ensurePickupLocationForWarehouse({ warehouse, shop } = {}) {
  if (!isConfigured() || !warehouse) return null;
  const cleanPin = String(warehouse.pincode || '').replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(cleanPin)) return null;

  const baseCode = String(warehouse.warehouse_code || `WH-${warehouse.pmid}-${warehouse.id}`)
    .replace(/[^a-zA-Z0-9 _-]/g, '')
    .trim()
    .slice(0, 36);

  const existing = await listPickupLocations();
  const match = existing.find((loc) => {
    const locPin = String(loc.pin_code ?? loc.pincode ?? '').replace(/\D/g, '');
    const locName = String(loc.pickup_location ?? loc.pickup_location_name ?? loc.name ?? '').trim();
    return locPin === cleanPin && locName.toLowerCase() === baseCode.toLowerCase();
  });
  if (match) {
    return {
      id: String(match.pickup_location_id ?? match.id ?? ''),
      name: String(match.pickup_location ?? match.pickup_location_name ?? match.name ?? baseCode),
      created: false,
    };
  }

  try {
    const created = await addPickupLocation({
      pickupLocation: baseCode,
      name: warehouse.contact_name || warehouse.contact_person || shop?.companyname || warehouse.name,
      email: shop?.comemailid || config.app.ShipRocketEmail,
      phone: warehouse.contact_phone || shop?.seller_contactno || shop?.mobileno,
      address: warehouse.address,
      address2: warehouse.landmark || '',
      city: warehouse.city,
      state: warehouse.state,
      pinCode: cleanPin,
      lat: warehouse.latitude,
      lng: warehouse.longitude,
    });
    if (created?.id) return { ...created, created: true };
  } catch (err) {
    const msg = err?.response?.data?.message || err?.response?.data?.errors || err.message;
    console.warn('[shiprocket] addPickupLocation failed:', JSON.stringify(msg));
  }

  // Re-check in case Shiprocket created it or it already existed under that label
  const refreshed = await listPickupLocations();
  const after = refreshed.find((loc) => {
    const locPin = String(loc.pin_code ?? loc.pincode ?? '').replace(/\D/g, '');
    const locName = String(loc.pickup_location ?? loc.pickup_location_name ?? loc.name ?? '').trim();
    return locPin === cleanPin && locName.toLowerCase() === baseCode.toLowerCase();
  });
  if (after) {
    return {
      id: String(after.pickup_location_id ?? after.id ?? ''),
      name: String(after.pickup_location ?? after.pickup_location_name ?? after.name ?? baseCode),
      created: false,
    };
  }
  return null;
}

async function assignAwb(shipmentId, courierId) {
  const token = await getToken();
  const payload = { shipment_id: shipmentId };
  if (courierId) payload.courier_id = Number(courierId);
  const { data } = await axios.post(`${BASE_URL}/courier/assign/awb`, payload, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 20000,
  });
  return data;
}

async function trackByAwb(awb) {
  const token = await getToken();
  const { data } = await axios.get(`${BASE_URL}/courier/track/awb/${encodeURIComponent(awb)}`, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 15000,
  });
  return data;
}

async function checkServiceability({ pickupPincode, deliveryPincode, weightKg = 0.5, cod = 0 } = {}) {
  if (!isConfigured()) return null;
  const pPin = String(pickupPincode || '').trim();
  const dPin = String(deliveryPincode || '').trim();
  if (!/^\d{6}$/.test(pPin) || !/^\d{6}$/.test(dPin)) return null;
  const token = await getToken();
  const { data } = await axios.get(`${BASE_URL}/courier/serviceability/`, {
    headers: { Authorization: `Bearer ${token}` },
    params: {
      pickup_postcode: pPin,
      delivery_postcode: dPin,
      weight: Math.max(0.1, Number(weightKg) || 0.5),
      cod: cod ? 1 : 0,
    },
    timeout: 3500,
  });
  const couriers = data?.data?.available_courier_companies;
  if (!Array.isArray(couriers) || couriers.length === 0) return null;
  const valid = couriers
    .map((c) => {
      const totalRate = Number(c?.rate ?? 0) || (Number(c?.freight_charge || 0) + (cod ? Number(c?.cod_charges || 0) : 0));
      return { raw: c, totalRate: Number(totalRate.toFixed(2)) };
    })
    .filter((x) => x.totalRate > 0 && !x.raw?.blocked)
    .sort((a, b) => a.totalRate - b.totalRate);
  if (valid.length === 0) return null;
  const best = valid[0];
  return {
    rate: best.totalRate,
    courierName: String(best.raw?.courier_name || 'Shiprocket'),
    courierId: best.raw?.courier_company_id == null ? null : String(best.raw.courier_company_id),
    codCharge: Number(best.raw?.cod_charges || 0),
    etd: best.raw?.etd || null,
    courierCount: valid.length,
    couriers: valid.map(({ raw, totalRate }) => ({
      courierId: raw?.courier_company_id == null ? null : String(raw.courier_company_id),
      courierName: String(raw?.courier_name || 'Shiprocket'),
      rate: totalRate,
      codCharge: Number(raw?.cod_charges || 0),
      etd: raw?.etd || null,
      rating: Number(raw?.rating || 0) || null,
    })),
  };
}

module.exports = { isConfigured, getToken, listPickupLocations, addPickupLocation, ensurePickupLocationForWarehouse, createAdhocOrder, assignAwb, trackByAwb, checkServiceability };
