'use strict';
const express = require('express');
const db = require('../db');
const asyncHandler = require('../middleware/asyncHandler');
const { auth, requireType } = require('../middleware/auth');
const { DB, ensureGeoSchema, getGeoSummary } = require('../lib/geoHierarchy');
const { lookupPincode } = require('../lib/deliveryPricing');

const router = express.Router();
const adminGuard = [auth, requireType('admin')];
const intOrNull = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const str = (v) => String(v ?? '').trim();

const TABLE_BY_LEVEL = {
  countries: 'dbo.geo_countries',
  states: 'dbo.geo_states',
  zones: 'dbo.geo_zones',
  districts: 'dbo.geo_districts',
  taluks: 'dbo.geo_taluks',
  'local-bodies': 'dbo.geo_local_bodies',
  towns: 'dbo.geo_towns',
  wards: 'dbo.geo_wards',
  localities: 'dbo.geo_localities',
};

// Summary counts across all 9 normalized geo_* tables
router.get('/api/admin/geo/summary', ...adminGuard, asyncHandler(async (_req, res) => {
  const summary = await getGeoSummary();
  res.json({ status: 'true', summary });
}));

// List rows for any level with parent filters & search
router.get('/api/admin/geo/:level', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const level = String(req.params.level || '').toLowerCase();
  if (!TABLE_BY_LEVEL[level]) return res.status(404).json({ status: 'false', message: 'Unknown geo level' });

  const q = str(req.query.q);
  const like = q ? `%${q}%` : null;
  const countryId = intOrNull(req.query.countryId);
  const stateId = intOrNull(req.query.stateId);
  const zoneId = intOrNull(req.query.zoneId);
  const districtId = intOrNull(req.query.districtId);
  const talukId = intOrNull(req.query.talukId);
  const localBodyId = intOrNull(req.query.localBodyId);
  const townId = intOrNull(req.query.townId);
  const wardId = intOrNull(req.query.wardId);
  const pincode = str(req.query.pincode);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));

  let rows = [];
  if (level === 'countries') {
    rows = await db.query(DB, `SELECT * FROM dbo.geo_countries WHERE (@like::text IS NULL OR name ILIKE @like OR code ILIKE @like) ORDER BY name ASC LIMIT @limit`, { like, limit });
  } else if (level === 'states') {
    rows = await db.query(DB, `SELECT s.*, c.name AS country_name FROM dbo.geo_states s JOIN dbo.geo_countries c ON c.id = s.country_id WHERE (@cid::bigint IS NULL OR s.country_id = @cid) AND (@like::text IS NULL OR s.name ILIKE @like OR s.code ILIKE @like) ORDER BY c.name, s.name LIMIT @limit`, { cid: countryId, like, limit });
  } else if (level === 'zones') {
    rows = await db.query(DB, `SELECT z.*, s.name AS state_name, c.id AS country_id, c.name AS country_name FROM dbo.geo_zones z JOIN dbo.geo_states s ON s.id = z.state_id JOIN dbo.geo_countries c ON c.id = s.country_id WHERE (@sid::bigint IS NULL OR z.state_id = @sid) AND (@like::text IS NULL OR z.name ILIKE @like) ORDER BY s.name, z.name LIMIT @limit`, { sid: stateId, like, limit });
  } else if (level === 'districts') {
    rows = await db.query(DB, `SELECT d.*, z.name AS zone_name, s.name AS state_name FROM dbo.geo_districts d JOIN dbo.geo_states s ON s.id = d.state_id LEFT JOIN dbo.geo_zones z ON z.id = d.zone_id WHERE (@sid::bigint IS NULL OR d.state_id = @sid) AND (@zid::bigint IS NULL OR d.zone_id = @zid) AND (@like::text IS NULL OR d.name ILIKE @like) ORDER BY d.name LIMIT @limit`, { sid: stateId, zid: zoneId, like, limit });
  } else if (level === 'taluks') {
    rows = await db.query(DB, `SELECT t.*, d.name AS district_name, d.state_id FROM dbo.geo_taluks t JOIN dbo.geo_districts d ON d.id = t.district_id WHERE (@did::bigint IS NULL OR t.district_id = @did) AND (@like::text IS NULL OR t.name ILIKE @like) ORDER BY d.name, t.name LIMIT @limit`, { did: districtId, like, limit });
  } else if (level === 'local-bodies') {
    rows = await db.query(DB, `SELECT lb.*, d.name AS district_name, tk.name AS taluk_name FROM dbo.geo_local_bodies lb JOIN dbo.geo_districts d ON d.id = lb.district_id LEFT JOIN dbo.geo_taluks tk ON tk.id = lb.taluk_id WHERE (@did::bigint IS NULL OR lb.district_id = @did) AND (@tid::bigint IS NULL OR lb.taluk_id = @tid) AND (@like::text IS NULL OR lb.name ILIKE @like OR lb.local_body_type ILIKE @like) ORDER BY d.name, lb.local_body_type, lb.name LIMIT @limit`, { did: districtId, tid: talukId, like, limit });
  } else if (level === 'towns') {
    rows = await db.query(DB, `SELECT tw.*, d.name AS district_name, lb.name AS local_body_name, lb.local_body_type FROM dbo.geo_towns tw JOIN dbo.geo_districts d ON d.id = tw.district_id LEFT JOIN dbo.geo_local_bodies lb ON lb.id = tw.local_body_id WHERE (@did::bigint IS NULL OR tw.district_id = @did) AND (@lbid::bigint IS NULL OR tw.local_body_id = @lbid) AND (@pin = '' OR tw.pincode = @pin) AND (@like::text IS NULL OR tw.name ILIKE @like OR tw.pincode ILIKE @like) ORDER BY tw.name LIMIT @limit`, { did: districtId, lbid: localBodyId, pin: pincode, like, limit });
  } else if (level === 'wards') {
    rows = await db.query(DB, `SELECT w.*, lb.name AS local_body_name, lb.local_body_type, lb.district_id, d.name AS district_name, tw.name AS town_name FROM dbo.geo_wards w JOIN dbo.geo_local_bodies lb ON lb.id = w.local_body_id JOIN dbo.geo_districts d ON d.id = lb.district_id LEFT JOIN dbo.geo_towns tw ON tw.id = w.town_id WHERE (@did::bigint IS NULL OR lb.district_id = @did) AND (@lbid::bigint IS NULL OR w.local_body_id = @lbid) AND (@twid::bigint IS NULL OR w.town_id = @twid) AND (@pin = '' OR w.pincode = @pin) AND (@like::text IS NULL OR w.name ILIKE @like OR w.ward_no ILIKE @like OR w.pincode ILIKE @like) ORDER BY lb.name, NULLIF(regexp_replace(w.ward_no, '\D', '', 'g'), '')::int NULLS LAST, w.name LIMIT @limit`, { did: districtId, lbid: localBodyId, twid: townId, pin: pincode, like, limit });
  } else if (level === 'localities') {
    rows = await db.query(DB, `SELECT l.*, w.name AS ward_name, w.ward_no, tw.name AS town_name FROM dbo.geo_localities l LEFT JOIN dbo.geo_wards w ON w.id = l.ward_id LEFT JOIN dbo.geo_towns tw ON tw.id = l.town_id WHERE (@wid::bigint IS NULL OR l.ward_id = @wid) AND (@twid::bigint IS NULL OR l.town_id = @twid) AND (@pin = '' OR l.pincode = @pin) AND (@like::text IS NULL OR l.name ILIKE @like OR l.pincode ILIKE @like) ORDER BY l.name LIMIT @limit`, { wid: wardId, twid: townId, pin: pincode, like, limit });
  }

  res.json({ status: 'true', rows });
}));

