'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('../src/config');

const DATA_DIR = path.resolve(__dirname, '../old backup data');

async function main() {
  const aff = new Pool({
    ...config.pg.affiliate,
    database: process.env.LIVE_AFFILIATE_DB || 'affiliate_live',
    max: 5,
    ssl: config.pg.ssl,
    options: '-c search_path=dbo,public -c timezone=Asia/Kolkata',
  });
  const shp = new Pool({
    ...config.pg.shopping,
    database: process.env.LIVE_SHOPPING_DB || 'shopping_live',
    max: 5,
    ssl: config.pg.ssl,
    options: '-c search_path=dbo,public -c timezone=Asia/Kolkata',
  });

  try {
    // 1. Clear incompatible SQL Server ENCRYPTBYPASSPHRASE blobs so members reset via OTP / Forgot Password
    await aff.query(`UPDATE dbo.member_login SET password = ''::bytea, tpassword = ''::bytea`);
    console.log('Cleared legacy member_login password blobs.');

    // 2. Load member_master, tbl_matrixmemberstatus, member_performance, tbl_member_pair_details
    const members = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'member_master.json'), 'utf8'));
    const matrix = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tbl_matrixmemberstatus.json'), 'utf8'));
    const perfRows = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'member_performance.json'), 'utf8'));
    const pairDetails = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tbl_member_pair_details.json'), 'utf8'));

    const loginToRegno = new Map();
    for (const m of members) {
      if (m.LOGINID) loginToRegno.set(String(m.LOGINID).trim().toLowerCase(), Number(m.REGNO));
      if (m.USERNAME) loginToRegno.set(String(m.USERNAME).trim().toLowerCase(), Number(m.REGNO));
    }

    const matrixParentByRegno = new Map();
    for (const row of matrix) {
      const regno = Number(row.PLID || 0);
      const parentRegno = loginToRegno.get(String(row.RootId || '').trim().toLowerCase()) || 0;
      if (regno > 0 && parentRegno > 0 && regno !== parentRegno) {
        matrixParentByRegno.set(regno, parentRegno);
      }
    }

    // Resolve parentregno & side (1 = L, 2 = R)
    const childCountByParent = new Map();
    const resolvedNodes = [];
    for (const m of members) {
      const regno = Number(m.REGNO);
      if (regno === 1) {
        resolvedNodes.push({
          regno,
          loginid: m.LOGINID || '',
          name: [m.FNAME, m.MNAME, m.LNAME].map((s) => String(s || '').trim()).filter(Boolean).join(' '),
          parentRegno: 0,
          side: 0,
        });
        continue;
      }
      const parentRegno =
        Number(m.PARENTREGNO || 0) ||
        matrixParentByRegno.get(regno) ||
        Number(m.INTROREGNO || 0) ||
        1;
      let side = Number(m.SIDE || 0);
      if (side !== 1 && side !== 2) {
        const idx = childCountByParent.get(parentRegno) || 0;
        side = idx % 2 === 0 ? 1 : 2;
        childCountByParent.set(parentRegno, idx + 1);
      }
      resolvedNodes.push({
        regno,
        loginid: m.LOGINID || '',
        name: [m.FNAME, m.MNAME, m.LNAME].map((s) => String(s || '').trim()).filter(Boolean).join(' '),
        parentRegno,
        side,
      });
    }

    // Batch update member_master parentregno & side
    for (let i = 0; i < resolvedNodes.length; i += 500) {
      const chunk = resolvedNodes.slice(i, i + 500);
      await aff.query(
        `UPDATE dbo.member_master AS m
         SET parentregno = v.parent_regno,
             side = v.side
         FROM (
           SELECT UNNEST($1::bigint[]) AS regno,
                  UNNEST($2::bigint[]) AS parent_regno,
                  UNNEST($3::int[]) AS side
         ) AS v
         WHERE m.regno = v.regno`,
        [
          chunk.map((n) => n.regno),
          chunk.map((n) => n.parentRegno),
          chunk.map((n) => n.side),
        ]
      );
    }
    console.log(`Updated parentregno & side on ${resolvedNodes.length} members.`);

    // 3. Aggregate pair details per RegNo
    const pairsByRegno = new Map();
    for (const p of pairDetails) {
      const regno = Number(p.RegNo || 0);
      if (!regno) continue;
      if (!pairsByRegno.has(regno)) {
        pairsByRegno.set(regno, { matched: 0, flushed: 0, income: 0 });
      }
      const agg = pairsByRegno.get(regno);
      if (Number(p.IsFlush || 0) === 1) agg.flushed += 1;
      else agg.matched += 1;
      agg.income += Number(p.NetPairIncome || 0);
    }

    // Update affiliate_live.dbo.member_performance
    const perfByRegno = new Map(perfRows.map((r) => [Number(r.REGNO), r]));
    for (let i = 0; i < perfRows.length; i += 400) {
      const chunk = perfRows.slice(i, i + 400);
      await aff.query(
        `UPDATE dbo.member_performance AS p
         SET tlbv = v.tlbv, trbv = v.trbv, clbv = v.clbv, crbv = v.crbv,
             paidbv = v.paidbv, flushbv = v.flushbv,
             paidpair = v.paidpair, fulshpairs = v.fulshpairs,
             pairincome = v.pairincome, levelincome = v.levelincome,
             directincome = v.directincome, totalincome = v.totalincome,
             currentincome = v.currentincome
         FROM (
           SELECT UNNEST($1::bigint[]) AS regno,
                  UNNEST($2::numeric[]) AS tlbv,
                  UNNEST($3::numeric[]) AS trbv,
                  UNNEST($4::numeric[]) AS clbv,
                  UNNEST($5::numeric[]) AS crbv,
                  UNNEST($6::numeric[]) AS paidbv,
                  UNNEST($7::numeric[]) AS flushbv,
                  UNNEST($8::int[]) AS paidpair,
                  UNNEST($9::int[]) AS fulshpairs,
                  UNNEST($10::numeric[]) AS pairincome,
                  UNNEST($11::numeric[]) AS levelincome,
                  UNNEST($12::numeric[]) AS directincome,
                  UNNEST($13::numeric[]) AS totalincome,
                  UNNEST($14::numeric[]) AS currentincome
         ) AS v
         WHERE p.regno = v.regno`,
        [
          chunk.map((r) => Number(r.REGNO)),
          chunk.map((r) => Number(r.TLBV || 0)),
          chunk.map((r) => Number(r.TRBV || 0)),
          chunk.map((r) => Number(r.CLBV || 0)),
          chunk.map((r) => Number(r.CRBV || 0)),
          chunk.map((r) => Number(r.PAIDBV || 0)),
          chunk.map((r) => Number(r.FLUSHBV || 0)),
          chunk.map((r) => Number(r.PAIDPAIR || 0) || (pairsByRegno.get(Number(r.REGNO))?.matched || 0)),
          chunk.map((r) => Number(r.FULSHPAIRS || 0) || (pairsByRegno.get(Number(r.REGNO))?.flushed || 0)),
          chunk.map((r) => Number(r.PAIRINCOME || 0)),
          chunk.map((r) => Number(r.LEVELINCOME || 0)),
          chunk.map((r) => Number(r.DIRECTINCOME || 0)),
          chunk.map((r) => Number(r.TOTALINCOME || 0)),
          chunk.map((r) => Number(r.CURRENTINCOME || 0)),
        ]
      );
    }
    console.log(`Updated ${perfRows.length} member_performance rows.`);

    // 4. Populate shopping_live.dbo.commerza_binary_tree_nodes
    await shp.query('TRUNCATE TABLE dbo.commerza_binary_tree_nodes');
    for (let i = 0; i < resolvedNodes.length; i += 300) {
      const chunk = resolvedNodes.slice(i, i + 300);
      const params = [];
      const vals = chunk
        .map((n, idx) => {
          const base = idx * 10;
          const pf = perfByRegno.get(n.regno);
          const pa = pairsByRegno.get(n.regno) || { matched: 0, flushed: 0, income: 0 };
          const sideStr = n.side === 1 ? 'L' : n.side === 2 ? 'R' : null;
          params.push(
            n.regno,
            n.loginid,
            n.name,
            n.parentRegno,
            sideStr,
            pa.matched,
            pa.flushed,
            Number(pf?.PAIRINCOME || pa.income || 0),
            Math.round(Number(pf?.CLBV || 0)),
            Math.round(Number(pf?.CRBV || 0))
          );
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10})`;
        })
        .join(',');
      await shp.query(
        `INSERT INTO dbo.commerza_binary_tree_nodes
           (regno, loginid, member_name, parent_regno, side, total_pairs_matched, flushed_pairs, total_pair_income, left_carry, right_carry)
         VALUES ${vals}
         ON CONFLICT (regno) DO NOTHING`,
        params
      );
    }
    console.log(`Populated ${resolvedNodes.length} commerza_binary_tree_nodes rows.`);
  } finally {
    await Promise.all([aff.end(), shp.end()]);
  }
}

main().catch((err) => {
  console.error('PHASE 2 FAILED:', err);
  process.exit(1);
});
