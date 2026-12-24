'use strict';
/**
 * Delivery area of a bulk listing (commerza_bulk_listings.area_*): where the seller delivers the bulk product. Same levels
 * as a package area (lib/packageArea.js); no level = All India. A Bulk shop sees other sellers' listings only when they
 * deliver to its area:
 *   - the area of its active Bulk package (State / Zone / District / Taluk / Pincode), or
 *   - the shop's own pincode, when the package has no area.
 * A wider package sees everything inside it (a Kerala package sees a Malappuram listing) and a narrower one sees the
 * wider listings that include it. Pincodes and taluks are matched through India Post: a package for 676307 and 676101 sees
 * a Tirur taluk listing, and a Tirur taluk package sees a listing for 676307. A pincode listing is also open to nearby
 * shops: those whose pincode is in the same taluk (a 676307 shop sees a 676101 listing, marked nearby). The districts of a zone come from lib/locationDirectory.js.
 */
const db = require('../db');
const { readPackageArea, effectiveAreaSql } = require('./packageArea');
const { lookupPincode } = require('./deliveryPricing');
const { zonesOf, districtName, sameName } = require('./locationDirectory');

const DB = 'shopping';
const low = (v) => String(v || '').trim().toLowerCase();
const pins = (v) => String(v || '').split(',').filter(Boolean);

/** Reads { areaLevel: 'all' | level, areaState, ... } of the partner's form; the seller must choose one. Returns { error } or { values } for SQL. */
function readDeliveryArea(input) {
  const body = input && typeof input === 'object' ? input : {};
  if (!low(body.areaLevel)) return { error: 'Choose the delivery area: All India, State, Zone, District, Taluk or Pincode' };
  const level = low(body.areaLevel) === 'all' ? '' : body.areaLevel;
  const a = readPackageArea({ ...body, areaLevel: level });
  if (a.error) return { error: `Delivery area: ${a.error}` };
  return {
    values: {
      areaLevel: a.level, areaState: a.state, areaZone: a.zone, areaDistrict: a.district, areaTaluk: a.taluk, areaPincodes: a.pincodes,
    },
  };
}

const MAX_AREAS = 20;
const toRow = (v) => ({
  area_level: v.areaLevel, area_state: v.areaState, area_zone: v.areaZone, area_district: v.areaDistrict, area_taluk: v.areaTaluk,
  area_pincodes: (v.areaPincodes || []).join(','),
});
const sameArea = (a, b) => ['area_level', 'area_state', 'area_zone', 'area_district', 'area_taluk', 'area_pincodes'].every((k) => low(a[k]) === low(b[k]));

/**
 * Reads the seller's list of delivery areas (body.deliveryAreas, or the single body.deliveryArea). Each is checked like one area.
 * All India covers everything, so it is kept alone. Returns { error } or { list: [values...] } (the first is the main area).
 */
function readDeliveryAreas(input) {
  const raw = Array.isArray(input?.deliveryAreas) && input.deliveryAreas.length ? input.deliveryAreas : [input?.deliveryArea];
  if (raw.length > MAX_AREAS) return { error: `Delivery area: add at most ${MAX_AREAS} areas` };
  const list = [];
  for (let n = 0; n < raw.length; n += 1) {
    const one = readDeliveryArea(raw[n]);
    if (one.error) return { error: raw.length > 1 ? `${one.error} (area ${n + 1})` : one.error };
    if (!list.some((x) => sameArea(toRow(x.values), toRow(one.values)))) list.push(one);
  }
  const all = list.find((x) => !x.values.areaLevel);
  return { list: (all ? [all] : list).map((x) => x.values) };
}

/** Extra areas (after the main one) as saved in area_extra; always an array of rows. */
function extraAreas(r) {
  const v = typeof r.area_extra === 'string' ? (() => { try { return JSON.parse(r.area_extra); } catch { return []; } })() : r.area_extra;
  return Array.isArray(v) ? v : [];
}

/** All areas of a listing row (the main one first), as rows; [] = All India. */
function allAreaRows(r) {
  return r.area_level ? [r, ...extraAreas(r)] : [];
}

/** The saved areas in the shape the form sends: [{ areaLevel, ... }], the main area first. */
function deliveryAreasOut(r) {
  return [deliveryAreaOut(r), ...extraAreas(r).map(deliveryAreaOut)];
}

/** The saved area in the shape the form sends. */
function deliveryAreaOut(r) {
  return {
    areaLevel: r.area_level || 'all',
    areaState: r.area_state || '',
    areaZone: r.area_zone || '',
    areaDistrict: r.area_district || '',
    areaTaluk: r.area_taluk || '',
    areaPincodes: pins(r.area_pincodes),
  };
}

/** "All India", "Malappuram, Kerala", "Pincodes 676101, 676307 (Malappuram, Kerala)"; several areas are joined with "; ". */
function areaText(r) {
  return [r, ...extraAreas(r)].map(oneAreaText).join('; ');
}

