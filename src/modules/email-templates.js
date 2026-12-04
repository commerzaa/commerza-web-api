'use strict';
/**
 * Admin management of the database email templates (src/lib/emailTemplates.js, table dbo.commerza_email_templates).
 * Super admin only (no ROUTE_ROLES entry in src/lib/adminAccess.js).
 *
 *   GET  /api/admin/email-templates                 -> { templates: [...] }
 *   GET  /api/admin/email-templates/:code           -> { template }
 *   PUT  /api/admin/email-templates/:code           { subject, html, text?, description?, active? }  create or update
 *   POST /api/admin/email-templates/:code/preview   { data, subject?, html?, text? } -> { subject, html, text }
 *        (nothing is sent; with html the unsaved draft is rendered, else the saved template)
 *   POST /api/admin/email-templates/:code/send      { to, data }  -> sends one test mail
 *
 * Template codes used by the API: OTP_SIGNUP, OTP_LOGIN, OTP_RESET, OTP_VERIFY, OTP_TRANSACTION, PROMOTION, NOTICE.
 * New codes can be added here and sent from code with emailTemplates.sendTemplate(code, { to, data }).
 */
const express = require('express');
const { auth, requireType } = require('../middleware/auth');
const { adminAccess } = require('../lib/adminAccess');
const asyncHandler = require('../middleware/asyncHandler');
const emailTemplates = require('../lib/emailTemplates');
const mailer = require('../lib/mailer');

const router = express.Router();
const guard = [auth, requireType('admin'), adminAccess];
const fail = (res, message, code = 400) => res.status(code).json({ status: 'false', message });
const codeOf = (req) => String(req.params.code || '').trim().toUpperCase();
const dataOf = (req) => (req.body && typeof req.body.data === 'object' && req.body.data) || {};

router.get('/api/admin/email-templates', ...guard, asyncHandler(async (req, res) => {
  res.json({ status: 'true', templates: await emailTemplates.listTemplates() });
}));

router.get('/api/admin/email-templates/:code', ...guard, asyncHandler(async (req, res) => {
  const template = await emailTemplates.getTemplate(codeOf(req));
  if (!template) return fail(res, 'Template not found.', 404);
  res.json({ status: 'true', template });
}));

router.put('/api/admin/email-templates/:code', ...guard, asyncHandler(async (req, res) => {
  const b = req.body || {};
  try {
    const template = await emailTemplates.saveTemplate(codeOf(req), {
      subject: b.subject, html: b.html, text: b.text, description: b.description, active: b.active,
    });
    res.json({ status: 'true', message: 'Template saved.', template });
  } catch (e) {
    fail(res, e.message);
  }
}));

router.post('/api/admin/email-templates/:code/preview', ...guard, asyncHandler(async (req, res) => {
  try {
    const b = req.body || {};
    const out = typeof b.html === 'string'
      ? emailTemplates.renderDraft({ subject: String(b.subject || ''), html: b.html, text: String(b.text || '') }, dataOf(req))
      : await emailTemplates.renderTemplate(codeOf(req), dataOf(req));
    res.json({ status: 'true', ...out });
  } catch (e) {
    fail(res, e.message);
  }
}));

router.post('/api/admin/email-templates/:code/send', ...guard, asyncHandler(async (req, res) => {
  const to = String((req.body && req.body.to) || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/i.test(to)) return fail(res, 'Enter one valid email address in "to".');
  if (!mailer.isConfigured()) return fail(res, 'Email is not configured (GMAIL_USER / GMAIL_APP_PASSWORD).', 503);
  try {
    await emailTemplates.sendTemplate(codeOf(req), { to, data: dataOf(req) });
    res.json({ status: 'true', message: `Test mail sent to ${to}.` });
  } catch (e) {
    fail(res, e.message);
  }
}));

module.exports = router;
