'use strict';
/**
 * Email templates stored in the database (like nura-api's msgtemplate / mt_code):
 * each mail has a CODE, a subject and HTML with {{placeholders}}. Send one with
 *
 *   const emailTemplates = require('./emailTemplates');
 *   await emailTemplates.sendTemplate('OTP_SIGNUP', { to: 'a@b.com', data: { name: 'Asha', otp: '123456' } });
 *
 * Table: dbo.commerza_email_templates (db_shopping). Created on first use and filled with the default
 * templates below (existing rows are never overwritten, so edits made in the database stay).
 *
 * Placeholders:
 *   {{name}}                       value, HTML-escaped
 *   {{{body}}}                     value inserted as raw HTML (only for trusted content written by staff)
 *   {{#if image_url}}...{{/if}}    block shown only when the value is set; {{else}} is supported
 * Always available: company, logo_url, site_url, site_label, support_email, year, brand_color.
 */
const db = require('../db');
const config = require('../config');

const DB = 'shopping';
const TABLE = 'dbo.commerza_email_templates';
const CACHE_MS = 60 * 1000;
const CODE_RE = /^[A-Z0-9_]{2,50}$/;

// ---------------------------------------------------------------- rendering

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lookup = (data, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), data);
const truthy = (v) => !(v === undefined || v === null || v === false || v === '' || (Array.isArray(v) && !v.length));

