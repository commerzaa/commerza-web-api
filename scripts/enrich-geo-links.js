'use strict';
require('dotenv').config();
const db = require('../src/db');
const { DB, ensureGeoSchema } = require('../src/lib/geoHierarchy');

const DIST_ALIASES = {
  kasargod: 'kasaragod',
  trivandrum: 'thiruvananthapuram',
  quilon: 'kollam',
  alleppey: 'alappuzha',
  trichur: 'thrissur',
  palghat: 'palakkad',
  cannanore: 'kannur',
  calicut: 'kozhikode',
  malapuram: 'malappuram',
};

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b(municipal corporation|municipality|grama panchayat|corporation|panchayat|town|east|west|north|south)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

function cleanOfficeName(s) {
  return String(s || '')
    .replace(/\s*\(?(B\.?O\.?|S\.?O\.?|H\.?O\.?|G\.?P\.?O\.?|MDG)\)?\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function main() {
  await ensureGeoSchema();

  const districts = await db.query(DB, `SELECT id, name FROM dbo.geo_districts`);
  const distByName = new Map(districts.map((d) => [d.name.toLowerCase(), Number(d.id)]));

  const taluks = await db.query(DB, `SELECT id, district_id, name FROM dbo.geo_taluks`);
  const talukMap = new Map();
  for (const t of taluks) {
    talukMap.set(`${t.district_id}|${norm(t.name)}`, Number(t.id));
  }

  const lbs = await db.query(DB, `SELECT id, district_id, taluk_id, name FROM dbo.geo_local_bodies`);
  const lbMap = new Map();
  for (const lb of lbs) {
    lbMap.set(`${lb.district_id}|${norm(lb.name)}`, Number(lb.id));
  }

  console.log('Downloading India PIN code CSV for Kerala taluk/office linkage...');
  const pinRes = await fetch(
    'https://raw.githubusercontent.com/saravanakumargn/All-India-Pincode-Directory/master/all-india-pincode-html-csv.csv',
    { signal: AbortSignal.timeout(90000) }
  );
  const lines = (await pinRes.text()).split(/\r?\n/).filter(Boolean);
  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idxOffice = header.indexOf('officename');
  const idxPin = header.indexOf('pincode');
  const idxDist = header.indexOf('districtname');
  const idxState = header.indexOf('statename');
  const idxTaluk = header.indexOf('taluk');

  const lbToTaluk = new Map(); // lbId -> talukId
  const lbToPin = new Map(); // lbId -> pincode
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (String(cols[idxState] || '').toUpperCase() !== 'KERALA') continue;
    const rawDist = String(cols[idxDist] || '').trim().toLowerCase();
    const distId = distByName.get(DIST_ALIASES[rawDist] || rawDist);
    if (!distId) continue;

    const cleanOffice = cleanOfficeName(cols[idxOffice]);
    const pin = String(cols[idxPin] || '').replace(/\D/g, '').slice(0, 6);
    const tNorm = norm(cols[idxTaluk]);
    const oNorm = norm(cleanOffice);

    const talukId = talukMap.get(`${distId}|${tNorm}`) || null;
    const lbId = lbMap.get(`${distId}|${oNorm}`) || null;
    if (lbId && talukId && !lbToTaluk.has(lbId)) lbToTaluk.set(lbId, talukId);
    if (lbId && pin.length === 6 && !lbToPin.has(lbId)) lbToPin.set(lbId, pin);
  }

  let updatedLbTaluk = 0;
  for (const [lbId, talukId] of lbToTaluk.entries()) {
    const res = await db.exec(
      DB,
      `UPDATE dbo.geo_local_bodies SET taluk_id = @tid WHERE id = @id AND taluk_id IS NULL`,
      { id: lbId, tid: talukId }
    );
    updatedLbTaluk += res;
  }

  // Link towns -> local_body_id by normalized name in same district
  const towns = await db.query(DB, `SELECT id, district_id, local_body_id, name, pincode FROM dbo.geo_towns`);
  const townByDistNorm = new Map();
  let updatedTowns = 0;
  for (const tw of towns) {
    const key = `${tw.district_id}|${norm(tw.name)}`;
    if (!townByDistNorm.has(key)) townByDistNorm.set(key, tw);
    if (!tw.local_body_id) {
      const lbId = lbMap.get(key);
      if (lbId) {
        await db.exec(DB, `UPDATE dbo.geo_towns SET local_body_id = @lbid WHERE id = @id`, {
          id: tw.id,
          lbid: lbId,
        });
        updatedTowns++;
      }
    }
  }

  // Link wards -> town_id & pincode where ward name matches town in same district, or fallback to local body's pincode
  const wards = await db.query(
    DB,
    `SELECT w.id, w.local_body_id, w.name, w.pincode, w.town_id, lb.district_id
     FROM dbo.geo_wards w
     JOIN dbo.geo_local_bodies lb ON lb.id = w.local_body_id`
  );
  const wardUpdates = [];
  for (const w of wards) {
    if (w.town_id && w.pincode) continue;
    const tw = townByDistNorm.get(`${w.district_id}|${norm(w.name)}`);
    const newTownId = w.town_id || (tw ? Number(tw.id) : null);
    const newPin = w.pincode || (tw ? tw.pincode : '') || lbToPin.get(Number(w.local_body_id)) || '';
    if (newTownId || newPin) {
      wardUpdates.push([Number(w.id), newTownId, newPin]);
    }
  }

  for (let i = 0; i < wardUpdates.length; i += 500) {
    const chunk = wardUpdates.slice(i, i + 500);
    const ids = chunk.map((c) => c[0]);
    const townIds = chunk.map((c) => c[1]);
    const pins = chunk.map((c) => c[2]);
    await db.getPool(DB).query(
      `UPDATE dbo.geo_wards AS w
       SET town_id = COALESCE(w.town_id, v.town_id),
           pincode = CASE WHEN w.pincode = '' THEN v.pincode ELSE w.pincode END
       FROM (
         SELECT UNNEST($1::bigint[]) AS id,
                UNNEST($2::bigint[]) AS town_id,
                UNNEST($3::text[]) AS pincode
       ) AS v
       WHERE w.id = v.id`,
      [ids, townIds, pins]
    );
  }

  console.log(
    JSON.stringify({
      updatedLbTaluk,
      updatedTowns,
      updatedWards: wardUpdates.length,
    })
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
