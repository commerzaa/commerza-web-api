'use strict';
/**
 * Pincode areas (area_level 'pincode'): the member / seller picks a state and types pincodes; no district is picked.
 * Each pincode is checked with India Post (lib/primeMeetings resolvePincode -> api.postalpincode.in): it must exist and be
 * in the chosen state. The district is then taken from the pincodes (bulk delivery matching uses it).
 */
const { resolvePincode } = require('./primeMeetings');
const { districtName, sameName } = require('./locationDirectory');

/**
 * One pincode against a state. Returns { pincode, ok, state, district, place, message }.
 * ok is true also when India Post cannot be reached and the pincode prefix fits the state (district is '' then).
 */
async function checkPincode(raw, state) {
  const pin = await resolvePincode(raw);
  const pincode = String(raw || '').replace(/\s/g, '');
  if (pin.error) return { pincode, ok: false, state: '', district: '', place: '', message: pin.error };
  const district = pin.district ? await districtName(pin.stateName, pin.district).catch(() => pin.district) : '';
  const base = { pincode, state: pin.stateName, district, place: pin.area || '' };
  if (state && !sameName(pin.stateName, state)) {
    return { ...base, ok: false, message: `Pincode ${pincode} is in ${pin.stateName}, not ${state}.` };
  }
  return { ...base, ok: true, message: '' };
}

/**
 * Checks every pincode of a pincode area (`area`: { state, district, pincodes: 'a,b' } as readPackageArea /
 * readBuyerArea return) and sets area.district from them. oneDistrict: all pincodes must be in one district (bulk
 * delivery areas). Returns an error text, or '' when fine. Other levels are left alone.
 */
async function completePincodeArea(area, { oneDistrict = false } = {}) {
  if (!area || area.level !== 'pincode') return '';
  const list = String(area.pincodes || '').split(',').map((p) => p.trim()).filter(Boolean);
  const results = [];
  const queue = [...list];
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, async () => {
    for (let p = queue.shift(); p; p = queue.shift()) results.push(await checkPincode(p, area.state));
  }));
  const wrong = results.find((r) => !r.ok);
  if (wrong) return wrong.message;
  const districts = [...new Set(results.map((r) => r.district).filter(Boolean))];
  if (oneDistrict && districts.length > 1) {
    const where = districts.map((d) => `${results.filter((r) => r.district === d).map((r) => r.pincode).join(', ')} in ${d}`).join('; ');
    return `All pincodes must be in one district (${where}).`;
  }
  if (districts.length === 1) area.district = districts[0];
  else if (districts.length > 1) area.district = null; // several districts (packages only)
  return '';
}

module.exports = { checkPincode, completePincodeArea };
