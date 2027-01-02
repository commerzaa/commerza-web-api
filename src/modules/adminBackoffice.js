'use strict';
/** Generic API behind the React backoffice pages. Pages are whitelisted in src/lib/backofficePages.js. */
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const { adminAccess, roleMayCall } = require('../lib/adminAccess');
const asyncHandler = require('../middleware/asyncHandler');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { pages, canRead, canWrite } = require('../lib/backofficePages');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('admin'), adminAccess];
const FORBIDDEN = { status: 'false', message: 'You do not have permission to do this', code: 'ROLE_FORBIDDEN' };
const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/** Per-page permission, after adminAccess. Reading a raw record for editing needs write; opening a ticket needs read. */
function boAccess(req, res, next) {
  const def = own(pages, String(req.params.page).toLowerCase());
  if (!def) return res.status(404).json({ status: 'false', message: 'Page not found' });
  const reading = req.method === 'GET' || req.method === 'HEAD';
  const allowed = reading && (!req.params.id || def.ticket) ? canRead(def, req.user.role) : canWrite(def, req.user.role);
  return allowed ? next() : res.status(403).json(FORBIDDEN);
}
const pageGuard = [...guard, boAccess];

let ready = null;
function ensureReady() {
  if (!ready) {
    ready = ensureCommerzaSchema().then(() => db.query(DB, `CREATE TABLE IF NOT EXISTS dbo.commerza_cities (
      ctid_col SERIAL PRIMARY KEY, sid INTEGER NOT NULL, cityname VARCHAR(100) NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE)`))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function fail(status, message) {
  const e = new Error(message);
  e.http = status;
  return e;
}

/** fail() becomes a JSON answer; anything else goes to the app's error handler. */
const handle = (fn) => asyncHandler(async (req, res) => {
  try {
    await ensureReady();
    await fn(req, res);
  } catch (e) {
    if (!e.http) throw e;
    res.status(e.http).json({ status: 'false', message: e.message });
  }
});

function getPage(req) {
  const def = own(pages, String(req.params.page).toLowerCase());
  if (!def) throw fail(404, 'Page not found');
  return def;
}

function getId(v) {
  if (!/^\d{1,9}$/.test(String(v))) throw fail(400, 'Invalid id');
  return Number(v);
}

const canCreate = (def) => Boolean(def.fields && !def.noCreate && !def.bulk);
const canEdit = (def) => Boolean(def.table && def.list !== false && !def.noEdit);

function cleanFields(def, body) {
  const out = {};
  for (const [key, label, o = {}] of def.fields) {
    const raw = own(body, key);
    let v = raw === undefined || raw === null ? '' : String(raw).trim();
    if (o.upper) v = v.toUpperCase();
    if (!v) {
      if (o.required) throw fail(400, `${label} is required`);
      out[key] = o.notNull ? '' : null;
      continue;
    }
    if (o.options && !o.options.some(([x]) => x === v)) throw fail(400, `${label} is not valid`);
    if (o.type === 'int') {
      if (!/^\d{1,9}$/.test(v)) throw fail(400, `${label} is not valid`);
      out[key] = Number(v);
    } else if (o.type === 'number') {
      const max = o.maxValue ?? 1e9;
      if (!/^\d+(\.\d{1,2})?$/.test(v) || Number(v) > max) throw fail(400, `${label} must be a number from 0 to ${max}`);
      out[key] = Number(v);
    } else {
      if (v.length > (o.max || 200)) throw fail(400, `${label} must be ${o.max || 200} characters or fewer`);
      if (o.pattern && !new RegExp(o.pattern).test(v)) throw fail(400, `${label} is not valid${o.hint ? ` (${o.hint})` : ''}`);
      out[key] = v;
    }
  }
  return out;
}

/** Validates references and duplicates; the caller holds the table lock. */
async function checkRow(def, data, t, id = null) {
  for (const [key, label, o = {}] of def.fields) {
    if (o.lookup && !(await t.queryOne(`SELECT 1 AS ok FROM (${o.lookup}) x WHERE x.value = @v LIMIT 1`, { v: data[key] }))) {
      throw fail(400, `${label} is not valid`);
    }
  }
  if (def.check && !(await t.queryOne(def.check[0], data))) throw fail(400, def.check[1]);
  if (def.unique) {
    const conds = def.unique.map((k) => `lower(${k}::text) = lower(@${k}::text)`);
    const params = Object.fromEntries(def.unique.map((k) => [k, String(data[k])]));
    if (id !== null) {
      conds.push(`${def.pk} <> @rowId`);
      params.rowId = id;
    }
    if (await t.queryOne(`SELECT 1 AS ok FROM ${def.table} WHERE ${conds.join(' AND ')} LIMIT 1`, params)) throw fail(409, 'This record already exists');
  }
}

const lock = (def, t) => t.query(`LOCK TABLE ${def.table} IN SHARE ROW EXCLUSIVE MODE`);

async function insert(def, data, t) {
  await checkRow(def, data, t);
  const row = { ...(def.defaults || {}), ...data };
  if (def.maxId) row[def.pk] = Number(await t.scalar(`SELECT COALESCE(MAX(${def.pk}),0) + 1 FROM ${def.table}`));
  const keys = Object.keys(row);
  const cols = [...keys];
  const vals = keys.map((k) => `@${k}`);
  if (def.stamp) {
    cols.push(def.stamp);
    vals.push('NOW()');
  }
  await t.query(`INSERT INTO ${def.table} (${cols.join(', ')}) VALUES (${vals.join(', ')})`, row);
}

function actionList(def, role) {
  if (Array.isArray(def.actions)) {
    return def.actions.filter(({ api }) => roleMayCall(role, api[0], api[1])).map(({ label, api, ask, askKey, danger }) => ({ label, method: api[0], path: api[1], body: api[2], ask, askKey, danger: Boolean(danger) }));
  }
  if (!canWrite(def, role)) return [];
  return Object.entries(def.actions || {}).map(([name, a]) => (
    { label: a.label, method: 'POST', path: `/api/admin/bo/${def.slug}/:id/action/${name}`, body: {}, danger: a.danger }));
}

async function pageMeta(def, role) {
  const write = canWrite(def, role);
  const fields = [];
  for (const [key, label, o = {}] of def.fields || []) {
    const options = o.lookup ? (await db.query(DB, o.lookup)).map((r) => [String(r.value), r.label]) : o.options;
    const type = ['textarea', 'number'].includes(o.type) ? o.type : 'text';
    fields.push({ key, label, type, required: Boolean(o.required), max: o.max, hint: o.hint, options });
  }
  // Extra list filters (def.filters): dropdowns whose options are fixed or read from the database.
  const filters = [];
  for (const f of def.filters || []) {
    const options = f.lookup ? (await db.query(DB, f.lookup)).map((r) => [String(r.value), String(r.label ?? r.value)]) : f.options;
    filters.push({ key: f.key, label: f.label, options });
  }
  return {
    filters,
    sorts: Object.entries(def.sorts || {}).map(([key, s]) => [key, s.label]),
    title: def.title, group: def.group, fields, list: def.list !== false, bulk: Boolean(def.bulk), ticket: Boolean(def.ticket),
    canCreate: write && canCreate(def), canEdit: write && canEdit(def), readOnly: Boolean(def.readOnly), hasDate: Boolean(def.date),
    statuses: def.status ? def.status.options : [],
    columns: def.list === false ? [] : def.cols.map(([key, label, , type]) => ({ key, label, type: type || 'text' })),
    actions: actionList(def, role),
  };
}

/** Dashboard counts that /api/admin/stats does not provide. */
router.get('/api/admin/bo-summary', ...guard, handle(async (req, res) => {
  const summary = await db.queryOne(DB, `SELECT
    (SELECT COUNT(*)::int FROM tbl_customerlogin) AS "totalCustomers",
    (SELECT COUNT(*)::int FROM tbl_visitorhistory) AS "totalVisitors",
    (SELECT COUNT(*)::int FROM commerza_orders WHERE fulfillment_status = 'pending') AS "totalNewOrders",
    (SELECT COUNT(*)::int FROM tbl_ticketmaster WHERE COALESCE(active,0) = 0 AND COALESCE(isdelete,0) = 0 AND accounttype = 2 AND status = '1') AS "unattendedTickets",
    (SELECT COUNT(*)::int FROM tbl_reviewmaster WHERE status = 2) AS "pendingReviews"`);
  const { role } = req.user;
  const allowed = Object.values(pages).filter((p) => canRead(p, role)).map((p) => p.slug);
  res.json({ status: 'true', summary: { ...summary, role, pages: allowed } });
}));

router.get('/api/admin/bo/:page', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  const meta = await pageMeta(def, req.user.role);
  if (def.list === false) return res.json({ status: 'true', meta, rows: [], total: 0 });

  const q = (k) => (typeof req.query[k] === 'string' ? req.query[k].trim() : '');
  const limit = Math.min(5000, Math.max(1, parseInt(q('limit'), 10) || 10));
  const pageNo = Math.min(100000, Math.max(1, parseInt(q('page'), 10) || 1));
  const conds = [`(${def.where || '1=1'})`];
  const params = {};
  if (q('search')) {
    const text = def.cols.filter(([, , , type]) => type !== 'date' && type !== 'datetime').map(([, , sql]) => `(${sql})::text`);
    conds.push(`concat_ws(' ', ${text.join(', ')}) ILIKE @q`);
    params.q = `%${q('search').slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;
  }
  for (const [k, cond] of [['from', '>= @from::date'], ['to', "< @to::date + interval '1 day'"]]) {
    if (!def.date || !q(k)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(q(k)) || Number.isNaN(Date.parse(q(k))) || new Date(q(k)).toISOString().slice(0, 10) !== q(k)) throw fail(400, 'Invalid date');
    conds.push(`${def.date} ${cond}`);
    params[k] = q(k);
  }
  if (def.status && q('status')) {
    conds.push(`${def.status.sql} = @status`);
    params.status = q('status');
  }
  // ?f_<key>=value for each def.filters entry (compared as text).
  (def.filters || []).forEach((f, i) => {
    const v = q(`f_${f.key}`);
    if (!v) return;
    if (v.length > 100 || (f.options && !f.options.some(([o]) => o === v))) throw fail(400, `Invalid ${f.label} filter`);
    conds.push(`(${f.sql})::text = @f${i}`);
    params[`f${i}`] = v;
  });
  const sort = own(def.sorts || {}, q('sort'));
  const orderBy = sort ? `${sort.sql}, ${def.id} DESC` : `${def.id} DESC`;
  const where = conds.join(' AND ');
  const colSql = def.cols.map(([k, , sql]) => `${sql} AS "${k}"`).join(', ');
  const paging = { ...params, limit, offset: (pageNo - 1) * limit };
  const g = def.groupBy && q('variants') !== '1' ? def.groupBy : null;
  if (g) {
    // One row per group: the variant the chosen sort puts first stands for it, with counts over the matching variants.
    const total = await db.scalar(DB, `SELECT COUNT(DISTINCT ${g.key})::int FROM ${def.from} WHERE ${where}`, params);
    const pickOrder = sort ? `${sort.sql}, ${def.id} ASC` : `${def.id} ASC`;
    const rows = await db.query(DB, `WITH picked AS (
        SELECT DISTINCT ON (${g.key}) ${def.id} AS pick, ${g.key} AS gk
          FROM ${def.from} WHERE ${where}
         ORDER BY ${g.key}, ${pickOrder}
      ), agg AS (
        SELECT ${g.key} AS gk, ${g.aggs.map(([k, sql]) => `${sql} AS "${k}"`).join(', ')}
          FROM ${def.from} WHERE ${where}
         GROUP BY ${g.key}
      )
      SELECT ${def.id} AS "_id", ${colSql}, ${g.aggs.map(([k]) => `agg."${k}"`).join(', ')}
        FROM ${def.from} JOIN picked ON picked.pick = ${def.id} JOIN agg ON agg.gk = picked.gk
       ORDER BY ${sort || !g.aggs.some(([k]) => k === '_last') ? '' : 'agg."_last" DESC NULLS LAST, '}${orderBy} LIMIT @limit OFFSET @offset`, paging);
    return res.json({ status: 'true', meta, rows, total: Number(total), grouped: true });
  }
  const total = await db.scalar(DB, `SELECT COUNT(*)::int FROM ${def.from} WHERE ${where}`, params);
  const rows = await db.query(DB, `SELECT ${def.id} AS "_id", ${colSql}
    FROM ${def.from} WHERE ${where} ORDER BY ${orderBy} LIMIT @limit OFFSET @offset`, paging);
  if (def.enrich && rows.length) await def.enrich(rows);
  return res.json({ status: 'true', meta, rows, total: Number(total) });
}));

router.get('/api/admin/bo/:page/meta', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  const meta = await pageMeta(def, req.user.role);
  return res.json({ status: 'true', meta });
}));

router.get('/api/admin/bo/:page/:id', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  const id = getId(req.params.id);
  if (def.ticket) {
    const ticket = await db.queryOne(DB, 'SELECT tmid, ticketno, subject, message, date, status FROM tbl_ticketmaster WHERE tmid = @id AND accounttype = 2', { id });
    if (!ticket) throw fail(404, 'Ticket not found');
    const replies = await db.query(DB, 'SELECT trid, message, date, fromtype, adminuser FROM tbl_ticketreply WHERE tmid = @id ORDER BY trid', { id });
    return res.json({ status: 'true', ticket, replies });
  }
  if (!canEdit(def)) throw fail(404, 'Not found');
  const row = await db.queryOne(DB, `SELECT ${def.fields.map(([k]) => k).join(', ')} FROM ${def.table} WHERE ${def.pk} = @id`, { id });
  if (!row) throw fail(404, 'Record not found');
  return res.json({ status: 'true', row });
}));

router.post('/api/admin/bo/:page', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  if (def.ticketForm) {
    const d = cleanFields(def, req.body);
    const cust = await db.queryOne(DB, 'SELECT clid FROM tbl_customerlogin WHERE lower(loginid) = lower(@l) LIMIT 1', { l: d.loginid });
    if (!cust) throw fail(400, 'No customer has that login ID');
    const no = String(crypto.randomInt(1111111, 10000000));
    await db.query(DB, `INSERT INTO tbl_ticketmaster (ticketno, fromplid, torequestno, categoryname, subject, message, date, lastupdate, status, active, fromtype1,
        toid, tmimage, isreadadmin, isreadmem, isattend, catid, uid, lastreplyfrom, notifytype, dontautoclose, accounttype, fromregno, did, isdelete)
      VALUES (@no, @clid, '', @cat, @subject, @message, NOW(), NOW(), '1', 0, 0, '', '', 1, 0, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0)`,
    { no, clid: String(cust.clid), cat: d.categoryname, subject: d.subject, message: d.message });
    return res.status(201).json({ status: 'true', message: `Ticket ${no} created` });
  }
  if (!def.table || !canCreate(def)) throw fail(405, 'This page does not allow adding records');
  const data = cleanFields(def, req.body);
  await db.tx(DB, async (t) => {
    await lock(def, t);
    await insert(def, data, t);
  });
  return res.status(201).json({ status: 'true', message: 'Saved' });
}));

router.post('/api/admin/bo/:page/bulk', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  if (!def.bulk) throw fail(405, 'This page does not allow bulk upload');
  const rows = own(req.body, 'rows');
  if (!Array.isArray(rows) || !rows.length || rows.length > 1000) throw fail(400, 'Upload between 1 and 1000 rows');
  const errors = [];
  let saved = 0;
  await db.tx(DB, async (t) => {
    await lock(def, t);
    for (let i = 0; i < rows.length; i += 1) {
      try {
        await insert(def, cleanFields(def, rows[i]), t);
        saved += 1;
      } catch (e) {
        if (!e.http) throw e;
        errors.push(`Row ${i + 2}: ${e.message}`);
      }
    }
    await t.query(`INSERT INTO tbl_uploadedpincodeexcellog (activitybyuserid, activitydate, excelfile, requestid, totaluploadedrecords, totalerrorrecords, status)
      VALUES (@u, NOW(), @f, @r, @s, @e, 1)`,
    { u: Number(req.user.staffId) || 0, f: String(req.body.file || 'upload.csv').slice(0, 100), r: `P${Date.now()}`, s: saved, e: errors.length });
  });
  res.json({ status: 'true', message: `${saved} saved, ${errors.length} rejected`, errors: errors.slice(0, 50) });
}));

router.put('/api/admin/bo/:page/:id', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  const id = getId(req.params.id);
  if (!canEdit(def)) throw fail(405, 'This page does not allow editing');
  const data = cleanFields(def, req.body);
  await db.tx(DB, async (t) => {
    await lock(def, t);
    await checkRow(def, data, t, id);
    const sets = Object.keys(data).map((k) => `${k} = @${k}`).join(', ');
    if (!(await t.exec(`UPDATE ${def.table} SET ${sets} WHERE ${def.pk} = @rowId`, { ...data, rowId: id }))) throw fail(404, 'Record not found');
  });
  res.json({ status: 'true', message: 'Updated' });
}));

router.post('/api/admin/bo/:page/:id/action/:name', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  const id = getId(req.params.id);
  const action = Array.isArray(def.actions) ? undefined : own(def.actions, req.params.name);
  if (!action) throw fail(404, 'Action not found');
  if (!(await db.exec(DB, action.sql, { id, remark: String(req.body?.remark || '').trim() }))) throw fail(404, 'Record not found');
  res.json({ status: 'true', message: `${action.label}: done` });
}));

router.post('/api/admin/bo/:page/:id/reply', ...pageGuard, handle(async (req, res) => {
  const def = getPage(req);
  const id = getId(req.params.id);
  if (!def.ticket) throw fail(405, 'Not a ticket page');
  const message = String(own(req.body, 'message') || '').trim();
  const close = own(req.body, 'close') === true;
  if (!message || message.length > 4000) throw fail(400, 'Message must be 1 to 4000 characters');
  const status = close ? '3' : '2';
  await db.tx(DB, async (t) => {
    const n = await t.exec('UPDATE tbl_ticketmaster SET status = @status, lastupdate = NOW(), isattend = 1, isreadadmin = 1, isreadmem = 0 WHERE tmid = @id AND accounttype = 2', { status, id });
    if (!n) throw fail(404, 'Ticket not found');
    await t.query("INSERT INTO tbl_ticketreply (tmid, replyfrom, message, date, status, active, fromtype, image, adminuser) VALUES (@id, 0, @message, NOW(), @status, 0, 1, '', @admin)",
      { id, message, status, admin: String(req.user.userName || 'Admin').slice(0, 50) });
  });
  res.json({ status: 'true', message: close ? 'Reply sent and ticket closed' : 'Reply sent' });
}));

module.exports = router;
