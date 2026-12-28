'use strict';
/**
 * Higher levels of a Bulk Marketers package, given by admin when it is approved.
 *
 * A marketer who buys e.g. "Malappuram" (district) is a District marketer. On approval admin can also make that marketer
 * earn as State "Kerala" and Zone "South Zone" - the levels above, which the marketer's own package does not cover.
 * Stored on the request (extra_levels): { state, zone, district } with canonical names; bulkCommission.js then lists the
 * marketer at those levels too. State packages need no admin step: they have nothing above them.
 */
const db = require('../db');
const { zonesOf, districtsOf, taluksOf, sameName } = require('./locationDirectory');
const { effectiveAreaSql, areaLabel, readPincodes } = require('./packageArea');
const { lookupPincode } = require('./deliveryPricing');

const DB = 'shopping';

/** Levels an admin may add above a package's own level. */
const GIVABLE = {
  zone: ['state'],
  district: ['state', 'zone', 'taluk', 'pincode'],
  taluk: ['state', 'zone', 'district', 'pincode'],
  pincode: ['state', 'zone', 'district', 'taluk'],
};

const isBulkMarketer = (businessType) => /^bulk marketer/i.test(String(businessType || '').trim());

/** True when approval needs admin to look at the levels: a Bulk Marketers package of any level but State (or no area). */
const needsLevelReview = (businessType, level) => isBulkMarketer(businessType) && Object.hasOwn(GIVABLE, level || '');

/**
 * Reads body.commissionLevels ({ state, zone, district }: a level's name, or '' / missing = not given) against the area
 * of a request. `area` = { level, state, district }. Returns { levels, error }; levels is null when none is given.
 */
async function readExtraLevels(businessType, area, body) {
  const given = body && typeof body.commissionLevels === 'object' && body.commissionLevels ? body.commissionLevels : {};
  if (!needsLevelReview(businessType, area.level)) return { levels: null };
  const levels = {};
  for (const level of GIVABLE[area.level]) {
    const name = String(given[level] ?? '').trim();
    if (!name) continue;
    if (level === 'state') {
      if (!sameName(name, area.state)) return { error: `State must be ${area.state}, the state of this package` };
      levels.state = area.state;
    } else if (level === 'district') {
      if (!area.district || !sameName(name, area.district)) return { error: `District must be ${area.district || 'the district of this package'}` };
      levels.district = area.district;
    } else if (level === 'taluk') {
      if (!area.district) return { error: 'A taluk needs the district of this package' };
      const list = await taluksIn(area.state, area.district);
      const taluk = list.find((t) => sameName(t, name));
      if (!taluk) return { error: `${name} is not a taluk of ${area.district}` };
      levels.taluk = taluk;
    } else if (level === 'pincode') {
      const { pincodes, error } = readPincodes(name);
      if (error) return { error };
      for (const pin of pincodes) {
        const place = await lookupPincode(pin);
        if (!place?.valid || !sameName(place.state, area.state)) return { error: `Pincode ${pin} is not in ${area.state}` };
      }
      levels.pincode = pincodes.join(',');
    } else {
      const zones = await zonesOf(area.state);
      const zone = zones.find((z) => sameName(z.name, name));
      if (!zone) return { error: `${name} is not a zone of ${area.state}` };
      if (area.district && !zone.districts.some((d) => sameName(d, area.district))) return { error: `${zone.name} does not include ${area.district}` };
      levels.zone = zone.name;
    }
  }
  return { levels: Object.keys(levels).length ? levels : null };
}

/**
 * Extra rows for a request's area (alias fields as effectiveAreaSql): one per level admin gave, shaped like a package of
 * that level, so the commission code treats the marketer as holding it. `extra_of` = the level of its own package.
 */
function extraAreaRows(p) {
  const x = p.extra_levels;
  if (!x || !p.area_level) return [];
  const base = { ...p, area_zone: null, area_district: null, area_taluk: null, area_pincodes: null, extra_of: p.area_level };
  const rows = [];
  if (x.state) rows.push({ ...base, area_level: 'state', area_state: x.state });
  if (x.zone) rows.push({ ...base, area_level: 'zone', area_zone: x.zone });
  if (x.district) rows.push({ ...base, area_level: 'district', area_district: x.district });
  if (x.taluk) rows.push({ ...base, area_level: 'taluk', area_district: p.area_district, area_taluk: x.taluk });
  if (x.pincode) rows.push({ ...base, area_level: 'pincode', area_district: p.area_district, area_pincodes: x.pincode });
  return rows;
}

/** Taluks of a district by name (empty when the directory does not know it). */
async function taluksIn(state, district) {
  const d = (await districtsOf(state).catch(() => [])).find((x) => sameName(x.name, district));
  return d ? (await taluksOf(d.id).catch(() => [])).map((t) => (typeof t === 'string' ? t : t.name)) : [];
}

/**
 * For the approve dialog of a Bulk Marketers request: the zones (of its district) and taluks admin can choose from, and the
 * members who are active in the same area now, with the level they hold (their own or one admin gave).
 * `area` = { level, state, district }. Returns { zones, taluks, holders }.
 */
async function levelOptions(requestId, area) {
  const [zones, taluks, rows] = await Promise.all([
    area.state ? zonesOf(area.state).catch(() => []) : [],
    area.state && area.district ? taluksIn(area.state, area.district) : [],
    db.query(
      DB,
      `SELECT r.id, r.member_login, r.member_name, r.member_mobile, r.expires_at, r.extra_levels, ${effectiveAreaSql()}
       FROM dbo.commerza_member_package_requests r
       JOIN dbo.commerza_packages p ON p.id = r.package_id
       WHERE r.area = 'partner' AND lower(trim(r.business_type)) LIKE 'bulk marketer%' AND r.status = 'approved'
         AND (r.expires_at IS NULL OR r.expires_at > NOW()) AND r.id <> @id
         AND COALESCE(r.area_level, p.area_level) IS NOT NULL
       ORDER BY r.id`,
      { id: requestId }
    ),
  ]);
  const mine = zones.filter((z) => !area.district || z.districts.some((d) => sameName(d, area.district)));
  const near = (h) => sameName(h.area_state, area.state) && (
    h.area_level === 'state' ? true
      : h.area_level === 'zone' ? mine.some((z) => sameName(z.name, h.area_zone))
        : !h.area_district || !area.district || sameName(h.area_district, area.district)
  );
  const holders = rows.flatMap((r) => [r, ...extraAreaRows(r)]).filter(near).map((h) => ({
    level: h.area_level === 'pincode' ? 'town' : h.area_level,
    area: areaLabel(h),
    memberName: h.member_name || '',
    memberLogin: h.member_login || '',
    memberMobile: h.member_mobile || '',
    setByAdmin: Boolean(h.extra_of),
    expiresAt: h.expires_at,
  }));
  return { zones: mine.map((z) => z.name), taluks, holders };
}

module.exports = { GIVABLE, isBulkMarketer, needsLevelReview, readExtraLevels, extraAreaRows, levelOptions };
