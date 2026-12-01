#!/usr/bin/env node
/**
 * LOCAL DEVELOPMENT ONLY: one admin employee with the live admin menu (scripts/admin-menu.json).
 *   node scripts/seed-admin-local.js           creates everything, prints a new random password
 *   node scripts/seed-admin-local.js --reset   new password for (and unblocks) the employee this script created
 * Refuses non-local databases, NODE_ENV=production, and (without --reset) tables that already have rows.
 */
process.chdir(require('path').join(__dirname, '..'));
require('dotenv').config({ quiet: true });
const crypto = require('crypto');
const { Client } = require('pg');
const UtilityClass = require('../src/lib/admin/UtilityClass');
const menu = require('./admin-menu.json');

const LOGIN = '500002';
const EMAIL = 'local-admin@example.invalid'; // marks the row as ours
const env = (k) => process.env['PG_AFFILIATE_' + k];

(async () => {
  if (process.env.NODE_ENV === 'production' || !['127.0.0.1', 'localhost', '::1'].includes(env('HOST'))) throw new Error('local databases only');
  const c = new Client({ host: env('HOST'), port: Number(env('PORT') || 5432), database: env('DB'), user: env('USER'), password: env('PASSWORD') });
  await c.connect();
  const password = crypto.randomBytes(9).toString('base64url');
  const enc = await UtilityClass.Encryptword(password);
  try {
    await c.query('begin');
    if (process.argv.includes('--reset')) {
      const r = await c.query('update tbl_employee_master set emp_password = $1, active = true where emp_loginid = $2 and emp_email = $3', [enc, LOGIN, EMAIL]);
      if (r.rowCount !== 1) throw new Error('the local admin was not found');
    } else {
      for (const t of ['tbl_employee_master', 'tbl_rolemaster', 'tbl_mainmenu', 'tbl_submenu', 'tbl_submenurole', 'tbl_menucategory']) {
        if ((await c.query(`select 1 from ${t} limit 1`)).rowCount) throw new Error(`${t} already has rows; nothing changed`);
      }
      await c.query(`insert into tbl_employee_master (emp_id, emp_code, emp_loginid, emp_password, emp_name, emp_email, emp_mobile, totalroles, createdate,
        active, isdelete, dashboard_role, whitelist_ip, loginavaliable_allways) values (1, $1, $1, $2, 'Clusteroffer', $3, '', 'Local Admin', now(), true, false, '', '', 1)`, [LOGIN, enc, EMAIL]);
      const { rows: [role] } = await c.query("insert into tbl_rolemaster (rolename, description, date, status) values ('Local Admin', 'Local development', now(), 1) returning rid");
      const cats = new Map([['', null]]);
      const mains = new Map();
      for (const [i, m] of menu.entries()) {
        if (!cats.has(m.cat)) cats.set(m.cat, (await c.query('insert into tbl_menucategory (catgoryname, status) values ($1, 1) returning mcid', [m.cat])).rows[0].mcid);
        if (!mains.has(m.main)) {
          const mid = mains.size + 1;
          mains.set(m.main, mid);
          await c.query("insert into tbl_mainmenu (mid, title, herf, aiclass, displayorder, status, actualtitle, mcid) values ($1, $2, '#', $3, $1, true, $2, $4)", [mid, m.main, m.icon, cats.get(m.cat)]);
        }
        await c.query('insert into tbl_submenu (sid, mid, title, herf, displayorder, status, actualtitle, isexcelvisible) values ($1, $2, $3, $4, $1, true, $3, 1)', [i + 1, mains.get(m.main), m.title, '~' + m.href]);
        await c.query('insert into tbl_submenurole (rid, mid, sid, createdate, status, isedit, isdelete, active, isdowanload) values ($1, $2, $3, now(), 1, 1, 1, 1, 1)', [role.rid, mains.get(m.main), i + 1]);
      }
      if (!(await c.query('select 1 from tbl_companymaster limit 1')).rowCount) {
        await c.query("insert into tbl_companymaster (name, logo, software_url) values ('Clusteroffer', 'Admin-1.png', '')");
      }
    }
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    await c.end();
  }
  console.log(`URL:      http://localhost:3002/aminlogin?tempurl=${encodeURIComponent(await UtilityClass.Encryptword(LOGIN))}`);
  console.log(`Password: ${password}`);
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
