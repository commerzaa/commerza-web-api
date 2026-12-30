'use strict';
require('dotenv').config();
const db = require('../src/db');
const { DB, ensureGeoSchema, getGeoSummary } = require('../src/lib/geoHierarchy');
const keralaLocalBodies = require('../src/data/kerala_localbodies.json');

const KERALA_ZONES = {
  'North Kerala': ['Kasaragod', 'Kannur', 'Wayanad', 'Kozhikode', 'Malappuram'],
  'Central Kerala': ['Palakkad', 'Thrissur', 'Ernakulam', 'Idukki'],
  'South Kerala': ['Kottayam', 'Alappuzha', 'Pathanamthitta', 'Kollam', 'Thiruvananthapuram'],
};

const LGD_BASE = 'https://lgdirectory.gov.in/webservices/lgdws';

async function fetchLgd(path, params) {
  const q = new URLSearchParams(params || {}).toString();
  const res = await fetch(`${LGD_BASE}/${path}${q ? `?${q}` : ''}`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => []);
  return Array.isArray(data) ? data : [];
}

async function seedKeralaGeo() {
  await ensureGeoSchema();

  const country = await db.queryOne(
    DB,
    `INSERT INTO dbo.geo_countries (name, code) VALUES ('India', 'IN')
     ON CONFLICT (name) DO UPDATE SET code = 'IN' RETURNING id`
  );
  const state = await db.queryOne(
    DB,
    `INSERT INTO dbo.geo_states (country_id, name, code) VALUES (@cid, 'Kerala', 'KL')
     ON CONFLICT (country_id, name) DO UPDATE SET code = 'KL' RETURNING id`,
    { cid: country.id }
  );

  // Zones & Districts
  const lgdDistricts = await fetchLgd('districtList', { stateCode: 32 }).catch(() => []);
  const lgdCodeByName = new Map(
    lgdDistricts.map((d) => [String(d.districtNameEnglish || '').trim().toLowerCase(), Number(d.districtCode)])
  );

  const districtIdByName = new Map();
  for (const [zoneName, districts] of Object.entries(KERALA_ZONES)) {
    const zone = await db.queryOne(
      DB,
      `INSERT INTO dbo.geo_zones (state_id, name) VALUES (@sid, @name)
       ON CONFLICT (state_id, name) DO UPDATE SET is_active = TRUE RETURNING id`,
      { sid: state.id, name: zoneName }
    );
    for (const distName of districts) {
      const lgdCode = lgdCodeByName.get(distName.toLowerCase()) || null;
      const d = await db.queryOne(
        DB,
        `INSERT INTO dbo.geo_districts (state_id, zone_id, name, lgd_code)
         VALUES (@sid, @zid, @name, @lgd)
         ON CONFLICT (state_id, name) DO UPDATE SET zone_id = @zid, lgd_code = COALESCE(@lgd, dbo.geo_districts.lgd_code)
         RETURNING id`,
        { sid: state.id, zid: zone.id, name: distName, lgd: lgdCode }
      );
      districtIdByName.set(distName.toLowerCase(), { id: Number(d.id), lgdCode, name: distName });
    }
  }

  // Taluks from LGD
  for (const dist of districtIdByName.values()) {
    if (!dist.lgdCode) continue;
    const subList = await fetchLgd('subdistrictList', { districtCode: dist.lgdCode }).catch(() => []);
    for (const sub of subList) {
      const tName = String(sub.subdistrictNameEnglish || '').trim();
      if (!tName) continue;
      await db.exec(
        DB,
        `INSERT INTO dbo.geo_taluks (district_id, name) VALUES (@did, @name)
         ON CONFLICT (district_id, name) DO NOTHING`,
        { did: dist.id, name: tName }
      );
    }
  }

  // Local Bodies from kerala_localbodies.json
  for (const [distName, bodies] of Object.entries(keralaLocalBodies)) {
    const dist = districtIdByName.get(distName.toLowerCase());
    if (!dist || !Array.isArray(bodies)) continue;
    for (const rawName of bodies) {
      const name = String(rawName || '').trim();
      if (!name) continue;
      const lbType = /corporation/i.test(name)
        ? 'Municipal Corporation'
        : /municipality/i.test(name)
          ? 'Municipality'
          : 'Grama Panchayat';
      await db.exec(
        DB,
        `INSERT INTO dbo.geo_local_bodies (district_id, local_body_type, name)
         VALUES (@did, @type, @name)
         ON CONFLICT (district_id, local_body_type, name) DO NOTHING`,
        { did: dist.id, type: lbType, name }
      );
    }
  }

  return getGeoSummary();
}

if (require.main === module) {
  seedKeralaGeo()
    .then((summary) => {
      console.log('Seeded Kerala geo_* tables:', JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Seed error:', err);
      process.exit(1);
    });
}

module.exports = { seedKeralaGeo };
