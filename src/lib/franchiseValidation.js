'use strict';
/**
 * Validation shared by the Town Franchise portal (modules/franchiseApi.js) and Admin's franchise screens
 * (modules/adminApi.js), so both apply the same rules to phones, pincodes, codes and territory.
 */
const db = require('../db');
const { str } = require('./validators');

const DB = 'shopping';

/** Indian mobile: 10 digits starting 6-9; a leading +91 / 91 / 0 is accepted and stripped. */
function cleanMobile(v) {
  let s = str(v).replace(/[\s\-()]/g, '');
  if (s.startsWith('+91')) s = s.slice(3);
  else if (s.length === 12 && s.startsWith('91')) s = s.slice(2);
  else if (s.length === 11 && s.startsWith('0')) s = s.slice(1);
  return s;
}

function checkMobile(v, label = 'Phone number', { required = true } = {}) {
  const s = cleanMobile(v);
  if (!s) return required ? `${label} is required` : null;
  if (!/^[6-9]\d{9}$/.test(s)) return `${label} must be a valid 10-digit mobile number`;
  return null;
}

function checkPin(v, label = 'Pincode', { required = true } = {}) {
  const s = str(v);
  if (!s) return required ? `${label} is required` : null;
  if (!/^[1-9]\d{5}$/.test(s)) return `${label} must be a valid 6-digit pincode`;
  return null;
}

const VEHICLE_RE = /^[A-Z]{2}[ -]?\d{1,2}[ -]?[A-Z]{0,3}[ -]?\d{1,4}$/;
function checkVehicle(v, { required = false } = {}) {
  const s = str(v).toUpperCase();
  if (!s) return required ? 'Vehicle number is required' : null;
  if (!VEHICLE_RE.test(s)) return 'Vehicle number is invalid (e.g. KL 07 AB 1234)';
  return null;
}

function checkPersonName(v, label, { required = true } = {}) {
  const s = str(v);
  if (!s) return required ? `${label} is required` : null;
  if (s.length < 2 || s.length > 150) return `${label} must be 2 to 150 characters`;
  if (!/^[A-Za-z][A-Za-z .'-]*$/.test(s)) return `${label} can contain only letters, spaces, dots and hyphens`;
  return null;
}

/** Splits "682001, 682002 682003" into unique valid pincodes; returns { pins, bad } (bad = entries that are not pincodes). */
function parsePincodes(raw) {
  const parts = str(raw).split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const bad = parts.filter((p) => !/^[1-9]\d{5}$/.test(p));
  return { pins: [...new Set(parts.filter((p) => /^[1-9]\d{5}$/.test(p)))], bad };
}

/** Phone and email are franchise login identifiers, so no two franchises may share them. */
async function identifierTaken({ phone, email, exceptId = 0 }) {
  if (phone) {
    const hit = await db.queryOne(DB, 'SELECT code FROM dbo.commerza_franchises WHERE phone = @phone AND id <> @id LIMIT 1', { phone, id: exceptId });
    if (hit) return `This phone number is already used by franchise ${hit.code}`;
  }
  if (email) {
    const hit = await db.queryOne(DB, 'SELECT code FROM dbo.commerza_franchises WHERE LOWER(email) = LOWER(@email) AND id <> @id LIMIT 1', { email, id: exceptId });
    if (hit) return `This email is already used by franchise ${hit.code}`;
  }
  return null;
}

/**
 * Orders are routed to the franchise that covers a pincode, so a Town / Hub pincode may belong to only one active,
 * approved franchise. Returns a message naming the clash, or null.
 */
async function pincodeClash(pins, exceptId = 0) {
  if (!pins.length) return null;
  const hit = await db.queryOne(
    DB,
    `SELECT f.code, p.pin FROM dbo.commerza_franchises f
     JOIN LATERAL (
       SELECT f.pincode AS pin
       UNION SELECT fp.pincode FROM dbo.commerza_franchise_pincodes fp WHERE fp.franchise_id = f.id AND fp.is_active = true
     ) p ON p.pin = ANY(@pins::text[])
     WHERE f.id <> @id AND f.status = 'ACTIVE' AND COALESCE(f.approval_status, 'approved') = 'approved'
       AND f.tier IN ('Town', 'Hub')
     LIMIT 1`,
    { pins, id: exceptId }
  );
  return hit ? `Pincode ${hit.pin} is already assigned to franchise ${hit.code}` : null;
}

module.exports = { cleanMobile, checkMobile, checkPin, checkVehicle, checkPersonName, parsePincodes, identifierTaken, pincodeClash, VEHICLE_RE };