/** Fills {{x}}, {{{x}}} and {{#if x}}…{{else}}…{{/if}} (innermost first, so blocks can nest). */
function render(str, data = {}) {
  let out = String(str ?? '');
  const ifBlock = /\{\{#if\s+([\w.]+)\s*\}\}((?:(?!\{\{#if\s)[\s\S])*?)\{\{\/if\}\}/;
  for (let guard = 0; ifBlock.test(out) && guard < 200; guard++) {
    out = out.replace(ifBlock, (_, key, inner) => {
      const [yes, no = ''] = inner.split(/\{\{else\}\}/);
      return truthy(lookup(data, key)) ? yes : no;
    });
  }
  out = out.replace(/\{\{\{\s*([\w.]+)\s*\}\}\}/g, (_, k) => String(lookup(data, k) ?? ''));
  return out.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => esc(lookup(data, k)));
}

function globals() {
  const site = config.app.CompanyURL || config.app.CompanyDomain || '';
  return {
    company: process.env.MAIL_FROM_NAME || config.app.CompanyName || 'Commerzaa',
    logo_url: config.app.CompanyLogowithurl || '',
    site_url: site,
    site_label: site.replace(/^https?:\/\//, '').replace(/\/$/, ''),
    support_email: process.env.SUPPORT_EMAIL || config.app.CompanySupportEmailId || process.env.GMAIL_USER || '',
    year: new Date().getFullYear(),
    brand_color: process.env.MAIL_BRAND_COLOR || '#0071e3',
  };
}

// ---------------------------------------------------------------- default templates (seeded once)

/** Shared frame: logo header, white card, grey footer. `content` goes in the card. */
const frame = (content) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{{subject}}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1d1d1f">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">{{preheader}}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="padding:24px 32px;border-bottom:1px solid #eceef1">
{{#if logo_url}}<img src="{{logo_url}}" alt="{{company}}" height="36" style="display:block;height:36px;border:0">{{else}}<strong style="font-size:20px;color:{{brand_color}}">{{company}}</strong>{{/if}}
</td></tr>
<tr><td style="padding:32px">${content}</td></tr>
<tr><td style="padding:20px 32px;background:#fafbfc;font-size:12px;line-height:18px;color:#6e6e73">
Need help? Write to <a href="mailto:{{support_email}}" style="color:{{brand_color}}">{{support_email}}</a>.<br>
&copy; {{year}} {{company}}{{#if site_url}} &middot; <a href="{{site_url}}" style="color:#6e6e73">{{site_label}}</a>{{/if}}
</td></tr>
</table></td></tr></table></body></html>`;

const otpContent = (action) => `
<p style="margin:0 0 16px;font-size:16px">Hi {{#if name}}{{name}}{{else}}there{{/if}},</p>
<p style="margin:0 0 24px;font-size:15px;line-height:22px">Use this code to ${action}:</p>
<div style="margin:0 0 24px;padding:18px;text-align:center;background:#f0f6ff;border-radius:10px;font-size:34px;font-weight:700;letter-spacing:10px;color:{{brand_color}};font-family:Consolas,Menlo,monospace">{{otp}}</div>
<p style="margin:0 0 8px;font-size:14px;color:#424245">The code expires in <strong>{{valid_minutes}} minutes</strong> and works once.</p>
<p style="margin:0;font-size:14px;color:#424245">Never share this code with anyone. {{company}} staff will never ask for it. If you didn't request it, you can ignore this email.</p>`;

const otpText = (action) => `Hi {{#if name}}{{name}}{{else}}there{{/if}},

Your {{company}} code to ${action} is: {{otp}}
It expires in {{valid_minutes}} minutes. Never share it with anyone.

If you didn't request it, ignore this email.`;

const OTP_PURPOSES = {
  OTP_SIGNUP: ['Verification code for sign-up', 'verify your email and finish creating your account'],
  OTP_LOGIN: ['Verification code for sign-in', 'sign in to your account'],
  OTP_RESET: ['Verification code for password reset', 'reset your password'],
  OTP_VERIFY: ['Verification code to confirm an email address', 'verify your email address'],
  OTP_TRANSACTION: ['Verification code to confirm a transaction', 'confirm your transaction'],
};

const DEFAULTS = [
  ...Object.entries(OTP_PURPOSES).map(([code, [description, action]]) => ({
    code,
    description: `${description}. Data: name, otp, valid_minutes`,
    subject: '{{otp}} is your {{company}} verification code',
    html: frame(otpContent(action)),
    text: otpText(action),
  })),
  {
    code: 'PROMOTION',
    description: 'Promotional / ad mail. Data: heading, body (HTML), image_url, cta_text, cta_url',
    subject: '{{subject}}',
    html: frame(`
{{#if image_url}}<img src="{{image_url}}" alt="" width="496" style="display:block;width:100%;max-width:496px;height:auto;border-radius:10px;margin:0 0 24px;border:0">{{/if}}
{{#if heading}}<h1 style="margin:0 0 16px;font-size:24px;line-height:30px">{{heading}}</h1>{{/if}}
<div style="font-size:15px;line-height:22px">{{{body}}}</div>
{{#if cta_url}}<p style="margin:24px 0 0"><a href="{{cta_url}}" style="display:inline-block;background:{{brand_color}};color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600;font-size:15px">{{#if cta_text}}{{cta_text}}{{else}}Shop now{{/if}}</a></p>{{/if}}`),
    text: '',
  },
  {
    code: 'NOTICE',
    description: 'General notice (order updates, account messages). Data: name, heading, message (HTML)',
    subject: '{{subject}}',
    html: frame(`
{{#if name}}<p style="margin:0 0 16px;font-size:16px">Hi {{name}},</p>{{/if}}
{{#if heading}}<h1 style="margin:0 0 16px;font-size:22px">{{heading}}</h1>{{/if}}
<div style="font-size:15px;line-height:22px">{{{message}}}</div>`),
    text: '',
  },
];

// ---------------------------------------------------------------- storage

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = (async () => {
      await db.query(DB, `CREATE SCHEMA IF NOT EXISTS dbo;
        CREATE TABLE IF NOT EXISTS ${TABLE} (
          et_code VARCHAR(50) PRIMARY KEY,
          et_description VARCHAR(500) NOT NULL DEFAULT '',
          et_subject VARCHAR(300) NOT NULL,
          et_html TEXT NOT NULL,
          et_text TEXT NOT NULL DEFAULT '',
          et_active BOOLEAN NOT NULL DEFAULT TRUE,
          et_created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          et_updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );`);
      for (const t of DEFAULTS) {
        await db.query(DB, `INSERT INTO ${TABLE} (et_code, et_description, et_subject, et_html, et_text)
          VALUES (@code, @description, @subject, @html, @text) ON CONFLICT (et_code) DO NOTHING`, t);
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const cache = new Map(); // code -> { row, at }

const toTemplate = (r) => r && ({
  code: r.et_code, description: r.et_description, subject: r.et_subject, html: r.et_html, text: r.et_text,
  active: r.et_active, createdAt: r.et_created_at, updatedAt: r.et_updated_at,
});

/** The template with this code (active or not), or null. Cached for a minute. */
async function getTemplate(code) {
  const c = cache.get(code);
  if (c && Date.now() - c.at < CACHE_MS) return c.row;
  await ensureTable();
  const row = toTemplate(await db.queryOne(DB, `SELECT * FROM ${TABLE} WHERE et_code = @code`, { code }));
  cache.set(code, { row, at: Date.now() });
  return row;
}

async function listTemplates() {
  await ensureTable();
  return (await db.query(DB, `SELECT * FROM ${TABLE} ORDER BY et_code`)).map(toTemplate);
}

/** Creates or updates a template; returns it. */
async function saveTemplate(code, { subject, html, text = '', description = '', active = true }) {
  if (!CODE_RE.test(code)) throw new Error('Code must be 2-50 capital letters, digits or _ (e.g. ORDER_SHIPPED).');
  if (!String(subject || '').trim()) throw new Error('Subject is required.');
  if (!String(html || '').trim()) throw new Error('HTML is required.');
  await ensureTable();
  const row = await db.queryOne(DB, `INSERT INTO ${TABLE} (et_code, et_description, et_subject, et_html, et_text, et_active)
      VALUES (@code, @description, @subject, @html, @text, @active)
      ON CONFLICT (et_code) DO UPDATE SET et_description = EXCLUDED.et_description, et_subject = EXCLUDED.et_subject,
        et_html = EXCLUDED.et_html, et_text = EXCLUDED.et_text, et_active = EXCLUDED.et_active, et_updated_at = NOW()
      RETURNING *`,
  { code, description: String(description).slice(0, 500), subject: String(subject).slice(0, 300), html, text: String(text || ''), active: active !== false });
  cache.delete(code);
  return toTemplate(row);
}

/** Fills an unsaved { subject, html, text } with `data` (admin preview of edits). */
function renderDraft(t, data = {}) {
  const values = { ...globals(), ...data };
  const subject = render(t.subject, values).replace(/\s+/g, ' ').trim();
  const all = { ...values, subject: data.subject ?? subject };
  return { subject, html: render(t.html, all), text: t.text ? render(t.text, all) : undefined };
}

/** Subject, html and text of `code` filled with `data`. Throws when the code is unknown or inactive. */
async function renderTemplate(code, data = {}) {
  const t = await getTemplate(code);
  if (!t) throw new Error(`Email template "${code}" does not exist.`);
  if (!t.active) throw new Error(`Email template "${code}" is switched off.`);
  return renderDraft(t, data);
}


/** Renders `code` with `data` and sends it from the Gmail account (src/lib/mailer.js). */
async function sendTemplate(code, { to, cc, bcc, data = {}, attachments, replyTo }) {
  const mailer = require('./mailer');
  const { subject, html, text } = await renderTemplate(code, data);
  return mailer.sendMail({ to, cc, bcc, subject, html, text, attachments, replyTo });
}

module.exports = { CODE_RE, render, renderDraft, ensureTable, getTemplate, listTemplates, saveTemplate, renderTemplate, sendTemplate, DEFAULT_CODES: DEFAULTS.map((d) => d.code) };