function oneAreaText(r) {
  if (!r.area_level) return 'All India';
  const names = [r.area_taluk, r.area_zone, r.area_district, r.area_state].filter(Boolean).join(', ');
  if (r.area_level !== 'pincode') return names;
  const list = pins(r.area_pincodes);
  const shown = list.slice(0, 5).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');
  return `${list.length === 1 ? 'Pincode' : 'Pincodes'} ${shown}${names ? ` (${names})` : ''}`;
}

/** Taluk names of a looked-up pincode (India Post "block"); [] when it is not known. */
function taluksOfPlace(place) {
  if (!place?.valid) return [];
  const known = (list) => [...new Set(list.map(low).filter((t) => t && t !== 'na'))];
  const blocks = known((place.postOffices || []).map((p) => p.block));
  return blocks.length ? blocks : known([place.city]);
}

/** Map pincode -> taluk names. A few lookups at a time (a package can have 500 pincodes); answers are cached. */
async function taluksOfPincodes(pincodes) {
  const found = new Map();
  const queue = [...new Set(pincodes)];
  await Promise.all(Array.from({ length: Math.min(10, queue.length) }, async () => {
    for (let p = queue.shift(); p; p = queue.shift()) found.set(p, taluksOfPlace(await lookupPincode(p)));
  }));
  return found;
}

/**
 * Links pincodes and taluks, looking up only what approved listings of the same district need. Sets on each area:
 *   taluks = the listed taluks a pincode area is in; nearbyPins = other listed pincodes in its taluk; talukPins = the listed pincodes inside a taluk area.
 */
async function linkTaluks(areas, listings, shopCity) {
  return Promise.all(areas.map(async (a) => {
    const near = listings.filter((l) => low(l.area_state) === low(a.area_state) && low(l.area_district) === low(a.area_district));
    if (a.area_level === 'pincode') {
      const listed = [...new Set(near.filter((l) => l.area_level === 'taluk').map((l) => low(l.area_taluk)))];
      const mine = pins(a.area_pincodes);
      const others = near.filter((l) => l.area_level === 'pincode').flatMap((l) => pins(l.area_pincodes)).filter((p) => !mine.includes(p));
      if (!listed.length && !others.length) return { ...a, taluks: [], nearbyPins: [] };
      const [own, places] = await Promise.all([taluksOfPincodes(mine), taluksOfPincodes(others)]);
      const ownTaluks = [...new Set([...own.values()].flat().concat(shopCity || []))];
      const isOwn = (t) => ownTaluks.some((o) => sameName(o, t));
      return { ...a, taluks: listed.filter(isOwn), nearbyPins: [...places].filter(([, taluks]) => taluks.some(isOwn)).map(([p]) => p) };
    }
    if (a.area_level === 'taluk') {
      const places = await taluksOfPincodes(near.filter((l) => l.area_level === 'pincode').flatMap((l) => pins(l.area_pincodes)));
      return { ...a, talukPins: [...places].filter(([, taluks]) => taluks.some((t) => sameName(t, a.area_taluk))).map(([p]) => p) };
    }
    return a;
  }));
}

/** Where a Bulk shop is: the areas of its active Bulk packages (request ids) and its own pincode. */
async function bulkViewer(pmid, requestIds) {
  const [areas, shop, listingRows] = await Promise.all([
    db.query(
      DB,
      `SELECT ${effectiveAreaSql()}
       FROM dbo.commerza_member_package_requests r
       JOIN dbo.commerza_packages p ON p.id = r.package_id
       WHERE r.id = ANY(@ids::bigint[]) AND r.area = 'partner' AND COALESCE(r.area_level, p.area_level) IS NOT NULL`,
      { ids: requestIds }
    ),
    db.queryOne(
      DB,
      `SELECT pm.pincode, sd.city, sd.state FROM portal_master pm
       LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid WHERE pm.pmid = @pmid`,
      { pmid }
    ),
    db.query(
      DB,
      `SELECT area_level, area_state, area_zone, area_district, area_taluk, area_pincodes, area_extra FROM dbo.commerza_bulk_listings
       WHERE status = 'approved' AND area_level IS NOT NULL`
    ),
  ]);
  // Every area of every approved listing (the extra ones too), one row each.
  const listings = listingRows.flatMap((l) => allAreaRows(l)).filter((l) => ['zone', 'taluk', 'pincode'].includes(l.area_level));
  const pincode = /^\d{6}$/.test(String(shop?.pincode || '').trim()) ? String(shop.pincode).trim() : '';
  // Without a package area the shop's own pincode decides.
  const place = pincode && !areas.length ? await lookupPincode(pincode) : null;
  const found = place?.valid ? place : null;
  // India Post and the district list spell some names differently (Kasargod / Kasaragod).
  const district = found ? await districtName(found.state, found.district) : '';
  const own = areas.length ? [] : [{
    area_level: 'pincode', area_state: found?.state || shop?.state || '', area_district: district, area_pincodes: pincode,
  }];
  const viewerAreas = await linkTaluks(areas.length ? areas : own, listings, areas.length ? '' : shop?.city);
  // Zones matter only for a zone package, or when a zone listing exists in the viewer's state.
  const zoneStates = new Set(viewerAreas.filter((a) => a.area_level !== 'state'
    && (a.area_level === 'zone' || listings.some((l) => l.area_level === 'zone' && low(l.area_state) === low(a.area_state)))).map((a) => low(a.area_state)).filter(Boolean));
  const zoneRows = (await Promise.all([...zoneStates].map(async (state) => (await zonesOf(state))
    .flatMap((z) => z.districts.map((d) => ({ state, zone: low(z.name), district: low(d) })))))).flat();
  return { pmid, areas: viewerAreas, fromPackage: areas.length > 0, pincode, zoneRows };
}

