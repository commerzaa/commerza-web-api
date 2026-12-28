'use strict';
/**
 * Area a partner package is for (commerza_packages.area_*), set by admin on Package Plans.
 * The level decides which names are needed; names of other levels are cleared. No level = all areas.
 * Names are stored, as on commerza_franchises (state_name / zone_name / district_name).
 */
const { checkText } = require('./validators');

const AREA_FIELDS = {
  state: ['state'],
  zone: ['state', 'zone'],
  district: ['state', 'district'],
  taluk: ['state', 'district', 'taluk'],
  // plus one or more pincodes (areaPincodes); the district is optional, taken from the pincodes (lib/pincodeArea.js)
  pincode: ['state'],
};
const MAX_PINCODES = 500;
const LABELS = { state: 'State', zone: 'Zone', district: 'District', taluk: 'Taluk' };

/** One or more pincodes from a list or text (comma / space / line separated), without repeats. Returns { pincodes, error }. */
function readPincodes(input) {
  const parts = (Array.isArray(input) ? input : [input]).flatMap((v) => String(v ?? '').split(/[\s,;]+/)).filter(Boolean);
  const pincodes = [...new Set(parts)];
  const wrong = pincodes.find((p) => !/^[1-9]\d{5}$/.test(p));
  if (wrong) return { error: `${wrong.slice(0, 20)} is not a valid 6-digit pincode` };
  if (!pincodes.length) return { error: 'Enter at least one pincode' };
  if (pincodes.length > MAX_PINCODES) return { error: `Enter at most ${MAX_PINCODES} pincodes` };
  return { pincodes };
}

/**
 * Reads areaLevel / areaState / areaZone / areaDistrict / areaTaluk / areaPincodes from an admin create or update body.
 * changed is false when the body has no areaLevel, so an update keeps the saved area.
 * Returns { changed, level, state, zone, district, taluk, pincodes, error }; pincodes is comma separated text, as stored.
 */
function readPackageArea(body) {
  const b = body || {};
  const area = { changed: b.areaLevel !== undefined, level: null, choose: false, state: null, zone: null, district: null, taluk: null, pincodes: null, error: null };
  const level = String(b.areaLevel ?? '').trim().toLowerCase();
  if (!level) return area;
  if (!Object.hasOwn(AREA_FIELDS, level)) return { ...area, error: 'Area type must be State, Zone, District, Taluk or Pincode' };
  area.level = level;
  // "Member chooses the area": only the level is set here; the member picks the names when buying (readBuyerArea).
  if (b.areaChoose === true) return { ...area, choose: true };
  for (const field of AREA_FIELDS[level]) {
    const value = String(b[`area${LABELS[field]}`] ?? '').trim();
    const error = checkText(value, LABELS[field], { required: true, min: 2, max: 100 });
    if (error) return { ...area, error };
    area[field] = value;
  }
  if (level === 'pincode') {
    area.district = String(b.areaDistrict ?? '').trim().slice(0, 100) || null;
    const { pincodes, error } = readPincodes(b.areaPincodes);
    if (error) return { ...area, error };
    area.pincodes = pincodes.join(',');
  }
  return area;
}

/**
 * The area a member picks when buying a "member chooses the area" package (area_choose) of `level`.
 * Body: areaState / areaZone / areaDistrict / areaTaluk / areaPincodes (Pincode level: one or more, a list or comma
 * separated text; areaPincode, a single pincode, is still read). Returns { level, state, zone, district, taluk,
 * pincodes, error }; pincodes is comma separated text, as stored.
 */
function readBuyerArea(level, body) {
  const b = body || {};
  const area = { level, state: null, zone: null, district: null, taluk: null, pincodes: null, error: null };
  for (const field of AREA_FIELDS[level] || []) {
    const value = String(b[`area${LABELS[field]}`] ?? '').trim();
    const error = checkText(value, LABELS[field], { required: true, min: 2, max: 100 });
    if (error) return { ...area, error: `Select the ${LABELS[field].toLowerCase()} you want: ${error}` };
    area[field] = value;
  }
  if (level === 'pincode') {
    area.district = String(b.areaDistrict ?? '').trim().slice(0, 100) || null;
    const given = b.areaPincodes ?? b.areaPincode;
    const { pincodes, error } = readPincodes(given ?? '');
    if (error) return { ...area, error: error === 'Enter at least one pincode' ? 'Enter the pincode(s) you want' : error };
    area.pincodes = pincodes.join(',');
  }
  return area;
}

/**
 * SQL select list of the area a request covers, as area_level, area_state, ... : the area the member chose at purchase
 * (request columns, set for "member chooses the area" packages), else the package's fixed area. r = request, p = package.
 */
function effectiveAreaSql(r = 'r', p = 'p', prefix = '') {
  return ['level', 'state', 'zone', 'district', 'taluk', 'pincodes']
    .map((c) => `CASE WHEN ${r}.area_level IS NOT NULL THEN ${r}.area_${c} ELSE ${p}.area_${c} END AS ${prefix}area_${c}`)
    .join(', ');
}
/** SQL: the level of that area (NULL = no area). */
const effectiveLevelSql = (r = 'r', p = 'p') => `COALESCE(${r}.area_level, ${p}.area_level)`;

const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const pinList = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** True when two areas (area_level, area_state, ... rows) of the same level are the same place (pincodes: any in common). */
function sameArea(a, b) {
  if (!a?.area_level || a.area_level !== b?.area_level || !sameName(a.area_state, b.area_state)) return false;
  switch (a.area_level) {
    case 'state': return true;
    case 'zone': return sameName(a.area_zone, b.area_zone);
    case 'district': return sameName(a.area_district, b.area_district);
    case 'taluk': return sameName(a.area_district, b.area_district) && sameName(a.area_taluk, b.area_taluk);
    case 'pincode': { const mine = pinList(a.area_pincodes); return pinList(b.area_pincodes).some((p) => mine.includes(p)); }
    default: return false;
  }
}

/** "Tirur, Malappuram, Kerala" / "Pincode 676552, Malappuram, Kerala" for messages. */
function areaLabel(a) {
  if (!a?.area_level) return 'All India';
  const names = [a.area_taluk, a.area_zone, a.area_district, a.area_state].filter(Boolean).join(', ');
  return a.area_level === 'pincode' ? `Pincode ${pinList(a.area_pincodes).join(', ')}, ${names}` : names;
}

module.exports = { readPincodes, readPackageArea, readBuyerArea, effectiveAreaSql, effectiveLevelSql, sameArea, areaLabel };
