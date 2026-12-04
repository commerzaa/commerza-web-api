'use strict';
/**
 * Email ads (admin back office > Email Ads). Super admin only.
 *
 * An ad has a subject, heading, text, optional image (uploaded, or a public URL) and an optional button. It is sent
 * with the PROMOTION email template (src/lib/emailTemplates.js) from the Gmail account, one mail per recipient, in
 * the background. Each send is recorded with its progress.
 *
 *   GET    /api/admin/email-ads                        -> { ads, sending, dailyLimit, sentToday }
 *   POST   /api/admin/email-ads                        { title, subject, heading, body, imageData?, imageUrl?, ctaText, ctaUrl }
 *   PUT    /api/admin/email-ads/:id                    same fields; imageData '' removes the uploaded image
 *   DELETE /api/admin/email-ads/:id
 *   POST   /api/admin/email-ads/preview                { ...same fields } -> { subject, html }   (nothing saved or sent)
 *   GET    /api/admin/email-ads/audience?audience=customers|partners|members  -> { count }
 *   POST   /api/admin/email-ads/:id/test               { to }
 *   POST   /api/admin/email-ads/:id/send               { audience: customers|partners|members|emails, emails? } -> { send }
 *   GET    /api/admin/email-ads/:id/sends              -> { sends }
 *
 * Tables (db_shopping, created on first use): dbo.commerza_email_ads, dbo.commerza_email_ad_sends.
 * Images: <UPLOAD_DIR>/email-ads/, embedded in the mail as an inline attachment (cid:ad-image).
 * MAIL_DAILY_LIMIT (default 450) caps mails sent per day: a free Gmail account allows about 500.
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

const router = express.Router();
const guard = [auth, requireType('admin'), adminAccess];
const DB = 'shopping';
const IMAGE_DIR = path.join(config.uploadDir, 'email-ads');
const IMAGE_CID = 'ad-image';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const DAILY_LIMIT = parseInt(process.env.MAIL_DAILY_LIMIT, 10) || 450;
const SEND_GAP_MS = 400; // between mails, to stay well inside Gmail's sending rate
const AUDIENCES = {
  customers: 'All shopping customers',
  partners: 'All partners / sellers',
  members: 'All members',
  emails: 'Specific email addresses',
};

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
      CREATE INDEX IF NOT EXISTS ix_commerza_email_ad_sends_ad ON dbo.commerza_email_ad_sends (ad_id, started_at);
      -- a send still marked 'sending' after a restart was cut short
      UPDATE dbo.commerza_email_ad_sends SET status = 'stopped', finished_at = NOW()
        WHERE status = 'sending' AND started_at < NOW() - INTERVAL '6 hours';`)
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const adminName = (req) => str(req.user && (req.user.userName || req.user.email || req.user.sid)).slice(0, 150);

// ---------------------------------------------------------------- images

const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** "data:image/png;base64,..." -> saved file name. Throws with a readable message. */
function saveImage(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m) throw new Error('The image must be a PNG, JPG, GIF or WebP file.');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw new Error('The image file is empty.');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('The image must be 2 MB or smaller.');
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

async function sentToday() {
  return Number(await db.scalar(DB, `SELECT COALESCE(SUM(sent + failed), 0) FROM dbo.commerza_email_ad_sends WHERE started_at >= CURRENT_DATE`)) || 0;
}

// ---------------------------------------------------------------- audiences

/** Distinct, valid, lower-cased email addresses for an audience. */
async function audienceEmails(audience, typed = '') {
  let rows = [];
  if (audience === 'customers') {
    rows = await db.query(DB, "SELECT DISTINCT LOWER(TRIM(emailid)) AS e FROM dbo.tbl_customerlogin WHERE active = 1 AND emailid LIKE '%@%'");
  } else if (audience === 'partners') {
    rows = await db.query(DB, "SELECT DISTINCT LOWER(TRIM(emailid)) AS e FROM dbo.portal_login WHERE emailid LIKE '%@%'");
  } else if (audience === 'members') {
    rows = await db.query('affiliate', "SELECT DISTINCT LOWER(TRIM(emailid)) AS e FROM member_master WHERE emailid LIKE '%@%'");
  } else if (audience === 'emails') {
    rows = String(typed || '').split(/[\s,;]+/).map((e) => ({ e: e.trim().toLowerCase() }));
  }
  return [...new Set(rows.map((r) => r.e).filter((e) => e && EMAIL_RE.test(e)))];
}

// ---------------------------------------------------------------- background sending

let activeSend = null; // { id } while a send is running (one at a time)

