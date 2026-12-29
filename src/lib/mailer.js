'use strict';
/**
 * Central email service: one Gmail SMTP account sends every mail (OTP, promotions/ads, notices) for all
 * ZzOON websites (storefront, partners, admin back office, member/franchise/merchant panels).
 *
 * .env:
 *   GMAIL_USER=yourname@gmail.com
 *   GMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx     (Google Account -> Security -> 2-Step Verification -> App passwords)
 *   MAIL_FROM_NAME=ZzOON                    (display name on every mail)
 *   MAIL_FORCE_GMAIL=true                       (default true: legacy modules that build their own SMTP
 *                                                transport, or post to the old SendGrid relay, are routed
 *                                                through Gmail too, whatever host/password they read)
 *
 * Exports:
 *   isConfigured(): boolean
 *   sendMail({ to, cc, bcc, subject, html, text, attachments, replyTo, fromName }): Promise<info>
 *   sendTemplate(code, { to, data }): Promise<info>   database template by code (src/lib/emailTemplates.js)
 *   sendOtpEmail({ to, otp, name, purpose, validMinutes }): Promise<info>        template OTP_<PURPOSE>
 *   sendPromotionEmail({ to, subject, heading, body, imageUrl, ctaText, ctaUrl })  template PROMOTION
 *   templates: { layout, otp, promotion, notice }   built-in designs, used when a database template is
 *                                                   missing, switched off or can't be read
 *   verify(): Promise<true>   (checks the Gmail login)
 */
const dns = require('dns').promises;
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('../config');

