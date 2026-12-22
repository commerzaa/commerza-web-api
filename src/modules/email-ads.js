'use strict';
/**
 * Email ads (admin back office > Email Ads). Super admin only.
 *
 * An ad has a subject, heading, text, optional image (uploaded, or a public URL) and an optional button. It is sent
 * with the PROMOTION email template (src/lib/emailTemplates.js) from the Gmail account, one mail per recipient, in
 * the background. Each send keeps its list of people in dbo.commerza_email_ad_recipients, so it carries on after a
 * restart and, when it is bigger than what may go out in a day, it continues automatically the next day(s).
 *
 *   GET    /api/admin/email-ads                        -> { ads, sending, dailyLimit, sentToday }
 *   POST   /api/admin/email-ads                        { title, subject, heading, body, imageData?, imageUrl?, ctaText, ctaUrl }
 *   PUT    /api/admin/email-ads/:id                    same fields; imageData '' removes the uploaded image
 *   DELETE /api/admin/email-ads/:id
 *   POST   /api/admin/email-ads/preview                { ...same fields } -> { subject, html }   (nothing saved or sent)
 *   GET    /api/admin/email-ads/audience?groups=customers,members&filter=active&days=30  -> { count, groups: { customers: n, ... } }
 *   POST   /api/admin/email-ads/:id/test               { to }
 *   POST   /api/admin/email-ads/:id/send               { groups: [...], filter, days, emails? } -> { send }
 *
 * Groups: customers, partners, members, franchises (any mix) plus typed addresses (emails).
 * max: optional; keeps only that many group people, most recently logged in first (newest sign-ups for joined).
 * filter: all | joined (signed up in the last `days`) | active (logged in in the last `days`)
 *         | inactive (not logged in in the last `days`). Typed addresses are never filtered.
 * An address in several groups gets the mail once.
 *   GET    /api/admin/email-ads/:id/sends              -> { sends }
 * Send status: queued (waits for its turn) -> sending -> done | failed; waiting = today's limit is used, it continues
 * tomorrow; stopped = stopped by an admin. People who already got an ad are skipped when it is sent again.
 *   POST   /api/admin/email-ads/sends/:sendId/stop     stops a send; people not reached yet are not mailed
 *
 * Tables (db_shopping, created on first use): dbo.commerza_email_ads, dbo.commerza_email_ad_sends,
 * dbo.commerza_email_ad_recipients.
 * Images: <UPLOAD_DIR>/email-ads/, embedded in the mail as an inline attachment (cid:ad-image).
 * MAIL_DAILY_LIMIT (default 450) caps mails sent per day: a free Gmail account allows about 500, a Google Workspace
 * account about 2000 (set MAIL_DAILY_LIMIT=1900 then).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { auth, requireType } = require('../middleware/auth');
const { adminAccess } = require('../lib/adminAccess');
const asyncHandler = require('../middleware/asyncHandler');
const mailer = require('../lib/mailer');
const { checkImageQuality } = require('../lib/imageSpecs');

const router = express.Router();
const guard = [auth, requireType('admin'), adminAccess];
const DB = 'shopping';
const IMAGE_DIR = path.join(config.uploadDir, 'email-ads');
const IMAGE_CID = 'ad-image';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** Email ads show the picture up to 600 px wide: smaller pictures look blurry. */
const MIN_IMAGE_WIDTH = 300;
const MIN_IMAGE_HEIGHT = 100;
const DAILY_LIMIT = parseInt(process.env.MAIL_DAILY_LIMIT, 10) || 450;
const SEND_GAP_MS = 400; // between mails, to stay well inside Gmail's sending rate
const GROUPS = {
  customers: 'Shopping customers',
  partners: 'Partners / sellers',
  members: 'Members',
  franchises: 'Franchises',
};
const FILTERS = {
  all: 'Everyone',
  joined: 'Joined in the last',
  active: 'Logged in in the last',
  inactive: 'Not logged in in the last',
};
const MAX_DAYS = 3650;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const fail = (res, message, code = 400) => res.status(code).json({ status: 'false', message });
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,24}$/i;
const isHttpUrl = (v) => /^https?:\/\/[^\s]+$/i.test(v);