async function runSend(sendId, ad, recipients) {
  const mail = await renderAd(ad, `cid:${IMAGE_CID}`);
  const attachments = ad.image_file
    ? [{ filename: `ad${path.extname(ad.image_file)}`, path: path.join(IMAGE_DIR, path.basename(ad.image_file)), cid: IMAGE_CID }]
    : undefined;
  let sent = 0;
  let failed = 0;
  let lastError = '';
  const save = (status) => db.exec(DB, `UPDATE dbo.commerza_email_ad_sends SET sent = @sent, failed = @failed, last_error = @err, status = @status
      ${status === 'sending' ? '' : ', finished_at = NOW()'} WHERE id = @id`,
  { id: sendId, sent, failed, err: lastError.slice(0, 500), status })
    .catch((e) => { console.error(`[email-ads] could not record progress of send ${sendId}:`, e.message); });
  try {
    for (let i = 0; i < recipients.length; i++) {
      try {
        await mailer.sendMail({ to: recipients[i], subject: mail.subject, html: mail.html, text: mail.text, attachments });
        sent += 1;
      } catch (e) {
        failed += 1;
        lastError = `${recipients[i]}: ${e.message}`;
        // Gmail's daily quota is reached: the rest would fail too
        if (/limit|quota|5\.4\.5|550 5\.7/i.test(e.message)) { await save('stopped'); return; }
      }
      if ((i + 1) % 10 === 0) await save('sending');
      await new Promise((r) => setTimeout(r, SEND_GAP_MS));
    }
    await save(failed && !sent ? 'failed' : 'done');
  } catch (e) {
    lastError = e.message;
    await save('failed').catch(() => {});
  } finally {
    activeSend = null;
  }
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
    sending: activeSend,
    dailyLimit: DAILY_LIMIT,
    sentToday: await sentToday(),
    audiences: AUDIENCES,
  });
}));

router.get('/api/admin/email-ads/audience', ...guard, asyncHandler(async (req, res) => {
  const audience = str(req.query.audience);
  if (!AUDIENCES[audience] || audience === 'emails') return fail(res, 'Unknown audience.');
  res.json({ status: 'true', count: (await audienceEmails(audience)).length });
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
    if (str(req.body.imageData)) imageFile = saveImage(str(req.body.imageData));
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
    if (typeof data === 'string' && data.startsWith('data:')) imageFile = saveImage(data);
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
  if (activeSend && activeSend.adId === Number(current.id)) return fail(res, 'This ad is being sent right now. Try again when it finishes.', 409);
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
  const audience = str(req.body && req.body.audience);
  if (!AUDIENCES[audience]) return fail(res, 'Choose who to send it to.');
  if (!mailer.isConfigured()) return fail(res, 'Email is not configured (GMAIL_USER / GMAIL_APP_PASSWORD).', 503);
  if (activeSend) return fail(res, 'Another ad is being sent right now. Wait until it finishes.', 409);

  const recipients = await audienceEmails(audience, req.body && req.body.emails);
  if (!recipients.length) return fail(res, audience === 'emails' ? 'Enter at least one valid email address.' : 'Nobody in this group has an email address.');
  const left = DAILY_LIMIT - await sentToday();
  if (recipients.length > left) {
    return fail(res, `This would send ${recipients.length} emails, but only ${Math.max(left, 0)} more can go out today (daily limit ${DAILY_LIMIT}, Gmail allows about 500). Send tomorrow or choose fewer people.`);
  }

  const send = await db.queryOne(DB, `INSERT INTO dbo.commerza_email_ad_sends (ad_id, audience, total, sent_by)
      VALUES (@ad, @audience, @total, @by) RETURNING *`, { ad: ad.id, audience, total: recipients.length, by: adminName(req) });
  activeSend = { id: Number(send.id), adId: Number(ad.id) };
  runSend(Number(send.id), ad, recipients)
    .catch(async (e) => {
      console.error('[email-ads] send failed:', e.message);
      await db.exec(DB, `UPDATE dbo.commerza_email_ad_sends SET status = 'failed', last_error = @err, finished_at = NOW() WHERE id = @id`,
        { id: send.id, err: String(e.message).slice(0, 500) }).catch(() => {});
    })
    .finally(() => { activeSend = null; });
  res.json({ status: 'true', message: `Sending to ${recipients.length} ${recipients.length === 1 ? 'person' : 'people'}.`, send });
}));

router.get('/api/admin/email-ads/:id/sends', ...guard, asyncHandler(async (req, res) => {
  await ensureTables();
  if (!/^\d+$/.test(req.params.id)) return fail(res, 'Ad not found.', 404);
  const sends = await db.query(DB, `SELECT id, audience, total, sent, failed, status, last_error, sent_by, started_at, finished_at
      FROM dbo.commerza_email_ad_sends WHERE ad_id = @id ORDER BY started_at DESC LIMIT 50`, { id: Number(req.params.id) });
  res.json({ status: 'true', sends });
}));

module.exports = router;