const env = process.env;
const GMAIL_USER = String(env.GMAIL_USER || '').trim();
const GMAIL_APP_PASSWORD = String(env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
const FROM_NAME = String(env.MAIL_FROM_NAME || config.app.CompanyName || 'ZzOON').trim();
const FORCE_GMAIL = String(env.MAIL_FORCE_GMAIL || 'true').toLowerCase() !== 'false';

// ZzOON logo, embedded in each mail as an inline attachment (src="cid:zzoon-logo") so it shows without
// being hosted anywhere. MAIL_LOGO_URL (a public https URL) is used instead when set.
const LOGO_CID = 'zzoon-logo';
const LOGO_FILE = path.join(__dirname, '..', 'assets', 'email-logo.png');
const LOGO_SRC = String(env.MAIL_LOGO_URL || '').trim() || `cid:${LOGO_CID}`;

const originalCreateTransport = nodemailer.createTransport.bind(nodemailer);
const SMTP_HOST = 'smtp.gmail.com';
const ADDRESS_TTL_MS = 10 * 60 * 1000;
let shared = null; // { transport, address, at }

function isConfigured() {
  return Boolean(GMAIL_USER && GMAIL_APP_PASSWORD);
}

/**
 * Pooled Gmail transport. Connects to an IPv4 address of smtp.gmail.com: on networks without working IPv6 the
 * IPv6 attempt otherwise hangs ~20s and fails. TLS still checks the certificate for smtp.gmail.com.
 */
async function transport() {
  if (!isConfigured()) throw new Error('Email is not configured: set GMAIL_USER and GMAIL_APP_PASSWORD in .env');
  if (shared && Date.now() - shared.at < ADDRESS_TTL_MS) return shared.transport;
  let address = SMTP_HOST;
  try { address = (await dns.lookup(SMTP_HOST, { family: 4 })).address; } catch { /* fall back to the hostname */ }
  if (shared && shared.address === address) { shared.at = Date.now(); return shared.transport; }
  if (shared) shared.transport.close();
  const t = originalCreateTransport({
    host: address,
    port: 465,
    secure: true,
    pool: true,
    maxConnections: 3,
    connectionTimeout: 15000,
    tls: { servername: SMTP_HOST },
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });
  shared = { transport: t, address, at: Date.now() };
  return t;
}

/** Gmail only sends as the signed-in account: keep the caller's display name, move their address to Reply-To. */
function normaliseFrom(msg, fromName) {
  const out = { ...msg };
  let name = fromName || FROM_NAME;
  let address = '';
  const f = msg.from;
  if (f && typeof f === 'object') { name = f.name || name; address = f.address || ''; }
  else if (typeof f === 'string') {
    const m = /^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/.exec(f);
    if (m) { name = m[1].trim() || name; address = m[2].trim(); } else address = f.trim();
  }
  out.from = { name, address: GMAIL_USER };
  if (!out.replyTo && address && address.toLowerCase() !== GMAIL_USER.toLowerCase()) out.replyTo = address;
  return out;
}

/** Attaches the logo when the HTML refers to it by cid. */
function withLogo(msg) {
  if (typeof msg.html !== 'string' || !msg.html.includes(`cid:${LOGO_CID}`)) return msg;
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  if (attachments.some((a) => a && a.cid === LOGO_CID)) return msg;
  return { ...msg, attachments: [...attachments, { filename: 'zzoon-logo.png', path: LOGO_FILE, cid: LOGO_CID }] };
}

/**
 * The older mails (welcome, forgot password, listings, KYC, orders ...) each carry their own <img height='45'> logo of a
 * previous brand. Puts the ZzOON logo there instead, on white because some of those headers are dark.
 */
const OLD_LOGO = /<img\b(?=[^>]*\bheight=['"]45(?:px)?['"])(?=[^>]*\bborder=['"]0['"])[^>]*>/gi;
function replaceOldLogo(msg) {
  if (typeof msg.html !== 'string') return msg;
  const logo = `<img src="${LOGO_SRC}" alt="ZzOON" height="45" border="0" style="height:45px;margin:15px 10px;padding:5px 8px;background:#ffffff;border-radius:6px">`;
  return { ...msg, html: msg.html.replace(OLD_LOGO, logo) };
}

async function sendMail({ fromName, ...msg }) {
  if (!msg.to && !msg.cc && !msg.bcc) throw new Error('sendMail: no recipient');
  return (await transport()).sendMail(normaliseFrom(withLogo(msg), fromName));
}

async function verify() {
  return (await transport()).verify();
}

// ---------------------------------------------------------------- templates

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BRAND = '#0071e3';

/** Shared, email-client-safe frame (tables + inline styles). `content` is trusted HTML. */
function layout({ title, preheader = '', content }) {
  const logo = LOGO_SRC;
  const site = config.app.CompanyURL || config.app.CompanyDomain || '';
  const support = config.app.CompanySupportEmailId || GMAIL_USER;
  const year = new Date().getFullYear();
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1d1d1f">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="padding:24px 32px;border-bottom:1px solid #eceef1">
${logo ? `<img src="${esc(logo)}" alt="${esc(FROM_NAME)}" height="36" style="display:block;height:36px;border:0">` : `<strong style="font-size:20px;color:${BRAND}">${esc(FROM_NAME)}</strong>`}
</td></tr>
<tr><td style="padding:32px">${content}</td></tr>
<tr><td style="padding:20px 32px;background:#fafbfc;font-size:12px;line-height:18px;color:#6e6e73">
Need help? Write to <a href="mailto:${esc(support)}" style="color:${BRAND}">${esc(support)}</a>.<br>
&copy; ${year} ${esc(FROM_NAME)}${site ? ` &middot; <a href="${esc(site)}" style="color:#6e6e73">${esc(site.replace(/^https?:\/\//, '').replace(/\/$/, ''))}</a>` : ''}
</td></tr>
</table></td></tr></table></body></html>`;
}

const PURPOSE_TEXT = {
  signup: 'verify your email and finish creating your account',
  login: 'sign in to your account',
  reset: 'reset your password',
  verify: 'verify your email address',
  transaction: 'confirm your transaction',
};

function otp({ otp: code, name, purpose = 'verify', validMinutes = 10 }) {
  const action = PURPOSE_TEXT[purpose] || PURPOSE_TEXT.verify;
  const subject = `${code} is your ${FROM_NAME} verification code`;
  const html = layout({
    title: subject,
    preheader: `Your code is ${code}. It expires in ${validMinutes} minutes.`,
    content: `
<p style="margin:0 0 16px;font-size:16px">Hi ${esc(name || 'there')},</p>
<p style="margin:0 0 24px;font-size:15px;line-height:22px">Use this code to ${esc(action)}:</p>
<div style="margin:0 0 24px;padding:18px;text-align:center;background:#f0f6ff;border-radius:10px;font-size:34px;font-weight:700;letter-spacing:10px;color:${BRAND};font-family:Consolas,Menlo,monospace">${esc(code)}</div>
<p style="margin:0 0 8px;font-size:14px;color:#424245">The code expires in <strong>${validMinutes} minutes</strong> and works once.</p>
<p style="margin:0;font-size:14px;color:#424245">Never share this code with anyone. ${esc(FROM_NAME)} staff will never ask for it. If you didn't request it, you can ignore this email.</p>`,
  });
  const text = `Hi ${name || 'there'},\n\nYour ${FROM_NAME} code to ${action} is: ${code}\nIt expires in ${validMinutes} minutes. Never share it with anyone.\n\nIf you didn't request it, ignore this email.`;
  return { subject, html, text };
}

/** Promotional / ad mail. `body` is trusted HTML (written by an admin); plain text is wrapped in paragraphs. */
function promotion({ subject, heading, body = '', imageUrl, ctaText, ctaUrl }) {
  const bodyHtml = /<[a-z][\s\S]*>/i.test(body) ? body
    : String(body).split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:22px">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const html = layout({
    title: subject,
    preheader: heading || subject,
    content: `
${imageUrl ? `<img src="${esc(imageUrl)}" alt="" width="496" style="display:block;width:100%;max-width:496px;height:auto;border-radius:10px;margin:0 0 24px;border:0">` : ''}
${heading ? `<h1 style="margin:0 0 16px;font-size:24px;line-height:30px">${esc(heading)}</h1>` : ''}
${bodyHtml}
${ctaUrl ? `<p style="margin:24px 0 0"><a href="${esc(ctaUrl)}" style="display:inline-block;background:${BRAND};color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600;font-size:15px">${esc(ctaText || 'Shop now')}</a></p>` : ''}`,
  });
  return { subject, html };
}

