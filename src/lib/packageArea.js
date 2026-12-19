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
  pincode: ['state', 'district'], // plus one or more pincodes (areaPincodes)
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
  const area = { changed: b.areaLevel !== undefined, level: null, state: null, zone: null, district: null, taluk: null, pincodes: null, error: null };
  const level = String(b.areaLevel ?? '').trim().toLowerCase();
  if (!level) return area;
  if (!Object.hasOwn(AREA_FIELDS, level)) return { ...area, error: 'Area type must be State, Zone, District, Taluk or Pincode' };
  area.level = level;
  for (const field of AREA_FIELDS[level]) {
    const value = String(b[`area${LABELS[field]}`] ?? '').trim();
    const error = checkText(value, LABELS[field], { required: true, min: 2, max: 100 });
    if (error) return { ...area, error };
    area[field] = value;
  }
  if (level === 'pincode') {
    const { pincodes, error } = readPincodes(b.areaPincodes);
    if (error) return { ...area, error };
    area.pincodes = pincodes.join(',');
  }
  return area;
}

module.exports = { readPackageArea };
