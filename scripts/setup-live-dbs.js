'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('../src/config');

const DATA_DIR = path.resolve(__dirname, '../old backup data');

function makePool(pgCfg, dbName) {
  return new Pool({
    ...pgCfg,
    database: dbName,
    max: 5,
    ssl: config.pg.ssl,
    options: '-c search_path=dbo,public -c timezone=Asia/Kolkata',
  });
}

async function copyTable(srcPool, dstPool, table) {
  const exists = await dstPool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'dbo' AND table_name = $1`,
    [table]
  );
  if (!exists.rows.length) return { table, skipped: true };

  const colsRes = await srcPool.query(
    `SELECT a.attname AS col, a.atttypid::regtype::text AS typ
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'dbo' AND c.relname = $1
       AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     ORDER BY a.attnum`,
    [table]
  );
  const cols = colsRes.rows.map((r) => r.col);
  const jsonCols = new Set(
    colsRes.rows.filter((r) => r.typ === 'json' || r.typ === 'jsonb').map((r) => r.col)
  );
  if (!cols.length) return { table, skipped: true };

  const colList = cols.map((c) => `"${c}"`).join(', ');
  const { rows } = await srcPool.query(`SELECT ${colList} FROM dbo."${table}"`);
  await dstPool.query(`TRUNCATE TABLE dbo."${table}" RESTART IDENTITY CASCADE`).catch(async () => {
    await dstPool.query(`DELETE FROM dbo."${table}"`);
  });

  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400);
    const params = [];
    const valuesSql = chunk
      .map((row, rIdx) => {
        const ph = cols.map((c, cIdx) => {
          const val = row[c];
          params.push(jsonCols.has(c) && val != null ? JSON.stringify(val) : val);
          return `$${rIdx * cols.length + cIdx + 1}`;
        });
        return `(${ph.join(',')})`;
      })
      .join(',');
    await dstPool.query(
      `INSERT INTO dbo."${table}" (${colList}) VALUES ${valuesSql} ON CONFLICT DO NOTHING`,
      params
    );
  }
  return { table, count: rows.length };
}

async function main() {
  const affSrc = makePool(config.pg.affiliate, process.env.PG_AFFILIATE_DB || 'affiliate');
  const affDst = makePool(config.pg.affiliate, process.env.LIVE_AFFILIATE_DB || 'affiliate_live');
  const shpSrc = makePool(config.pg.shopping, process.env.PG_SHOPPING_DB || 'shopping');
  const shpDst = makePool(config.pg.shopping, process.env.LIVE_SHOPPING_DB || 'shopping_live');

  try {
    // 1. Copy master & config tables to affiliate_live
    const affMasters = [
      'country', 'state', 'district', 'city', 'area_master',
      'bankname', 'tbl_kyctype', 'tbl_company', 'kit_master',
    ];
    for (const t of affMasters) {
      const r = await copyTable(affSrc, affDst, t);
      console.log('AFF MASTER:', r.table, r.skipped ? 'skipped' : r.count);
    }

    // 2. Copy geo, master, category, package & admin tables to shopping_live
    const shpMasters = [
      'geo_countries', 'geo_states', 'geo_zones', 'geo_districts', 'geo_taluks',
      'geo_local_bodies', 'geo_towns', 'geo_wards', 'geo_localities',
      'country', 'state', 'district', 'city', 'area_master', 'commerza_cities',
      'bankname', 'tbl_company',
      'tbl_categorygroupmaster', 'tbl_main_category', 'tbl_category', 'tbl_sub_category', 'commerza_prime_categories',
      'commerza_brands', 'commerza_category_attributes', 'commerza_category_sizes',
      'commerza_category_units', 'commerza_service_categories', 'commerza_professional_categories',
      'commerza_package_types', 'commerza_packages', 'commerza_franchise_packages',
      'commerza_prime_levels', 'commerza_prime_packages', 'commerza_meeting_types',
      'commerza_member_referral_settings',
      'commerza_admin_users', 'commerza_master_settings', 'commerza_email_templates',
      'commerza_banner_types',
    ];
    for (const t of shpMasters) {
      const r = await copyTable(shpSrc, shpDst, t);
      console.log('SHP MASTER:', r.table, r.skipped ? 'skipped' : r.count);
    }

    // 3. Import clean members (preserving sponsor/parent links, zeroing packages/payouts)
    const members = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'member_master.json'), 'utf8'));
    const logins = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'member_login.json'), 'utf8'));
    await affDst.query('TRUNCATE TABLE dbo.member_master, dbo.member_login, dbo.member_performance RESTART IDENTITY CASCADE').catch(() => {});

    for (let i = 0; i < members.length; i += 300) {
      const chunk = members.slice(i, i + 300);
      const params = [];
      const vals = chunk
        .map((m, idx) => {
          const base = idx * 18;
          params.push(
            m.REGNO, m.LOGINID || '', m.USERNAME || '', m.FNAME || '', m.MNAME || '', m.LNAME || '',
            m.MOBILE || '', m.EMAILID || '', m.STATENAME || '', m.CITYNAME || '',
            m.REGDATE || null, m.DOC || null, Boolean(m.ACTIVE),
            Number(m.INTROREGNO || 0), Number(m.PARENTREGNO || 0),
            Number(m.SIDE || 0), Number(m.DefaultSponserSide || 0), Number(m.LastSide || 0)
          );
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},$${base + 16},$${base + 17},$${base + 18},0,0)`;
        })
        .join(',');
      await affDst.query(
        `INSERT INTO dbo.member_master
           (regno, loginid, username, fname, mname, lname, mobile, emailid, statename, cityname, regdate, doc, active, introregno, parentregno, side, defaultsponserside, lastside, kid, kitprice)
         VALUES ${vals} ON CONFLICT DO NOTHING`,
        params
      );
    }

    for (let i = 0; i < logins.length; i += 300) {
      const chunk = logins.slice(i, i + 300);
      const params = [];
      const vals = chunk
        .map((l, idx) => {
          const base = idx * 5;
          params.push(l.REGNO, l.LOGINID || '', l.PASSWORD || '', l.TPASSWORD || '', l.LASTLOGIN || null);
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5})`;
        })
        .join(',');
      await affDst.query(
        `INSERT INTO dbo.member_login (regno, loginid, password, tpassword, lastlogin)
         VALUES ${vals} ON CONFLICT DO NOTHING`,
        params
      );
    }
    await affDst.query(
      `INSERT INTO dbo.member_performance (regno, loginid)
       SELECT regno, loginid FROM dbo.member_master`
    );

    // 4. Import clean customers (preserving member referral links) + addresses
    const customers = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tbl_customerlogin.json'), 'utf8'));
    await shpDst.query('TRUNCATE TABLE dbo.tbl_customerlogin, dbo.ims_customeraddress RESTART IDENTITY CASCADE').catch(() => {});

    for (let i = 0; i < customers.length; i += 250) {
      const chunk = customers.slice(i, i + 250);
      const params = [];
      const vals = chunk
        .map((c, idx) => {
          const base = idx * 24;
          const regno = Number(c.RegNo || 0);
          const refRegno = Number(c.Intro_RefId || c.Reference_Regno || 0) || null;
          params.push(
            c.CLID, c.PMID || 0, c.LOGINID || '', c.USERNAME || '', c.PASSWORD || '', c.TPASSWORD || '',
            c.TITLE || '', c.FNAME || '', c.LNAME || '', c.PHONE || '', c.EMAILID || '',
            c.DOC || null, Number(c.ACTIVE || 0), Boolean(c.IsActive ?? true),
            c.CID || 96, c.SID || null, c.CTID || null, c.CityName || '', c.DID || null,
            regno, regno > 0 ? regno : null, refRegno, c.ReferalCode || '', Number(c.CommunitySide || 0)
          );
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},$${base + 16},$${base + 17},$${base + 18},$${base + 19},$${base + 20},$${base + 21},$${base + 22},$${base + 23},$${base + 24})`;
        })
        .join(',');
      await shpDst.query(
        `INSERT INTO dbo.tbl_customerlogin
           (clid, pmid, loginid, username, password, tpassword, title, fname, lname, phone, emailid, doc, active, isactive, cid, sid, city_id, cityname, did, regno, member_regno, referred_member_regno, referalcode, communityside)
         VALUES ${vals} ON CONFLICT DO NOTHING`,
        params
      );
    }

    const addrs = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ims_customeraddress.json'), 'utf8'));
    if (addrs.length) {
      const addrColsRes = await shpDst.query(
        `SELECT a.attname AS col FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'dbo' AND c.relname = 'ims_customeraddress' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY a.attnum`
      );
      const pgCols = addrColsRes.rows.map((r) => r.col);
      const sampleKeys = new Map(Object.keys(addrs[0]).map((k) => [k.toLowerCase(), k]));
      const matched = pgCols.filter((c) => sampleKeys.has(c.toLowerCase()));
      if (matched.length) {
        const colSql = matched.map((c) => `"${c}"`).join(', ');
        for (let i = 0; i < addrs.length; i += 200) {
          const chunk = addrs.slice(i, i + 200);
          const params = [];
          const vals = chunk
            .map((a, rIdx) => {
              const ph = matched.map((c, cIdx) => {
                params.push(a[sampleKeys.get(c.toLowerCase())] ?? null);
                return `$${rIdx * matched.length + cIdx + 1}`;
              });
              return `(${ph.join(',')})`;
            })
            .join(',');
          await shpDst.query(`INSERT INTO dbo.ims_customeraddress (${colSql}) VALUES ${vals} ON CONFLICT DO NOTHING`, params);
        }
      }
    }

    // 5. Reset identity/serial sequences to MAX(id)
    await affDst.query(
      `SELECT setval(pg_get_serial_sequence('dbo.member_master', 'regno'), COALESCE((SELECT MAX(regno) FROM dbo.member_master), 100000))`
    ).catch(() => {});
    await shpDst.query(
      `SELECT setval(pg_get_serial_sequence('dbo.tbl_customerlogin', 'clid'), COALESCE((SELECT MAX(clid) FROM dbo.tbl_customerlogin), 1))`
    ).catch(() => {});

    console.log('DONE: affiliate_live & shopping_live populated!');
  } finally {
    await Promise.all([affSrc.end(), affDst.end(), shpSrc.end(), shpDst.end()]);
  }
}

main().catch((err) => {
  console.error('LIVE MIGRATION FAILED:', err);
  process.exit(1);
});
