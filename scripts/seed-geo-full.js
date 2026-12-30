'use strict';
require('dotenv').config();
const db = require('../src/db');
const { DB, ensureGeoSchema, getGeoSummary } = require('../src/lib/geoHierarchy');

const INDIAN_STATES_AND_UTS = [
  ['Andhra Pradesh', 'AP'],
  ['Arunachal Pradesh', 'AR'],
  ['Assam', 'AS'],
  ['Bihar', 'BR'],
  ['Chhattisgarh', 'CG'],
  ['Goa', 'GA'],
  ['Gujarat', 'GJ'],
  ['Haryana', 'HR'],
  ['Himachal Pradesh', 'HP'],
  ['Jharkhand', 'JH'],
  ['Karnataka', 'KA'],
  ['Kerala', 'KL'],
  ['Madhya Pradesh', 'MP'],
  ['Maharashtra', 'MH'],
  ['Manipur', 'MN'],
  ['Meghalaya', 'ML'],
  ['Mizoram', 'MZ'],
  ['Nagaland', 'NL'],
  ['Odisha', 'OD'],
  ['Punjab', 'PB'],
  ['Rajasthan', 'RJ'],
  ['Sikkim', 'SK'],
  ['Tamil Nadu', 'TN'],
  ['Telangana', 'TS'],
  ['Tripura', 'TR'],
  ['Uttar Pradesh', 'UP'],
  ['Uttarakhand', 'UK'],
  ['West Bengal', 'WB'],
  ['Andaman and Nicobar Islands', 'AN'],
  ['Chandigarh', 'CH'],
  ['Dadra and Nagar Haveli and Daman and Diu', 'DN'],
  ['Delhi', 'DL'],
  ['Jammu and Kashmir', 'JK'],
  ['Ladakh', 'LA'],
  ['Lakshadweep', 'LD'],
  ['Puducherry', 'PY'],
];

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
  ernakulam: 'ernakulam',
  pathanamthitta: 'pathanamthitta',
  idukki: 'idukki',
  kottayam: 'kottayam',
  wayanad: 'wayanad',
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

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b(municipal corporation|municipality|grama panchayat|corporation|panchayat)\b/gi, '')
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

  // 1. Country & all 36 Indian States/UTs
  const india = await db.queryOne(
    DB,
    `INSERT INTO dbo.geo_countries (name, code) VALUES ('India', 'IN')
     ON CONFLICT (name) DO UPDATE SET code = 'IN' RETURNING id`
  );
  for (const [name, code] of INDIAN_STATES_AND_UTS) {
    await db.exec(
      DB,
      `INSERT INTO dbo.geo_states (country_id, name, code)
       VALUES (@cid, @name, @code)
       ON CONFLICT (country_id, name) DO UPDATE SET code = @code`,
      { cid: india.id, name, code }
    );
  }
  const kerala = await db.queryOne(
    DB,
    `SELECT id FROM dbo.geo_states WHERE country_id = @cid AND name = 'Kerala'`,
    { cid: india.id }
  );

  // Load districts & existing local bodies
  const distRows = await db.query(
    DB,
    `SELECT id, name FROM dbo.geo_districts WHERE state_id = @sid`,
    { sid: kerala.id }
  );
  const distByName = new Map();
  for (const d of distRows) {
    distByName.set(d.name.toLowerCase(), Number(d.id));
  }

  const lbRows = await db.query(
    DB,
    `SELECT id, district_id, local_body_type, name FROM dbo.geo_local_bodies`
  );
  const lbLookup = new Map();
  const lbByDistAndNorm = new Map();
  for (const lb of lbRows) {
    const key = `${lb.district_id}|${lb.local_body_type}|${normName(lb.name)}`;
    lbLookup.set(key, Number(lb.id));
    lbByDistAndNorm.set(`${lb.district_id}|${normName(lb.name)}`, Number(lb.id));
  }

  // 2. Fetch LSG2025 local_bodies.csv & wards.csv
  console.log('Downloading Kerala LSG2025 local_bodies.csv & wards.csv...');
  const [lbCsvRes, wardsCsvRes] = await Promise.all([
    fetch('https://raw.githubusercontent.com/opendatakerala/LSG2025/main/public/data/csv/local_bodies.csv', {
      signal: AbortSignal.timeout(30000),
    }),
    fetch('https://raw.githubusercontent.com/opendatakerala/LSG2025/main/public/data/csv/wards.csv', {
      signal: AbortSignal.timeout(60000),
    }),
  ]);
  const lbLines = (await lbCsvRes.text()).split(/\r?\n/).filter(Boolean);
  const wardLines = (await wardsCsvRes.text()).split(/\r?\n/).filter(Boolean);

  // Map Local Body Code -> geo_local_bodies.id (for G, M, C)
  const codeToLbId = new Map();
  for (let i = 1; i < lbLines.length; i++) {
    const [distRaw, typeRaw, code, nameRaw] = parseCsvLine(lbLines[i]);
    if (!code || !/^[GMC]/i.test(code)) continue;
    const dKey = DIST_ALIASES[String(distRaw || '').toLowerCase()] || String(distRaw || '').toLowerCase();
    const distId = distByName.get(dKey);
    if (!distId) continue;

    const lbType =
      typeRaw === 'Corporation' || typeRaw === 'Municipal Corporation'
        ? 'Municipal Corporation'
        : typeRaw === 'Municipality'
          ? 'Municipality'
          : 'Grama Panchayat';

    let lbId =
      lbLookup.get(`${distId}|${lbType}|${normName(nameRaw)}`) ||
      lbByDistAndNorm.get(`${distId}|${normName(nameRaw)}`);

    if (!lbId) {
      const inserted = await db.queryOne(
        DB,
        `INSERT INTO dbo.geo_local_bodies (district_id, local_body_type, name)
         VALUES (@did, @type, @name)
         ON CONFLICT (district_id, local_body_type, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        { did: distId, type: lbType, name: nameRaw }
      );
      lbId = Number(inserted.id);
      lbLookup.set(`${distId}|${lbType}|${normName(nameRaw)}`, lbId);
      lbByDistAndNorm.set(`${distId}|${normName(nameRaw)}`, lbId);
    }
    codeToLbId.set(code, lbId);
  }
  console.log(`Mapped ${codeToLbId.size} grass-roots local bodies.`);

  // Insert wards in batches
  const wardRows = [];
  for (let i = 1; i < wardLines.length; i++) {
    const [lbCode, wardCode, wardName] = parseCsvLine(wardLines[i]);
    const lbId = codeToLbId.get(lbCode);
    if (!lbId || !wardName) continue;
    const numMatch = String(wardCode || '').match(/(\d{3})$/);
    const wardNo = numMatch ? `Ward ${Number(numMatch[1])}` : '';
    wardRows.push([lbId, wardNo, wardName.slice(0, 140)]);
  }
  console.log(`Inserting ${wardRows.length} Kerala wards...`);
  for (let i = 0; i < wardRows.length; i += 500) {
    const chunk = wardRows.slice(i, i + 500);
    const valuesSql = chunk
      .map(
        (_, idx) =>
          `($${idx * 3 + 1}, $${idx * 3 + 2}, $${idx * 3 + 3}, '')`
      )
      .join(',');
    const params = chunk.flat();
    await db.getPool(DB).query(
      `INSERT INTO dbo.geo_wards (local_body_id, ward_no, name, pincode)
       VALUES ${valuesSql}
       ON CONFLICT (local_body_id, ward_no, name) DO NOTHING`,
      params
    );
  }

  // 3. Fetch India Post PIN codes CSV & seed Kerala Towns + Localities
  console.log('Downloading India PIN code directory CSV...');
  const pinRes = await fetch(
    'https://raw.githubusercontent.com/saravanakumargn/All-India-Pincode-Directory/master/all-india-pincode-html-csv.csv',
    { signal: AbortSignal.timeout(90000) }
  );
  const pinCsv = await pinRes.text();
  const pinLines = pinCsv.split(/\r?\n/).filter(Boolean);
  const header = parseCsvLine(pinLines[0]).map((h) => h.toLowerCase());
  const idxOffice = header.indexOf('officename');
  const idxPin = header.indexOf('pincode');
  const idxDist = header.indexOf('districtname');
  const idxState = header.indexOf('statename');

  const townMap = new Map(); // `${distId}|${townName}|${pin}` -> { distId, lbId, name, pin }
  const localityList = []; // { distId, townName, pin, locName }
  for (let i = 1; i < pinLines.length; i++) {
    const cols = parseCsvLine(pinLines[i]);
    if (String(cols[idxState] || '').toUpperCase() !== 'KERALA') continue;
    const pin = String(cols[idxPin] || '').replace(/\D/g, '').slice(0, 6);
    if (pin.length !== 6) continue;
    const rawDist = String(cols[idxDist] || '').trim().toLowerCase();
    const dKey = DIST_ALIASES[rawDist] || rawDist;
    const distId = distByName.get(dKey);
    if (!distId) continue;

    const rawOffice = String(cols[idxOffice] || '').trim();
    const cleanName = cleanOfficeName(rawOffice);
    if (!cleanName) continue;

    const lbId = lbByDistAndNorm.get(`${distId}|${normName(cleanName)}`) || null;
    const tKey = `${distId}|${cleanName.toLowerCase()}|${pin}`;
    if (!townMap.has(tKey)) {
      townMap.set(tKey, { distId, lbId, name: cleanName.slice(0, 140), pin });
    }
    localityList.push({
      distId,
      townName: cleanName.slice(0, 140),
      pin,
      locName: rawOffice.slice(0, 160),
    });
  }

  const townsArr = Array.from(townMap.values());
  console.log(`Inserting ${townsArr.length} Kerala towns with PIN codes...`);
  for (let i = 0; i < townsArr.length; i += 400) {
    const chunk = townsArr.slice(i, i + 400);
    const valuesSql = chunk
      .map((_, idx) => `($${idx * 4 + 1}, $${idx * 4 + 2}, $${idx * 4 + 3}, $${idx * 4 + 4})`)
      .join(',');
    const params = chunk.flatMap((t) => [t.distId, t.lbId, t.name, t.pin]);
    await db.getPool(DB).query(
      `INSERT INTO dbo.geo_towns (district_id, local_body_id, name, pincode)
       VALUES ${valuesSql}
       ON CONFLICT (district_id, name, pincode) DO NOTHING`,
      params
    );
  }

  // Load town IDs to attach localities
  const dbTowns = await db.query(DB, `SELECT id, district_id, name, pincode FROM dbo.geo_towns`);
  const townIdMap = new Map();
  for (const t of dbTowns) {
    townIdMap.set(`${t.district_id}|${String(t.name).toLowerCase()}|${t.pincode}`, Number(t.id));
  }

  const existingLocs = await db.query(
    DB,
    `SELECT town_id, LOWER(name) AS lname, pincode FROM dbo.geo_localities`
  );
  const existingLocSet = new Set(existingLocs.map((l) => `${l.town_id}|${l.lname}|${l.pincode}`));

  const newLocs = [];
  for (const l of localityList) {
    const townId = townIdMap.get(`${l.distId}|${l.townName.toLowerCase()}|${l.pin}`);
    if (!townId) continue;
    const key = `${townId}|${l.locName.toLowerCase()}|${l.pin}`;
    if (existingLocSet.has(key)) continue;
    existingLocSet.add(key);
    newLocs.push([townId, l.locName, l.pin]);
  }
  console.log(`Inserting ${newLocs.length} Kerala localities...`);
  for (let i = 0; i < newLocs.length; i += 400) {
    const chunk = newLocs.slice(i, i + 400);
    const valuesSql = chunk
      .map((_, idx) => `($${idx * 3 + 1}, $${idx * 3 + 2}, $${idx * 3 + 3})`)
      .join(',');
    const params = chunk.flat();
    await db.getPool(DB).query(
      `INSERT INTO dbo.geo_localities (town_id, name, pincode)
       VALUES ${valuesSql}`,
      params
    );
  }

  const summary = await getGeoSummary();
  console.log('GEO SUMMARY AFTER FULL SEED:', JSON.stringify(summary));
  process.exit(0);
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