/** The viewer's area as text, e.g. "Tirur, Malappuram, Kerala"; '' when it is not known. */
function viewerAreaText(viewer) {
  if (!viewer.fromPackage && !viewer.pincode) return '';
  return viewer.areas.map(areaText).join('; ');
}

/**
 * SQL condition: listing `alias` is the viewer's own or delivers to the viewer's area. Adds its values to params.
 * nearby: also the pincode listings of the same taluk as the viewer's pincodes.
 */
function deliversTo(viewer, params, { alias = 'i', nearby = true, extra = false, main = false } = {}) {
  if (!extra) {
    // A listing also delivers to the viewer when any of its extra areas (area_extra) does.
    const rows = `jsonb_to_recordset(COALESCE(${alias}.area_extra, '[]'::jsonb)) AS x(area_level text, area_state text, area_zone text, area_district text, area_taluk text, area_pincodes text)`;
    const main = deliversTo(viewer, params, { alias, nearby, extra: true, main: true });
    const more = deliversTo(viewer, params, { alias: 'x', nearby, extra: true });
    return `(${main} OR EXISTS (SELECT 1 FROM ${rows} WHERE ${more}))`;
  }
  const c = (name) => `${alias}.area_${name}`;
  const is = (level) => `${c('level')} = '${level}'`;
  const same = (name, param) => `lower(trim(${c(name)})) = @${param}`;
  const anyOf = (name, param) => `lower(trim(${c(name)})) = ANY(@${param}::text[])`;
  const listPins = `string_to_array(${c('pincodes')}, ',')`;
  params.vPmid = viewer.pmid;
  params.vPins = viewer.pincode ? [viewer.pincode] : [];
  const ors = main ? [`${c('level')} IS NULL`, `${alias}.pmid = @vPmid`] : [];
  if (!viewer.fromPackage) ors.push(`(${is('pincode')} AND ${listPins} && @vPins::text[])`);

  viewer.areas.forEach((a, n) => {
    const state = low(a.area_state);
    if (!state) return;
    params[`vState${n}`] = state;
    const inState = same('state', `vState${n}`);
    if (a.area_level === 'state') { ors.push(`(${inState})`); return; }
    const zones = viewer.zoneRows.filter((z) => z.state === state);
    if (a.area_level === 'zone') {
      params[`vZone${n}`] = low(a.area_zone);
      params[`vZoneDistricts${n}`] = zones.filter((z) => z.zone === low(a.area_zone)).map((z) => z.district);
      ors.push(`(${inState} AND (${is('state')} OR (${is('zone')} AND ${same('zone', `vZone${n}`)})
        OR (${c('district')} IS NOT NULL AND ${anyOf('district', `vZoneDistricts${n}`)})))`);
      return;
    }
    const district = low(a.area_district);
    params[`vDistrict${n}`] = district;
    params[`vZones${n}`] = zones.filter((z) => z.district === district).map((z) => z.zone);
    let part = 'TRUE'; // a district package: anything delivered inside the district
    if (a.area_level === 'taluk') {
      params[`vTaluk${n}`] = low(a.area_taluk);
      params[`vTalukPins${n}`] = [...a.talukPins, ...params.vPins];
      part = `${is('district')} OR (${is('taluk')} AND ${same('taluk', `vTaluk${n}`)}) OR (${is('pincode')} AND ${listPins} && @vTalukPins${n}::text[])`;
    } else if (a.area_level === 'pincode') {
      params[`vPackagePins${n}`] = pins(a.area_pincodes);
      params[`vTaluks${n}`] = a.taluks;
      params[`vNearbyPins${n}`] = a.nearbyPins;
      part = `${is('district')} OR (${is('taluk')} AND ${anyOf('taluk', `vTaluks${n}`)}) OR (${is('pincode')} AND ${listPins} && @vPackagePins${n}::text[])${nearby ? ` OR (${is('pincode')} AND ${listPins} && @vNearbyPins${n}::text[])` : ''}`;
    }
    ors.push(`(${inState} AND (${is('state')} OR (${is('zone')} AND ${anyOf('zone', `vZones${n}`)})
      OR (${same('district', `vDistrict${n}`)} AND (${part}))))`);
  });
  return ors.length ? `(${ors.join(' OR ')})` : 'FALSE';
}

module.exports = { taluksOfPlace, taluksOfPincodes, readDeliveryArea, readDeliveryAreas, deliveryAreaOut, deliveryAreasOut, extraAreas, allAreaRows, toRow, areaText, bulkViewer, viewerAreaText, deliversTo };
