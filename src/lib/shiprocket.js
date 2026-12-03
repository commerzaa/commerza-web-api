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

async function assignAwb(shipmentId) {
  const token = await getToken();
  const { data } = await axios.post(`${BASE_URL}/courier/assign/awb`, { shipment_id: shipmentId }, {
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
  try {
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
      etd: best.raw?.etd || null,
      courierCount: valid.length,
    };
  } catch {
    return null;
  }
}

module.exports = { isConfigured, getToken, createAdhocOrder, assignAwb, trackByAwb, checkServiceability };