// Create row in any level
router.post('/api/admin/geo/:level', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const level = String(req.params.level || '').toLowerCase();
  const b = req.body || {};
  const name = str(b.name);
  if (!name) return res.status(400).json({ status: 'false', message: 'Name is required' });

  let row = null;
  if (level === 'countries') {
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_countries (name, code) VALUES (@name, @code) ON CONFLICT (name) DO UPDATE SET code = COALESCE(NULLIF(@code, ''), dbo.geo_countries.code) RETURNING *`, { name, code: str(b.code).toUpperCase() });
  } else if (level === 'states') {
    const countryId = intOrNull(b.countryId);
    if (!countryId) return res.status(400).json({ status: 'false', message: 'countryId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_states (country_id, name, code) VALUES (@cid, @name, @code) ON CONFLICT (country_id, name) DO UPDATE SET code = COALESCE(NULLIF(@code, ''), dbo.geo_states.code) RETURNING *`, { cid: countryId, name, code: str(b.code).toUpperCase() });
  } else if (level === 'zones') {
    const stateId = intOrNull(b.stateId);
    if (!stateId) return res.status(400).json({ status: 'false', message: 'stateId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_zones (state_id, name) VALUES (@sid, @name) ON CONFLICT (state_id, name) DO UPDATE SET is_active = TRUE RETURNING *`, { sid: stateId, name });
  } else if (level === 'districts') {
    const stateId = intOrNull(b.stateId);
    if (!stateId) return res.status(400).json({ status: 'false', message: 'stateId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_districts (state_id, zone_id, name, lgd_code) VALUES (@sid, @zid, @name, @lgd) ON CONFLICT (state_id, name) DO UPDATE SET zone_id = COALESCE(@zid, dbo.geo_districts.zone_id) RETURNING *`, { sid: stateId, zid: intOrNull(b.zoneId), name, lgd: intOrNull(b.lgdCode) });
  } else if (level === 'taluks') {
    const districtId = intOrNull(b.districtId);
    if (!districtId) return res.status(400).json({ status: 'false', message: 'districtId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_taluks (district_id, name) VALUES (@did, @name) ON CONFLICT (district_id, name) DO UPDATE SET is_active = TRUE RETURNING *`, { did: districtId, name });
  } else if (level === 'local-bodies') {
    const districtId = intOrNull(b.districtId);
    if (!districtId) return res.status(400).json({ status: 'false', message: 'districtId is required' });
    const lbType = str(b.localBodyType) || 'Grama Panchayat';
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_local_bodies (district_id, taluk_id, local_body_type, name) VALUES (@did, @tid, @type, @name) ON CONFLICT (district_id, local_body_type, name) DO UPDATE SET taluk_id = COALESCE(@tid, dbo.geo_local_bodies.taluk_id) RETURNING *`, { did: districtId, tid: intOrNull(b.talukId), type: lbType, name });
  } else if (level === 'towns') {
    const districtId = intOrNull(b.districtId);
    if (!districtId) return res.status(400).json({ status: 'false', message: 'districtId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_towns (district_id, local_body_id, name, pincode) VALUES (@did, @lbid, @name, @pin) ON CONFLICT (district_id, name, pincode) DO UPDATE SET local_body_id = COALESCE(@lbid, dbo.geo_towns.local_body_id) RETURNING *`, { did: districtId, lbid: intOrNull(b.localBodyId), name, pin: str(b.pincode) });
  } else if (level === 'wards') {
    const localBodyId = intOrNull(b.localBodyId);
    if (!localBodyId) return res.status(400).json({ status: 'false', message: 'localBodyId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_wards (local_body_id, town_id, ward_no, name, pincode) VALUES (@lbid, @twid, @wno, @name, @pin) ON CONFLICT (local_body_id, ward_no, name) DO UPDATE SET town_id = COALESCE(@twid, dbo.geo_wards.town_id), pincode = COALESCE(NULLIF(@pin, ''), dbo.geo_wards.pincode) RETURNING *`, { lbid: localBodyId, twid: intOrNull(b.townId), wno: str(b.wardNo), name, pin: str(b.pincode) });
  } else if (level === 'localities') {
    const wardId = intOrNull(b.wardId);
    const townId = intOrNull(b.townId);
    if (!wardId && !townId) return res.status(400).json({ status: 'false', message: 'wardId or townId is required' });
    row = await db.queryOne(DB, `INSERT INTO dbo.geo_localities (ward_id, town_id, name, pincode) VALUES (@wid, @twid, @name, @pin) RETURNING *`, { wid: wardId, twid: townId, name, pin: str(b.pincode) });
  } else {
    return res.status(404).json({ status: 'false', message: 'Unknown geo level' });
  }

  res.json({ status: 'true', row });
}));

// Edit row on any level
router.patch('/api/admin/geo/:level/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const level = String(req.params.level || '').toLowerCase();
  const id = intOrNull(req.params.id);
  if (!TABLE_BY_LEVEL[level] || !id) return res.status(400).json({ status: 'false', message: 'Invalid level or id' });
  const b = req.body || {};
  const name = str(b.name);
  if (!name) return res.status(400).json({ status: 'false', message: 'Name is required' });

  let row = null;
  if (level === 'countries') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_countries SET name = @name, code = @code WHERE id = @id RETURNING *`, { id, name, code: str(b.code).toUpperCase() });
  } else if (level === 'states') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_states SET name = @name, code = @code WHERE id = @id RETURNING *`, { id, name, code: str(b.code).toUpperCase() });
  } else if (level === 'zones') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_zones SET name = @name WHERE id = @id RETURNING *`, { id, name });
  } else if (level === 'districts') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_districts SET name = @name, zone_id = COALESCE(@zid, zone_id) WHERE id = @id RETURNING *`, { id, name, zid: intOrNull(b.zoneId) });
  } else if (level === 'taluks') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_taluks SET name = @name WHERE id = @id RETURNING *`, { id, name });
  } else if (level === 'local-bodies') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_local_bodies SET name = @name, local_body_type = COALESCE(NULLIF(@type, ''), local_body_type), taluk_id = COALESCE(@tid, taluk_id) WHERE id = @id RETURNING *`, { id, name, type: str(b.localBodyType), tid: intOrNull(b.talukId) });
  } else if (level === 'towns') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_towns SET name = @name, pincode = @pin, local_body_id = COALESCE(@lbid, local_body_id) WHERE id = @id RETURNING *`, { id, name, pin: str(b.pincode), lbid: intOrNull(b.localBodyId) });
  } else if (level === 'wards') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_wards SET name = @name, ward_no = @wno, pincode = @pin, town_id = COALESCE(@twid, town_id) WHERE id = @id RETURNING *`, { id, name, wno: str(b.wardNo), pin: str(b.pincode), twid: intOrNull(b.townId) });
  } else if (level === 'localities') {
    row = await db.queryOne(DB, `UPDATE dbo.geo_localities SET name = @name, pincode = @pin WHERE id = @id RETURNING *`, { id, name, pin: str(b.pincode) });
  }
  if (!row) return res.status(404).json({ status: 'false', message: 'Not found' });
  res.json({ status: 'true', row });
}));

