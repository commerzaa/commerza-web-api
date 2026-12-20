'use strict';
/**
 * Districts, taluks and zones of India from public APIs (no key needed):
 *   - districts and taluks (sub-districts): Local Government Directory, Ministry of Panchayati Raj (lgdirectory.gov.in)
 *   - zones: the India Post region of each district (api.postalpincode.in), e.g. Kerala = Calicut, Kochi, Trivandrum.
 *     There is no government list of "zones"; zones recorded on franchises are added to these.
 * Answers are kept in dbo.commerza_location_cache for 30 days. When an API is down the saved answer is used, however old;
 * with none saved, the local district / city tables are used if they exist.
 */
const db = require('../db');

const DB = 'shopping';
const LGD = 'https://lgdirectory.gov.in/webservices/lgdws';
const POSTAL = 'https://api.postalpincode.in/postoffice/';
const TTL_MS = 30 * 24 * 3600 * 1000;
const RETRY_MS = 60 * 1000; // after a failure, or an answer with gaps, wait this long before asking again
/** Ids of districts from the local table start here, so they cannot be mistaken for LGD district codes. */
const LOCAL_ID = 1000000;

const low = (v) => String(v || '').trim().toLowerCase();
/** Compares names written differently: "Andaman & Nicobar Islands" = "The Andaman And Nicobar Islands". */
const norm = (v) => low(v).replace(/&/g, 'and').replace(/[^a-z]/g, '').replace(/^the/, '');
const tidy = (v) => {
  const s = String(v || '').replace(/\s+/g, ' ').trim();
  return s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s(-])[a-z]/g, (m) => m.toUpperCase()) : s;
};

/** Number of letters to change between two names; stops counting past 2. */
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}
/** Same place: equal, or a small spelling difference (Kasargod / Kasaragod, Davangere / Davanagere). */
function sameName(a, b) {
  const [x, y] = [norm(a), norm(b)];
  return Boolean(x) && (x === y || (x.length >= 7 && y.length >= 7 && x[0] === y[0] && distance(x, y) <= 2));
}

// ----------------------------------------------------------------------------- saved answers