/** Plain notice (order updates, account messages). `message` is trusted HTML or plain text. */
function notice({ subject, heading, message = '', name }) {
  const msgHtml = /<[a-z][\s\S]*>/i.test(message) ? message
    : `<p style="margin:0;font-size:15px;line-height:22px">${esc(message).replace(/\n/g, '<br>')}</p>`;
  return {
    subject,
    html: layout({
      title: subject,
      preheader: heading || subject,
      content: `${name ? `<p style="margin:0 0 16px;font-size:16px">Hi ${esc(name)},</p>` : ''}
${heading ? `<h1 style="margin:0 0 16px;font-size:22px">${esc(heading)}</h1>` : ''}${msgHtml}`,
    }),
  };
}

function sendTemplate(code, opts) {
  return require('./emailTemplates').sendTemplate(code, opts);
}

/** Subject/html/text from database template `code`, or `fallback()` (built-in design) when that fails. */
async function fromTemplate(code, data, fallback) {
  try {
    return await require('./emailTemplates').renderTemplate(code, data);
  } catch (e) {
    console.warn(`[mailer] template ${code} not used (${e.message}); sending the built-in design.`);
    return fallback();
  }
}

async function sendOtpEmail({ to, ...args }) {
  const purpose = PURPOSE_TEXT[args.purpose] ? args.purpose : 'verify';
  const data = { name: args.name || '', otp: args.otp, valid_minutes: args.validMinutes || 10 };
  const mail = await fromTemplate(`OTP_${purpose.toUpperCase()}`, data, () => otp({ ...args, purpose }));
  return sendMail({ to, ...mail });
}

/** Sends one mail per recipient (BCC lists from Gmail get flagged as spam); resolves to { sent, failed: [{to, error}] }. */
async function sendPromotionEmail({ to, ...args }) {
  const list = (Array.isArray(to) ? to : String(to || '').split(/[,;\s]+/)).map((s) => String(s).trim()).filter(Boolean);
  const body = /<[a-z][\s\S]*>/i.test(args.body || '') ? args.body
    : String(args.body || '').split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const data = { subject: args.subject, heading: args.heading || '', body, image_url: args.imageUrl || '', cta_text: args.ctaText || '', cta_url: args.ctaUrl || '' };
  const tpl = await fromTemplate('PROMOTION', data, () => promotion(args));
  const result = { sent: 0, failed: [] };
  for (const addr of list) {
    try { await sendMail({ to: addr, ...tpl }); result.sent += 1; } catch (e) { result.failed.push({ to: addr, error: e.message }); }
  }
  return result;
}

// ---------------------------------------------------------------- route every legacy transport through Gmail

if (isConfigured() && FORCE_GMAIL) {
  nodemailer.createTransport = function gmailOnlyTransport() {
    return {
      sendMail(msg, cb) {
        const p = transport().then((t) => t.sendMail(normaliseFrom(withLogo(replaceOldLogo(msg || {})))));
        if (typeof cb === 'function') { p.then((info) => cb(null, info), cb); return undefined; }
        return p;
      },
      verify: () => verify(),
      close() {},
      isIdle: () => true,
    };
  };
}

module.exports = {
  isConfigured,
  forceGmail: () => isConfigured() && FORCE_GMAIL,
  sendMail,
  sendTemplate,
  sendOtpEmail,
  sendPromotionEmail,
  verify,
  LOGO_SRC,
  templates: { layout, otp, promotion, notice },
};