// Toggle active status on any level
router.patch('/api/admin/geo/:level/:id/toggle', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const table = TABLE_BY_LEVEL[String(req.params.level || '').toLowerCase()];
  const id = intOrNull(req.params.id);
  if (!table || !id) return res.status(400).json({ status: 'false', message: 'Invalid level or id' });
  const row = await db.queryOne(DB, `UPDATE ${table} SET is_active = NOT is_active WHERE id = @id RETURNING *`, { id });
  if (!row) return res.status(404).json({ status: 'false', message: 'Not found' });
  res.json({ status: 'true', row });
}));

// Delete row on any level
router.delete('/api/admin/geo/:level/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const table = TABLE_BY_LEVEL[String(req.params.level || '').toLowerCase()];
  const id = intOrNull(req.params.id);
  if (!table || !id) return res.status(400).json({ status: 'false', message: 'Invalid level or id' });
  await db.exec(DB, `DELETE FROM ${table} WHERE id = @id`, { id });
  res.json({ status: 'true', message: 'Deleted' });
}));

// Public cascading lookup for Member Portal / Storefront / Admin Explorer
router.get('/api/locations/geo/cascade', asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const countryId = intOrNull(req.query.countryId);
  const stateId = intOrNull(req.query.stateId);
  const zoneId = intOrNull(req.query.zoneId);
  const districtId = intOrNull(req.query.districtId);
  const talukId = intOrNull(req.query.talukId);
  const localBodyId = intOrNull(req.query.localBodyId);
  const townId = intOrNull(req.query.townId);
  const wardId = intOrNull(req.query.wardId);

  const [countries, states, zones, districts, taluks, localBodies, towns, wards, localities] = await Promise.all([
    db.query(DB, 'SELECT id, name, code FROM dbo.geo_countries WHERE is_active = TRUE ORDER BY name'),
    countryId ? db.query(DB, 'SELECT id, name, code FROM dbo.geo_states WHERE country_id = @id AND is_active = TRUE ORDER BY name', { id: countryId }) : [],
    stateId ? db.query(DB, 'SELECT id, name FROM dbo.geo_zones WHERE state_id = @id AND is_active = TRUE ORDER BY name', { id: stateId }) : [],
    stateId ? db.query(DB, 'SELECT id, zone_id, name FROM dbo.geo_districts WHERE state_id = @sid AND (@zid::bigint IS NULL OR zone_id = @zid) AND is_active = TRUE ORDER BY name', { sid: stateId, zid: zoneId }) : [],
    districtId ? db.query(DB, 'SELECT id, name FROM dbo.geo_taluks WHERE district_id = @id AND is_active = TRUE ORDER BY name', { id: districtId }) : [],
    districtId ? db.query(DB, 'SELECT id, taluk_id, local_body_type, name FROM dbo.geo_local_bodies WHERE district_id = @did AND (@tid::bigint IS NULL OR taluk_id = @tid OR taluk_id IS NULL) AND is_active = TRUE ORDER BY local_body_type, name', { did: districtId, tid: talukId }) : [],
    districtId ? db.query(DB, 'SELECT id, local_body_id, name, pincode FROM dbo.geo_towns WHERE district_id = @did AND (@lbid::bigint IS NULL OR local_body_id = @lbid) AND is_active = TRUE ORDER BY name', { did: districtId, lbid: localBodyId }) : [],
    localBodyId ? db.query(DB, 'SELECT id, town_id, ward_no, name, pincode FROM dbo.geo_wards WHERE local_body_id = @id AND is_active = TRUE ORDER BY NULLIF(regexp_replace(ward_no, \'\\D\', \'\', \'g\'), \'\')::int NULLS LAST, name', { id: localBodyId }) : [],
    (wardId || townId) ? db.query(DB, 'SELECT id, name, pincode FROM dbo.geo_localities WHERE (@wid::bigint IS NULL OR ward_id = @wid) AND (@twid::bigint IS NULL OR town_id = @twid) AND is_active = TRUE ORDER BY name', { wid: wardId, twid: townId }) : [],
  ]);

  res.json({ status: 'true', countries, states, zones, districts, taluks, localBodies, towns, wards, localities });
}));