let ready = null;
function ensureCache() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_location_cache (
        cache_key VARCHAR(120) PRIMARY KEY,
        data JSONB NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const memory = new Map(); // key -> { data, until }
const running = new Map(); // key -> promise, so the same list is fetched once at a time

/** load() returns { data, complete }; an incomplete answer is used but not saved. */
async function cached(key, load) {
  const hit = memory.get(key);
  if (hit && hit.until > Date.now()) {
    if (hit.error) throw hit.error;
    return hit.data;
  }
  if (running.has(key)) return running.get(key);
  const work = (async () => {
    await ensureCache();
    const row = await db.queryOne(DB, 'SELECT data, fetched_at FROM dbo.commerza_location_cache WHERE cache_key = @key', { key });
    const keep = (data, ms) => { memory.set(key, { data, until: Date.now() + ms }); return data; };
    const age = row ? Date.now() - new Date(row.fetched_at).getTime() : Infinity;
    if (age < TTL_MS) return keep(row.data, TTL_MS - age);
    try {
      const { data, complete = true } = await load();
      if (!complete) return keep(row ? row.data : data, RETRY_MS);
      await db.exec(
        DB,
        `INSERT INTO dbo.commerza_location_cache (cache_key, data) VALUES (@key, @data::jsonb)
         ON CONFLICT (cache_key) DO UPDATE SET data = EXCLUDED.data, fetched_at = NOW()`,
        { key, data: JSON.stringify(data) }
      );
      return keep(data, TTL_MS);
    } catch (error) {
      if (row) return keep(row.data, RETRY_MS);
      memory.set(key, { error, until: Date.now() + RETRY_MS });
      throw error;
    }
  })().finally(() => running.delete(key));
  running.set(key, work);
  return work;
}

// ----------------------------------------------------------------------------- Local Government Directory

async function lgd(path, params = {}) {
  const resp = await fetch(`${LGD}/${path}`, {
    method: 'POST', // the service refuses GET
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(10000),
  });
  if (!resp.ok) throw new Error(`LGD ${path}: HTTP ${resp.status}`);
  const list = await resp.json();
  if (!Array.isArray(list) || !list.length) throw new Error(`LGD ${path}: empty answer`);
  return list;
}
const byName = (a, b) => a.name.localeCompare(b.name);

async function lgdStateCode(state) {
  const states = await cached('lgd:states', async () => ({
    data: (await lgd('stateList')).map((s) => ({ id: Number(s.stateCode), name: tidy(s.stateNameEnglish) })).sort(byName),
  }));
  return states.find((s) => norm(s.name) === norm(state))?.id || 0;
}

/** [{ id: LGD district code, name }] of a state name; [] for a state LGD does not know. */
async function lgdDistricts(state) {
  const code = await lgdStateCode(state);
  if (!code) return [];
  return cached(`lgd:districts:${code}`, async () => ({
    data: (await lgd('districtList', { stateCode: code })).map((d) => ({ id: Number(d.districtCode), name: tidy(d.districtNameEnglish) })).sort(byName),
  }));
}

async function lgdTaluks(districtCode) {
  return cached(`lgd:taluks:${districtCode}`, async () => ({
    data: [...new Set((await lgd('subdistrictList', { districtCode })).map((t) => tidy(t.subdistrictNameEnglish)).filter(Boolean))].sort(),
  }));
}

/** Districts of a state: LGD, else the local table. Returns [{ id, name }]. */
async function districtsOf(state, sid) {
  const list = await lgdDistricts(state).catch((e) => { console.warn('[locations] districts:', e.message); return []; });
  if (list.length) return list;
  const rows = await db.query(
    'affiliate',
    'SELECT did, districtname FROM district WHERE sid = @sid AND COALESCE(active, true) = true ORDER BY districtname',
    { sid }
  ).catch(() => []);
  return rows.map((r) => ({ id: LOCAL_ID + Number(r.did), name: r.districtname }));
}

/** Taluk names of a district id from districtsOf(). */
async function taluksOf(districtId) {
  if (districtId < LOCAL_ID) {
    return lgdTaluks(districtId).catch((e) => { console.warn('[locations] taluks:', e.message); return []; });
  }
  const rows = await db.query(
    'affiliate',
    'SELECT DISTINCT cityname FROM city WHERE did = @did AND COALESCE(active, true) = true ORDER BY cityname',
    { did: districtId - LOCAL_ID }
  ).catch(() => []);
  return rows.map((r) => r.cityname);
}

/** A district name from another source (e.g. India Post) as LGD spells it; unchanged when there is no match. */
async function districtName(state, name) {
  const list = await lgdDistricts(state).catch(() => []);
  return (list.find((d) => norm(d.name) === norm(name)) || list.find((d) => sameName(d.name, name)))?.name || name;
}

// ----------------------------------------------------------------------------- zones

/** Post offices of a state whose name contains `name`; [] when there are none. Throws when the API cannot be reached. */
async function postOffices(state, name) {
  const resp = await fetch(POSTAL + encodeURIComponent(name), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`postal API: HTTP ${resp.status}`);
  const [answer] = await resp.json();
  return (answer?.PostOffice || []).filter((p) => norm(p.State) === norm(state) && p.Region && low(p.Region) !== 'na');
}
/** The region most of the offices are in: "Trivandrum  HQ" -> "Trivandrum". */
function mainRegion(offices) {
  const count = new Map();
  for (const o of offices) {
    const region = String(o.Region).replace(/\s+/g, ' ').replace(/ HQ$/i, '').trim();
    count.set(region, (count.get(region) || 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}
/** India Post region of a district. Renamed districts (Ballari = Bellary) are found through the offices of their taluks. */
async function regionOf(state, district) {
  const direct = mainRegion((await postOffices(state, district.name)).filter((p) => sameName(p.District, district.name)));
  if (direct) return direct;
  const taluks = (await lgdTaluks(district.id)).slice(0, 5);
  const found = [];
  for (const taluk of taluks) found.push(...await postOffices(state, taluk));
  return mainRegion(found);
}

/** [{ district, zone }] of a state. The first call for a state asks for every district (a few at a time). */
async function postalZones(state) {
  const districts = await lgdDistricts(state);
  if (!districts.length) return [];
  return cached(`postal:zones:${norm(state)}`, async () => {
    const data = [];
    let failed = 0;
    const queue = [...districts];
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let d = queue.shift(); d; d = queue.shift()) {
        try {
          const zone = await regionOf(state, d);
          if (zone) data.push({ district: d.name, zone });
        } catch { failed += 1; }
      }
    }));
    if (!data.length) throw new Error('postal API: no regions');
    return { data, complete: failed === 0 };
  });
}

/** Zones of a state with their districts: [{ name, districts }], India Post regions and the zones on franchises. */
async function zonesOf(state) {
  const [postal, franchise] = await Promise.all([
    postalZones(state).catch((e) => { console.warn('[locations] zones:', e.message); return []; }),
    db.query(
      DB,
      `SELECT DISTINCT trim(zone_name) AS zone, trim(district_name) AS district FROM dbo.commerza_franchises
       WHERE lower(trim(state_name)) = @state AND trim(zone_name) <> ''`,
      { state: low(state) }
    ),
  ]);
  const zones = new Map();
  for (const { zone, district } of [...postal, ...franchise]) {
    if (!zones.has(low(zone))) zones.set(low(zone), { name: zone, districts: new Set() });
    if (district) zones.get(low(zone)).districts.add(district);
  }
  return [...zones.values()].map((z) => ({ name: z.name, districts: [...z.districts].sort() })).sort(byName);
}

module.exports = { districtsOf, taluksOf, zonesOf, districtName, sameName };