let ready = null;
function ensureTables() {
  if (!ready) {
    ready = db.query(DB, `CREATE SCHEMA IF NOT EXISTS dbo;
      CREATE TABLE IF NOT EXISTS dbo.commerza_email_ads (
        id BIGSERIAL PRIMARY KEY,
        title VARCHAR(150) NOT NULL,
        subject VARCHAR(200) NOT NULL,
        heading VARCHAR(200) NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        image_file VARCHAR(200) NOT NULL DEFAULT '',
        image_url VARCHAR(500) NOT NULL DEFAULT '',
        cta_text VARCHAR(60) NOT NULL DEFAULT '',
        cta_url VARCHAR(500) NOT NULL DEFAULT '',
        created_by VARCHAR(150) NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS dbo.commerza_email_ad_sends (
        id BIGSERIAL PRIMARY KEY,
        ad_id BIGINT NOT NULL,
        audience VARCHAR(20) NOT NULL,
        total INT NOT NULL DEFAULT 0,
        sent INT NOT NULL DEFAULT 0,
        failed INT NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'sending',
        last_error VARCHAR(500) NOT NULL DEFAULT '',
        sent_by VARCHAR(150) NOT NULL DEFAULT '',
        started_at TIMESTAMP NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMP
      );
      ALTER TABLE dbo.commerza_email_ad_sends ALTER COLUMN audience TYPE VARCHAR(300);
      -- franchise logins were not recorded anywhere; franchiseApi sets this on every login
      ALTER TABLE IF EXISTS dbo.commerza_franchises ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS ix_commerza_email_ad_sends_ad ON dbo.commerza_email_ad_sends (ad_id, started_at);
      -- one row per person of a send: pending -> claimed (being mailed) -> sent | failed; skipped when the send is stopped
      CREATE TABLE IF NOT EXISTS dbo.commerza_email_ad_recipients (
        id BIGSERIAL PRIMARY KEY,
        send_id BIGINT NOT NULL,
        email VARCHAR(254) NOT NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'pending',
        error VARCHAR(300) NOT NULL DEFAULT '',
        claimed_at TIMESTAMP,
        sent_at TIMESTAMP,
        UNIQUE (send_id, email)
      );
      CREATE INDEX IF NOT EXISTS ix_commerza_email_ad_recipients_pending ON dbo.commerza_email_ad_recipients (send_id, id) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS ix_commerza_email_ad_recipients_day ON dbo.commerza_email_ad_recipients (sent_at);
      -- people claimed by a process that died before mailing them go back in the queue
      UPDATE dbo.commerza_email_ad_recipients SET status = 'pending', claimed_at = NULL
        WHERE status = 'claimed' AND claimed_at < NOW() - INTERVAL '30 minutes';`)
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const adminName = (req) => str(req.user && (req.user.userName || req.user.email || req.user.sid)).slice(0, 150);

// ---------------------------------------------------------------- images

const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** "data:image/png;base64,..." -> saved file name. Checks size and quality; throws with a readable message. */
async function saveImage(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m) throw new Error('The image must be a PNG, JPG, GIF or WebP file.');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw new Error('The image file is empty.');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('The image must be 2 MB or smaller.');
  let meta;
  try {
    meta = await require('sharp')(buf).metadata();
  } catch {
    throw new Error('The image is not a valid picture or is damaged.');
  }
  const rotated = Number(meta.orientation || 1) >= 5;
  const w = (rotated ? meta.height : meta.width) || 0;
  const h = (rotated ? meta.width : meta.pageHeight || meta.height) || 0;
  if (w < MIN_IMAGE_WIDTH || h < MIN_IMAGE_HEIGHT) {
    throw new Error(`The image is too small (${w}×${h} px). It must be at least ${MIN_IMAGE_WIDTH}×${MIN_IMAGE_HEIGHT} px; recommended 600 px wide.`);
  }
  await checkImageQuality(buf, { label: 'The image' });
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${IMAGE_TYPES[m[1]]}`;
  fs.writeFileSync(path.join(IMAGE_DIR, name), buf);
  return name;
}

function removeImage(name) {
  if (!name) return;
  fs.promises.unlink(path.join(IMAGE_DIR, path.basename(name))).catch(() => {});
}

function imageDataUrl(name) {
  if (!name) return '';
  try {
    const file = path.join(IMAGE_DIR, path.basename(name));
    const ext = path.extname(name).slice(1);
    const type = Object.keys(IMAGE_TYPES).find((t) => IMAGE_TYPES[t] === ext) || 'image/png';
    return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- ads

/** Validated ad fields from a request body; { error } when something is wrong. */
function readAd(b = {}) {
  const ad = {
    title: str(b.title).slice(0, 150),
    subject: str(b.subject).slice(0, 200),
    heading: str(b.heading).slice(0, 200),
    body: String(b.body ?? '').trim(),
    image_url: str(b.imageUrl).slice(0, 500),
    cta_text: str(b.ctaText).slice(0, 60),
    cta_url: str(b.ctaUrl).slice(0, 500),
  };
  if (!ad.subject) return { error: 'Subject is required.' };
  if (!ad.title) ad.title = ad.subject.slice(0, 150);
  if (!ad.heading && !ad.body) return { error: 'Add a heading or some text.' };
  if (ad.image_url && !isHttpUrl(ad.image_url)) return { error: 'The image link must start with http:// or https://.' };
  if (ad.cta_url && !isHttpUrl(ad.cta_url)) return { error: 'The button link must start with http:// or https://.' };
  if (ad.cta_text && !ad.cta_url) return { error: 'Add a link for the button, or remove the button text.' };
  return { ad };
}

/** Plain text (no tags) becomes paragraphs; HTML written by an admin is used as is. */
function bodyHtml(body) {
  if (/<[a-z][\s\S]*>/i.test(body)) return body;
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
}

/** Rendered mail for an ad. `imageSrc` is where the uploaded image is shown from (cid for mail, data URL for preview). */
async function renderAd(ad, imageSrc) {
  const emailTemplates = require('../lib/emailTemplates');
  const data = {
    subject: ad.subject, heading: ad.heading, body: bodyHtml(ad.body),
    image_url: ad.image_file ? imageSrc : ad.image_url, cta_text: ad.cta_text, cta_url: ad.cta_url,
  };
  try {
    return await emailTemplates.renderTemplate('PROMOTION', data);
  } catch {
    const t = mailer.templates.promotion({ subject: ad.subject, heading: ad.heading, body: data.body, imageUrl: data.image_url, ctaText: ad.cta_text, ctaUrl: ad.cta_url });
    return { subject: ad.subject, html: t.html };
  }
}

function toAd(r) {
  return {
    id: Number(r.id), title: r.title, subject: r.subject, heading: r.heading, body: r.body,
    hasImage: Boolean(r.image_file), imageUrl: r.image_url, ctaText: r.cta_text, ctaUrl: r.cta_url,
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
    lastSentAt: r.last_sent_at || null, totalSent: Number(r.total_sent || 0),
  };
}

async function getAdRow(id) {
  if (!/^\d+$/.test(String(id))) return null;
  return db.queryOne(DB, 'SELECT * FROM dbo.commerza_email_ads WHERE id = @id', { id: Number(id) });
}

/** Mails that went out (or were tried) today, counted per person. */
async function sentToday() {
  return Number(await db.scalar(DB, `SELECT
      (SELECT COUNT(*) FROM dbo.commerza_email_ad_recipients WHERE sent_at >= CURRENT_DATE)
    + (SELECT COALESCE(SUM(s.sent + s.failed), 0) FROM dbo.commerza_email_ad_sends s
        WHERE s.started_at >= CURRENT_DATE
          AND NOT EXISTS (SELECT 1 FROM dbo.commerza_email_ad_recipients r WHERE r.send_id = s.id))`)) || 0;
}

// ---------------------------------------------------------------- audiences

/**
 * SQL per group: the address, when they signed up (joined) and when they last logged in (last_seen, NULL = never
 * recorded). GREATEST ignores NULLs in Postgres.
 */
const GROUP_SQL = {
  customers: ['shopping', `SELECT LOWER(TRIM(c.emailid)) AS e, c.doc AS joined, GREATEST(c.lastlogin::timestamp, t.last_at) AS last_seen
    FROM dbo.tbl_customerlogin c
    LEFT JOIN (SELECT clid, MAX(COALESCE(rotated_at, created_at)) AS last_at FROM dbo.commerza_customer_refresh_tokens GROUP BY clid) t
      ON t.clid = c.clid
    WHERE c.active = 1 AND c.emailid LIKE '%@%'`],
  partners: ['shopping', `SELECT LOWER(TRIM(p.emailid)) AS e, p.doc AS joined, GREATEST(p.lastlogin::timestamp, t.last_at) AS last_seen
    FROM dbo.portal_login p
    LEFT JOIN (SELECT subject_key, MAX(COALESCE(rotated_at, created_at)) AS last_at FROM dbo.commerza_refresh_tokens
               WHERE user_type = 'merchant' GROUP BY subject_key) t
      ON t.subject_key = TRIM(p.loginid)
    WHERE p.emailid LIKE '%@%'`],
  members: ['affiliate', `SELECT LOWER(TRIM(m.emailid)) AS e, COALESCE(m.regdate, m.doc) AS joined, GREATEST(l.last_at, ml.last_at) AS last_seen
    FROM member_master m
    LEFT JOIN (SELECT TRIM(regno) AS regno, MAX(logindatetime) AS last_at FROM memberloginlog
               WHERE issuccess = 'Success' GROUP BY TRIM(regno)) l
      ON l.regno = m.regno::text
    LEFT JOIN (SELECT regno, MAX(lastlogin) AS last_at FROM member_login GROUP BY regno) ml
      ON ml.regno = m.regno
    WHERE m.emailid LIKE '%@%'`],
  franchises: ['shopping', `SELECT LOWER(TRIM(f.email)) AS e, f.created_at AS joined, f.last_login_at AS last_seen
    FROM dbo.commerza_franchises f WHERE f.email LIKE '%@%' AND UPPER(COALESCE(f.status, '')) = 'ACTIVE'`],
};

const WHERE = {
  all: 'TRUE',
  joined: 'x.joined >= @since::timestamp',
  active: 'x.last_seen >= @since::timestamp',
  inactive: '(x.last_seen IS NULL OR x.last_seen < @since::timestamp)',
};
const MAX_PEOPLE = 100000;

/** Reads { groups, filter, days, max, emails } (body or query). Returns { pick } or { error }. */
function readPick(src = {}) {
  let groups = src.groups;
  if (typeof groups === 'string') groups = groups.split(',');
  if (!Array.isArray(groups)) groups = src.audience && GROUPS[src.audience] ? [src.audience] : [];
  groups = [...new Set(groups.map((g) => str(g)).filter((g) => GROUPS[g]))];
  const filter = FILTERS[str(src.filter)] ? str(src.filter) : 'all';
  const days = parseInt(src.days, 10);
  if (filter !== 'all' && !(days >= 1 && days <= MAX_DAYS)) return { error: `Enter a number of days between 1 and ${MAX_DAYS}.` };
  const max = str(src.max) === '' || str(src.max) === '0' ? 0 : parseInt(src.max, 10);
  if (!(max >= 0 && max <= MAX_PEOPLE)) return { error: 'Enter a valid maximum number of people (or leave it empty for no limit).' };
  const typed = parseTyped(src.emails);
  return { pick: { groups, filter, days: filter === 'all' ? 0 : days, max, typed } };
}

function parseTyped(text) {
  return [...new Set(String(text || '').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter((e) => EMAIL_RE.test(e)))];
}

/** Rows { e, joined, last_seen } of one group under the filter. */
async function groupRows(group, filter, days) {
  const [dbName, sql] = GROUP_SQL[group];
  const since = new Date(Date.now() - (days || 0) * 86400000).toISOString();
  const rows = await db.query(dbName, `SELECT x.e, MAX(x.joined) AS joined, MAX(x.last_seen) AS last_seen
      FROM (${sql}) x WHERE ${WHERE[filter]} GROUP BY x.e`, { since });
  return rows.filter((r) => r.e && EMAIL_RE.test(r.e));
}

const time = (d) => (d ? new Date(d).getTime() : 0);

/**
 * { emails, byGroup: { group: n }, matched } - emails is distinct over everything. With a maximum, the people who
 * logged in most recently are kept (for "joined" the newest sign-ups); typed addresses always come on top.
 */
async function resolvePick({ groups, filter, days, max, typed }) {
  const byGroup = {};
  const people = new Map(); // email -> { joined, last_seen } (latest over the groups)
  for (const g of groups) {
    const rows = await groupRows(g, filter, days);
    byGroup[g] = rows.length;
    for (const r of rows) {
      const cur = people.get(r.e) || { joined: 0, last_seen: 0 };
      people.set(r.e, { joined: Math.max(cur.joined, time(r.joined)), last_seen: Math.max(cur.last_seen, time(r.last_seen)) });
    }
  }
  const key = filter === 'joined' ? ['joined', 'last_seen'] : ['last_seen', 'joined'];
  let list = [...people.entries()]
    .sort((a, b) => (b[1][key[0]] - a[1][key[0]]) || (b[1][key[1]] - a[1][key[1]]))
    .map(([e]) => e);
  const matched = list.length;
  if (max) list = list.slice(0, max);
  const all = new Set(list);
  typed.forEach((e) => all.add(e));
  return { emails: [...all], byGroup, matched };
}

/** "Members, Franchises · logged in in the last 30 days · top 100 + 2 typed addresses" (stored with the send). */
function describePick({ groups, filter, days, max, typed }) {
  const parts = [];
  if (groups.length) {
    parts.push(groups.map((g) => GROUPS[g]).join(', ')
      + (filter === 'all' ? '' : ` · ${FILTERS[filter].toLowerCase()} ${days} day${days === 1 ? '' : 's'}`)
      + (max ? ` · at most ${max}` : ''));
  }
  if (typed.length) parts.push(`${typed.length} typed address${typed.length === 1 ? '' : 'es'}`);
  return parts.join(' + ').slice(0, 300);
}

// ---------------------------------------------------------------- background sending (queue)

const BATCH = 25;               // people claimed at a time
const WAKE_MS = 15 * 60 * 1000; // look for queued work this often (picks up the next day's share after midnight)
const QUOTA_RE = /limit|quota|5\.4\.5|550[ -]5\.7|421[ -]4\.7/i;

let working = false;
let pausedUntil = 0;            // Gmail said the daily quota is used: wait until tomorrow

const tomorrow = () => { const d = new Date(); d.setHours(24, 0, 5, 0); return d.getTime(); };

/** Recounts a send's numbers from its people and sets its status. */
async function refreshSend(sendId, lastError) {
  await db.exec(DB, `UPDATE dbo.commerza_email_ad_sends s SET
      sent = c.sent, failed = c.failed,
      last_error = CASE WHEN @err::text = '' THEN s.last_error ELSE LEFT(@err::text, 500) END,
      status = CASE
        WHEN s.status = 'stopped' THEN 'stopped'
        WHEN c.left_ > 0 THEN s.status
        WHEN c.sent = 0 AND c.failed > 0 THEN 'failed'
        ELSE 'done' END,
      finished_at = CASE WHEN c.left_ = 0 OR s.status = 'stopped' THEN COALESCE(s.finished_at, NOW()) ELSE NULL END
    FROM (SELECT COUNT(*) FILTER (WHERE status = 'sent') AS sent,
                 COUNT(*) FILTER (WHERE status = 'failed') AS failed,
                 COUNT(*) FILTER (WHERE status IN ('pending', 'claimed')) AS left_
          FROM dbo.commerza_email_ad_recipients WHERE send_id = @id) c
    WHERE s.id = @id`, { id: sendId, err: lastError || '' });
}

/** Marks every unfinished send as waiting for tomorrow's share of the daily limit. */
const markWaiting = () => db.exec(DB, `UPDATE dbo.commerza_email_ad_sends SET status = 'waiting' WHERE status IN ('queued', 'sending')`);

const mailCache = new Map(); // ad id + updated_at -> rendered mail

async function mailFor(adId) {
  const ad = await getAdRow(adId);
  if (!ad) return null;
  const key = `${ad.id}:${new Date(ad.updated_at).getTime()}`;
  if (!mailCache.has(key)) {
    const mail = await renderAd(ad, `cid:${IMAGE_CID}`);
    const attachments = ad.image_file
      ? [{ filename: `ad${path.extname(ad.image_file)}`, path: path.join(IMAGE_DIR, path.basename(ad.image_file)), cid: IMAGE_CID }]
      : undefined;
    mailCache.clear();
    mailCache.set(key, { ...mail, attachments });
  }
  return mailCache.get(key);
}

/**
 * Sends queued mails, oldest send first, until the queue is empty or today's limit is reached. Rows are claimed with
 * FOR UPDATE SKIP LOCKED, so two API processes never mail the same person.
 */
async function work() {
  if (working || Date.now() < pausedUntil || !mailer.isConfigured()) return;
  working = true;
  try {
    await ensureTables();
    for (;;) {
      const left = DAILY_LIMIT - await sentToday();
      if (left <= 0) { await markWaiting(); return; }
      const send = await db.queryOne(DB, `SELECT s.id, s.ad_id FROM dbo.commerza_email_ad_sends s
          WHERE s.status IN ('queued', 'sending', 'waiting')
            AND EXISTS (SELECT 1 FROM dbo.commerza_email_ad_recipients r WHERE r.send_id = s.id AND r.status = 'pending')
          ORDER BY s.started_at, s.id LIMIT 1`);
      if (!send) {
        // sends whose people are all done (e.g. finished by another process) get their final status
        const open = await db.query(DB, `SELECT id FROM dbo.commerza_email_ad_sends WHERE status IN ('queued', 'sending', 'waiting')`);
        for (const o of open) await refreshSend(o.id);
        return;
      }
      await db.exec(DB, `UPDATE dbo.commerza_email_ad_sends SET status = 'sending' WHERE id = @id AND status IN ('queued', 'waiting')`, { id: send.id });
      const mail = await mailFor(send.ad_id);
      if (!mail) {
        await db.exec(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'skipped' WHERE send_id = @id AND status = 'pending'`, { id: send.id });
        await db.exec(DB, `UPDATE dbo.commerza_email_ad_sends SET status = 'failed', last_error = 'The ad was deleted.', finished_at = NOW() WHERE id = @id`, { id: send.id });
        continue;
      }
      const people = await db.query(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'claimed', claimed_at = NOW()
          WHERE id IN (SELECT id FROM dbo.commerza_email_ad_recipients WHERE send_id = @id AND status = 'pending'
                       ORDER BY id LIMIT @n FOR UPDATE SKIP LOCKED)
          RETURNING id, email`, { id: send.id, n: Math.min(BATCH, left) });
      let lastError = '';
      let quotaHit = false;
      for (const p of people) {
        if (quotaHit) { // give the rest back to the queue
          await db.exec(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'pending', claimed_at = NULL WHERE id = @id`, { id: p.id });
          continue;
        }
        try {
          await mailer.sendMail({ to: p.email, subject: mail.subject, html: mail.html, text: mail.text, attachments: mail.attachments });
          await db.exec(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'sent', sent_at = NOW() WHERE id = @id`, { id: p.id });
        } catch (e) {
          lastError = `${p.email}: ${e.message}`;
          if (QUOTA_RE.test(e.message)) {
            quotaHit = true;
            await db.exec(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'pending', claimed_at = NULL WHERE id = @id`, { id: p.id });
          } else {
            await db.exec(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'failed', error = LEFT(@err::text, 300), sent_at = NOW() WHERE id = @id`,
              { id: p.id, err: e.message });
          }
        }
        await new Promise((r) => setTimeout(r, SEND_GAP_MS));
      }
      await refreshSend(send.id, lastError);
      if (quotaHit) {
        console.warn('[email-ads] Gmail daily quota reached; continuing tomorrow.');
        pausedUntil = tomorrow();
        await markWaiting();
        return;
      }
    }
  } catch (e) {
    console.error('[email-ads] sending stopped by an error (will retry):', e.message);
  } finally {
    working = false;
  }
}

const kick = () => { work().catch(() => {}); };
if (config.backgroundJobs) {
  // pick up queued sends after a restart, and the next day's share
  setTimeout(kick, 20 * 1000).unref();
  setInterval(kick, WAKE_MS).unref();
}

// ---------------------------------------------------------------- routes

router.get('/api/admin/email-ads', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await db.query(DB, `SELECT a.*, s.last_sent_at, s.total_sent FROM dbo.commerza_email_ads a
      LEFT JOIN (SELECT ad_id, MAX(started_at) AS last_sent_at, SUM(sent) AS total_sent FROM dbo.commerza_email_ad_sends GROUP BY ad_id) s
        ON s.ad_id = a.id
      ORDER BY a.updated_at DESC`);
  res.json({
    status: 'true',
    ads: rows.map(toAd),
    sending: Boolean(await db.scalar(DB, `SELECT 1 FROM dbo.commerza_email_ad_sends WHERE status IN ('queued', 'sending', 'waiting') LIMIT 1`)),
    dailyLimit: DAILY_LIMIT,
    sentToday: await sentToday(),
    groups: GROUPS,
    filters: FILTERS,
  });
}));

router.get('/api/admin/email-ads/audience', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const { pick, error } = readPick(req.query);
  if (error) return fail(res, error);
  const { emails, byGroup, matched } = await resolvePick(pick);
  res.json({ status: 'true', count: emails.length, matched, groups: byGroup });
}));

router.post('/api/admin/email-ads/preview', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const { ad, error } = readAd(req.body);
  if (error) return fail(res, error);
  const b = req.body || {};
  let imageSrc = '';
  let imageFile = '';
  if (typeof b.imageData === 'string' && b.imageData.startsWith('data:image/')) { imageSrc = b.imageData; imageFile = 'new'; }
  else if (b.id && b.imageData === undefined) {
    const row = await getAdRow(b.id);
    if (row && row.image_file) { imageFile = row.image_file; imageSrc = imageDataUrl(row.image_file); }
  }
  res.json({ status: 'true', ...(await renderAd({ ...ad, image_file: imageFile }, imageSrc)) });
}));

router.post('/api/admin/email-ads', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const { ad, error } = readAd(req.body);
  if (error) return fail(res, error);
  let imageFile = '';
  try {
    if (str(req.body.imageData)) imageFile = await saveImage(str(req.body.imageData));
  } catch (e) { return fail(res, e.message); }
  const row = await db.queryOne(DB, `INSERT INTO dbo.commerza_email_ads (title, subject, heading, body, image_file, image_url, cta_text, cta_url, created_by)
      VALUES (@title, @subject, @heading, @body, @image_file, @image_url, @cta_text, @cta_url, @by) RETURNING *`,
  { ...ad, image_file: imageFile, image_url: imageFile ? '' : ad.image_url, by: adminName(req) });
  res.json({ status: 'true', message: 'Ad saved.', ad: toAd(row) });
}));

router.put('/api/admin/email-ads/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const current = await getAdRow(req.params.id);
  if (!current) return fail(res, 'Ad not found.', 404);
  const { ad, error } = readAd(req.body);
  if (error) return fail(res, error);
  let imageFile = current.image_file;
  const data = req.body.imageData;
  try {
    if (typeof data === 'string' && data.startsWith('data:')) imageFile = await saveImage(data);
    else if (data === '' || ad.image_url) imageFile = '';
  } catch (e) { return fail(res, e.message); }
  const row = await db.queryOne(DB, `UPDATE dbo.commerza_email_ads SET title = @title, subject = @subject, heading = @heading, body = @body,
      image_file = @image_file, image_url = @image_url, cta_text = @cta_text, cta_url = @cta_url, updated_at = NOW()
      WHERE id = @id RETURNING *`, { ...ad, image_file: imageFile, image_url: imageFile ? '' : ad.image_url, id: current.id });
  if (current.image_file && current.image_file !== imageFile) removeImage(current.image_file);
  res.json({ status: 'true', message: 'Ad saved.', ad: toAd(row) });
}));

router.delete('/api/admin/email-ads/:id', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const current = await getAdRow(req.params.id);
  if (!current) return fail(res, 'Ad not found.', 404);
  if (await db.scalar(DB, `SELECT 1 FROM dbo.commerza_email_ad_sends WHERE ad_id = @id AND status IN ('queued', 'sending', 'waiting') LIMIT 1`, { id: current.id })) {
    return fail(res, 'This ad is still being sent. Stop the send first, or wait until it finishes.', 409);
  }
  await db.exec(DB, 'DELETE FROM dbo.commerza_email_ads WHERE id = @id', { id: current.id });
  removeImage(current.image_file);
  res.json({ status: 'true', message: 'Ad deleted.' });
}));

router.post('/api/admin/email-ads/:id/test', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const ad = await getAdRow(req.params.id);
  if (!ad) return fail(res, 'Ad not found.', 404);
  const to = str(req.body && req.body.to).toLowerCase();
  if (!EMAIL_RE.test(to)) return fail(res, 'Enter one valid email address.');
  if (!mailer.isConfigured()) return fail(res, 'Email is not configured (GMAIL_USER / GMAIL_APP_PASSWORD).', 503);
  const mail = await renderAd(ad, `cid:${IMAGE_CID}`);
  const attachments = ad.image_file
    ? [{ filename: `ad${path.extname(ad.image_file)}`, path: path.join(IMAGE_DIR, path.basename(ad.image_file)), cid: IMAGE_CID }]
    : undefined;
  try {
    await mailer.sendMail({ to, subject: `[Test] ${mail.subject}`, html: mail.html, text: mail.text, attachments });
  } catch (e) {
    return fail(res, `Could not send: ${e.message}`, 502);
  }
  res.json({ status: 'true', message: `Test sent to ${to}.` });
}));

router.post('/api/admin/email-ads/:id/send', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  const ad = await getAdRow(req.params.id);
  if (!ad) return fail(res, 'Ad not found.', 404);
  const { pick, error } = readPick(req.body || {});
  if (error) return fail(res, error);
  if (!pick.groups.length && !pick.typed.length) return fail(res, 'Choose who to send it to.');
  if (!mailer.isConfigured()) return fail(res, 'Email is not configured (GMAIL_USER / GMAIL_APP_PASSWORD).', 503);

  const { emails: everyone } = await resolvePick(pick);
  if (!everyone.length) return fail(res, 'Nobody matches this choice. Pick other groups or a longer period.');
  // nobody gets the same ad twice (sent before, or still waiting in another send of this ad)
  const had = new Set((await db.query(DB, `SELECT DISTINCT r.email FROM dbo.commerza_email_ad_recipients r
      JOIN dbo.commerza_email_ad_sends s ON s.id = r.send_id
      WHERE s.ad_id = @ad AND r.status IN ('pending', 'claimed', 'sent')`, { ad: ad.id })).map((r) => r.email));
  const recipients = everyone.filter((e) => !had.has(e));
  const skipped = everyone.length - recipients.length;
  if (!recipients.length) {
    return fail(res, `All ${everyone.length} ${everyone.length === 1 ? 'person has' : 'people have'} already got this ad (or are about to). Nobody gets it twice.`, 409);
  }

  const send = await db.tx(DB, async (t) => {
    const row = await t.queryOne(`INSERT INTO dbo.commerza_email_ad_sends (ad_id, audience, total, sent_by, status)
        VALUES (@ad, @audience, @total, @by, 'queued') RETURNING *`,
    { ad: ad.id, audience: describePick(pick), total: recipients.length, by: adminName(req) });
    for (let i = 0; i < recipients.length; i += 5000) {
      await t.exec(`INSERT INTO dbo.commerza_email_ad_recipients (send_id, email)
          SELECT @id, UNNEST(@emails::text[]) ON CONFLICT (send_id, email) DO NOTHING`, { id: row.id, emails: recipients.slice(i, i + 5000) });
    }
    return row;
  });
  kick();

  const left = Math.max(DAILY_LIMIT - await sentToday(), 0);
  const n = recipients.length;
  const days = n <= left ? 1 : 1 + Math.ceil((n - left) / DAILY_LIMIT);
  const queued = await db.scalar(DB, `SELECT COUNT(*) FROM dbo.commerza_email_ad_sends WHERE status IN ('queued', 'sending', 'waiting') AND id <> @id`, { id: send.id });
  res.json({
    status: 'true',
    message: `Sending to ${n} ${n === 1 ? 'person' : 'people'}.`
      + (skipped ? ` ${skipped} ${skipped === 1 ? 'person was' : 'people were'} skipped: they already got this ad.` : '')
      + (Number(queued) ? ' It starts after the send already in progress.' : '')
      + (days > 1 ? ` Up to ${DAILY_LIMIT} go out a day, so this takes about ${days} days; it continues by itself.` : ''),
    send,
    days,
    skipped,
  });
}));

router.post('/api/admin/email-ads/sends/:sendId/stop', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  if (!/^\d+$/.test(req.params.sendId)) return fail(res, 'Send not found.', 404);
  const id = Number(req.params.sendId);
  const row = await db.queryOne(DB, `UPDATE dbo.commerza_email_ad_sends SET status = 'stopped', finished_at = NOW()
      WHERE id = @id AND status IN ('queued', 'sending', 'waiting') RETURNING id`, { id });
  if (!row) return fail(res, 'This send is not running.', 409);
  await db.exec(DB, `UPDATE dbo.commerza_email_ad_recipients SET status = 'skipped' WHERE send_id = @id AND status = 'pending'`, { id });
  await refreshSend(id);
  res.json({ status: 'true', message: 'Stopped. Nobody else gets this send.' });
}));

router.get('/api/admin/email-ads/:id/sends', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  if (!/^\d+$/.test(req.params.id)) return fail(res, 'Ad not found.', 404);
  const sends = await db.query(DB, `SELECT s.id, s.audience, s.total, s.status, s.last_error, s.sent_by, s.started_at, s.finished_at,
      COALESCE(c.sent, s.sent) AS sent, COALESCE(c.failed, s.failed) AS failed, COALESCE(c.left_, 0) AS left_
      FROM dbo.commerza_email_ad_sends s
      LEFT JOIN (SELECT send_id, COUNT(*) FILTER (WHERE status = 'sent') AS sent, COUNT(*) FILTER (WHERE status = 'failed') AS failed,
                        COUNT(*) FILTER (WHERE status IN ('pending', 'claimed')) AS left_
                 FROM dbo.commerza_email_ad_recipients WHERE send_id IN (SELECT id FROM dbo.commerza_email_ad_sends WHERE ad_id = @id)
                 GROUP BY send_id) c ON c.send_id = s.id
      WHERE s.ad_id = @id ORDER BY s.started_at DESC LIMIT 50`, { id: Number(req.params.id) });
  res.json({ status: 'true', sends });
}));

module.exports = router;