// Pincode lookup combining geo_* DB tables + India Post fallback
router.get('/api/locations/geo/pincode/:pincode', asyncHandler(async (req, res) => {
  await ensureGeoSchema();
  const pincode = str(req.params.pincode);
  if (!/^\d{6}$/.test(pincode)) return res.status(400).json({ status: 'false', message: 'Enter a valid 6-digit pincode' });
  const [towns, wards, localities, postal] = await Promise.all([
    db.query(DB, `SELECT tw.*, d.name AS district_name, z.name AS zone_name, s.name AS state_name, c.name AS country_name, lb.name AS local_body_name, lb.local_body_type FROM dbo.geo_towns tw JOIN dbo.geo_districts d ON d.id = tw.district_id LEFT JOIN dbo.geo_zones z ON z.id = d.zone_id JOIN dbo.geo_states s ON s.id = d.state_id JOIN dbo.geo_countries c ON c.id = s.country_id LEFT JOIN dbo.geo_local_bodies lb ON lb.id = tw.local_body_id WHERE tw.pincode = @pin`, { pin: pincode }),
    db.query(DB, `SELECT w.*, lb.name AS local_body_name, lb.local_body_type, d.name AS district_name FROM dbo.geo_wards w JOIN dbo.geo_local_bodies lb ON lb.id = w.local_body_id JOIN dbo.geo_districts d ON d.id = lb.district_id WHERE w.pincode = @pin`, { pin: pincode }),
    db.query(DB, `SELECT * FROM dbo.geo_localities WHERE pincode = @pin`, { pin: pincode }),
    lookupPincode(pincode).catch(() => null),
  ]);
  res.json({ status: 'true', pincode, towns, wards, localities, postal });
}));

module.exports = router;
